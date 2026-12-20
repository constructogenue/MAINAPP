import { HTTP_STATUS, type ApiError, type ErrorCode } from '@cog/contracts';
import { TenantContextError } from './tenant-context.js';
import type { Logger } from './logger.js';
import { redactPgDetail } from './pg-redaction.js';

/**
 * Turning a thrown error into an HTTP response.
 *
 * The legacy handler does this:
 *
 *     if (isCloudProduction) {
 *       const refId = Math.random().toString(36).substring(2, 9).toUpperCase();
 *       return NextResponse.json({ error: `Something went wrong. Reference ID: ERR-${refId}` });
 *     }
 *     return NextResponse.json({ error: error.message });
 *
 * Both halves are wrong. Outside production it returns `error.message` verbatim,
 * so a stray database error becomes an API response — table names, SQL
 * fragments, sometimes a row. Inside production it invents a reference id that
 * is never written to any log, so it correlates with nothing and the caller
 * cannot describe what happened.
 *
 * The replacement returns the same envelope in every environment: a stable code
 * the client can branch on, a message safe to display, and a `requestId` that
 * genuinely appears in the logs.
 */

/** An error that already knows its own code. Anything else becomes INTERNAL. */
export class ServiceError extends Error {
  override readonly name: string = 'ServiceError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: ApiError['details'],
  ) {
    super(message);
  }
}

/**
 * A refusal written for the person refused, and the one thrown error whose message reaches them: a rule they can act on,
 * in words built for them from what they sent or already see (the project's code and state, say). Nothing from a query,
 * a lower layer or another tenant goes in one. A service that raises it needs no mapping of its own in each router, so a
 * router that maps only its own refusals still answers it as the refusal it is, not as a server fault (CF-RG-82).
 */
export class ShownRefusal extends ServiceError {
  override readonly name: string = 'ShownRefusal';
  /** `details`, when the refusal is about a field: the path it names and the reason, as a contract's refusal gives them (CF-PRJ-18). */
  constructor(code: ErrorCode, message: string, details?: ApiError['details']) {
    super(code, message, details);
  }
}

/** Postgres SQLSTATEs we can map to something meaningful for a caller. */
const PG_CODE_MAP: Readonly<Record<string, ErrorCode>> = Object.freeze({
  // What a request sent, that Postgres could not take: a refusal, not a failure, and nothing is written (RPT-C-21). As a 500 they
  // showed as server faults, and buried the real ones; `isFault` is the other half. A stored value can raise them too (22P02 on a
  // text column cast to uuid), so a cast of stored text guards itself: see `recent-history.ts`.
  '22003': 'VALIDATION_FAILED', // numeric_value_out_of_range: a value, or what it comes to on a line or in a total, past a column (CF-RG-28)
  '22P02': 'VALIDATION_FAILED', // invalid_text_representation: an id or a cursor that is not one
  '22007': 'VALIDATION_FAILED', // invalid_datetime_format
  '22008': 'VALIDATION_FAILED', // datetime_field_overflow: year 0000
  '22021': 'VALIDATION_FAILED', // character_not_in_repertoire: a NUL byte in text
  // deadlock_detected: nothing was written, and doing it again will work, so the caller is told that (`TRY_AGAIN`). The server does
  // not do it again itself: the transaction wraps the handler through `next()`, which Hono runs once ("next() called multiple
  // times"), and a handler can have reached outside Postgres by then (`storage.delete`, `boss.send`).
  '40P01': 'CONFLICT',
  '23505': 'CONFLICT', // unique_violation
  '23503': 'CONFLICT', // foreign_key_violation
  '23514': 'VALIDATION_FAILED', // check_violation
  '23502': 'VALIDATION_FAILED', // not_null_violation
  '42501': 'FORBIDDEN', // insufficient_privilege — an RLS WITH CHECK refusal
  '40001': 'CONFLICT', // serialization_failure
  '57014': 'INTERNAL', // query_canceled (statement_timeout)
  '53300': 'DEPENDENCY_UNAVAILABLE', // too_many_connections
});

/** Messages safe to show a caller. Never derived from the thrown error. */
const SAFE_MESSAGES: Readonly<Record<ErrorCode, string>> = Object.freeze({
  AUTH_REQUIRED: 'Authentication is required.',
  AUTH_INVALID: 'Those credentials are not valid.',
  AUTH_EXPIRED: 'Your session has expired. Please sign in again.',
  FORBIDDEN: 'You do not have permission to do that.',
  TENANT_NOT_RESOLVED: 'No organisation could be determined for this request.',
  TENANT_INACTIVE: 'This organisation is not currently active.',
  VALIDATION_FAILED: 'Some of the submitted values are not valid.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'That change conflicts with the current state of the record.',
  PROVISIONAL_OUTPUT_REFUSED: 'That cannot be produced while a statutory value behind it is still provisional.',
  RATE_LIMITED: 'Too many requests. Please retry shortly.',
  PAYLOAD_TOO_LARGE: 'That request is too large to process.',
  CONNECTOR_UPGRADE_REQUIRED: 'This connector version is no longer supported. Please upgrade.',
  INTERNAL: 'Something went wrong on our side.',
  DEPENDENCY_UNAVAILABLE: 'A dependency is temporarily unavailable. Please retry shortly.',
});

const TRY_AGAIN = 'Another change reached the same records at the same moment. Nothing was saved: try again.';

/**
 * What answers 4xx and is still ours to look at, whatever the caller is told:
 * - 42501, an RLS refusal: a write the application should never have tried;
 * - 23514 and 23502: a rule the database held that the application failed to
 *   state, which is how a lead that could not reopen went unnoticed (CF-CRM-04);
 * - 40P01: two of our own transactions took locks in opposite orders.
 */
const OURS_THOUGH_REFUSED: ReadonlySet<string> = new Set(['42501', '23514', '23502', '40P01']);

/** Whether what was answered is ours to look at, as against a refusal the caller can act on. */
export function isFault(status: number, error: unknown): boolean {
  if (status >= 500 || error instanceof TenantContextError) return true;
  const pgCode = (error as { code?: unknown } | null | undefined)?.code;
  return typeof pgCode === 'string' && OURS_THOUGH_REFUSED.has(pgCode);
}

function classify(error: unknown): ErrorCode {
  if (error instanceof ServiceError) return error.code;
  if (error instanceof TenantContextError) return 'TENANT_NOT_RESOLVED';
  if (error instanceof Error && error.name === 'ZodError') return 'VALIDATION_FAILED';

  const pgCode = (error as { code?: unknown })?.code;
  if (typeof pgCode === 'string' && pgCode in PG_CODE_MAP) {
    return PG_CODE_MAP[pgCode] as ErrorCode;
  }
  return 'INTERNAL';
}

export interface ErrorResponse {
  readonly status: number;
  readonly body: ApiError;
}

/**
 * Map any thrown value to an `ApiError` and a status, and log the real cause.
 *
 * The error goes to the log, keyed by the same `requestId` returned to the caller, as the logger makes every error safe
 * (RPT-E-5, `pg-redaction.ts`): its SQLSTATE and constraint, its message with a data exception's value taken out, and its
 * `detail` without the values. None of it is ever returned.
 */
export function toErrorResponse(
  error: unknown,
  requestId: string,
  logger?: Logger,
): ErrorResponse {
  // The pool is full and stayed full (`connectionTimeoutMillis`): the server is busy, nothing went wrong with the request.
  if (error instanceof Error && error.message === 'timeout exceeded when trying to connect') {
    return {
      status: 503,
      body: { code: 'DEPENDENCY_UNAVAILABLE', message: 'The server is busy. Try again in a moment.', requestId },
    };
  }
  const code = classify(error);
  const status = HTTP_STATUS[code];

  const fields = {
    err: error,
    errorCode: code,
    requestId,
    // pg's detail names the offending columns and values: the columns reach the log, the values never (RPT-E-5)
    pgDetail: redactPgDetail((error as { detail?: unknown })?.detail),
    pgConstraint: (error as { constraint?: unknown })?.constraint,
  };
  if (isFault(status, error)) logger?.error(fields, 'request failed');
  else logger?.warn(fields, 'request refused');

  const details = error instanceof ServiceError ? error.details : undefined;

  return {
    status,
    body: {
      code,
      message:
        error instanceof ShownRefusal
          ? error.message
          : (error as { code?: unknown } | null | undefined)?.code === '40P01'
            ? TRY_AGAIN
            : SAFE_MESSAGES[code],
      requestId,
      ...(details === undefined ? {} : { details }),
    },
  };
}

export { SAFE_MESSAGES };
