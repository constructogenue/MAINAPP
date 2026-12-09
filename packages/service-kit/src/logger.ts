import { pino, type Logger } from 'pino';
import { isPgError, redactPgDetail, redactPgMessage } from './pg-redaction.js';
import type { TenantContext } from '@cog/contracts';

/**
 * Structured logging, correlated by tenant / user / request.
 *
 * Two things here are load-bearing rather than cosmetic.
 *
 * **1. Money must never be logged as a number.** `JSON.stringify` throws on a
 * bigint, which is a useful guard elsewhere — but pino does not use it. Its
 * serialiser emits a bigint as an *unquoted numeric literal*, so
 * `{"amount": 9007199254740993}` in a log line becomes 9007199254740992 the
 * moment anything downstream parses it. For an audit trail that is meant to be
 * evidence, that is a silently wrong figure. Every bigint is converted to its
 * decimal string before it reaches the serialiser.
 *
 * **2. Nothing sensitive is logged, by construction rather than by care.** The
 * legacy app's data carries vendor `bank_account`, `ifsc`, `pan` and `gstin`;
 * connector keys authenticate a whole tenant. Redaction is configured centrally
 * so a new service cannot forget it.
 */

/**
 * Keys whose values never reach a log, at any depth (RPT-E-5). Pino's redaction paths reach one level under a known
 * parent; an audit diff, a vendor inside a payment advice or an error's own properties put the same field deeper, so the
 * walk every line already takes (for bigints, below) censors these by name wherever they sit.
 *
 * A name is matched whole or as a key's last word, singular or plural: in snake case, kebab case (a header,
 * `set-cookie`), camel case (`payeePan`, `APIToken`) or capitals (`vendorPAN`), never as a stray substring (`span`,
 * `tokenCount`). The names are the audit trail's (`SECRET` in `services/host/src/api/audit-trail.ts`: a PAN, GSTIN, TAN,
 * CIN, IFSC, Aadhaar, account number, password, secret, token or hash), with their spelled-out forms (`panNumber`,
 * `gstNumber`, `ifscCode`, `accountNumber`), a person's email, phone and mobile, a request's authorization and cookie, and
 * the object store's and an API's keys (`secretAccessKey`, `accessKeyId`, `x-api-key`).
 */
const WORDS = [
  'pan',
  'pan_number',
  'gstin',
  'gst_number',
  'tan',
  'cin',
  'ifsc',
  'ifsc_code',
  'aadhaar',
  'account_number',
  'account_no',
  'bank_account',
  'email',
  'phone',
  'mobile',
  'password',
  'secret',
  'secret_key',
  'secret_access_key',
  'access_key_id',
  'api_key',
  'token',
  'hash',
  'authorization',
  'cookie',
  'connector_key',
];
const camel = (word: string): string => word.split('_').map((part) => (part[0]?.toUpperCase() ?? '') + part.slice(1)).join('');
const SENSITIVE_SNAKE = new RegExp(`(^|[_-])(${WORDS.map((w) => w.replaceAll('_', '[_-]')).join('|')})s?$`, 'i');
const SENSITIVE_CAMEL = new RegExp(`(^|[A-Za-z0-9])(${WORDS.map(camel).join('|')})s?$`);
const SENSITIVE_CAPS = new RegExp(`(^|[a-z0-9])(${WORDS.map((w) => w.replaceAll('_', '').toUpperCase()).join('|')})S?$`);
const SENSITIVE_SOLID = new RegExp(`^(${WORDS.map((w) => w.replaceAll('_', '')).join('|')})s?$`, 'i');
const sensitive = (key: string): boolean =>
  SENSITIVE_SNAKE.test(key) || SENSITIVE_CAMEL.test(key) || SENSITIVE_CAPS.test(key) || SENSITIVE_SOLID.test(key);

/**
 * An error as a log may hold it. Pino copies every own property of an error it serialises, and only for the `err` key;
 * an error anywhere else is written by `JSON.stringify` with its own properties and no message. Either way a pg error's
 * `detail`, `hint`, `where` and `internalQuery` would go out as they are. So every error becomes this, before pino sees
 * it: its type (its constructor's name, `DatabaseError` for node-postgres's), its message (a data exception's value taken
 * out), its stack unless it is a pg error (whose stack is the driver's), `detail` without its values, the pg fields that
 * name no value, the errors an `AggregateError` gathers, and every other property walked like the rest.
 */
const PG_KEPT = new Set(['code', 'severity', 'constraint', 'table', 'column', 'schema', 'dataType', 'routine']);
const PG_DROPPED = new Set(['hint', 'where', 'internalQuery', 'internalPosition', 'position', 'file', 'line', 'length', 'name']);
function safeError(error: Error, depth: number): Record<string, unknown> {
  const pg = isPgError(error);
  // No prototype: pino's error serializer, which still runs on the `err` key, names an error by its constructor when it
  // has one ("Object" for a plain object) and by its `name` when not; `name` carries the type to it.
  const constructorName = (error.constructor as { name?: unknown } | undefined)?.name;
  const type = typeof constructorName === 'string' && constructorName !== '' ? constructorName : error.name;
  const out: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, {
    type,
    name: type,
    message: pg ? redactPgMessage(error.code, error.message) : error.message,
  });
  if (!pg && error.stack !== undefined) out['stack'] = error.stack;
  for (const [key, inner] of Object.entries(error)) {
    if (key === 'detail') out[key] = redactPgDetail(inner);
    else if (pg && PG_DROPPED.has(key)) continue;
    else if (pg && PG_KEPT.has(key)) out[key] = inner;
    else out[key] = sensitive(key) ? '[redacted]' : stringifyBigints(inner, depth + 1);
  }
  // an AggregateError's errors are its own but not enumerable (a connection refused at each address it tried)
  const gathered = (error as { errors?: unknown }).errors;
  if (Array.isArray(gathered)) out['errors'] = stringifyBigints(gathered, depth + 1);
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) out['cause'] = stringifyBigints(cause, depth + 1);
  return out;
}

/** Recursively replace bigints with their decimal string form, censor the sensitive keys, and make errors safe. */
function stringifyBigints(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[max depth]';
  if (typeof value === 'bigint') return value.toString(10);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stringifyBigints(v, depth + 1));
  if (value instanceof Date) return value;
  if (value instanceof Error) return safeError(value, depth);

  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sensitive(key) ? '[redacted]' : stringifyBigints(inner, depth + 1);
  }
  return out;
}

/**
 * Paths never written to a log, by pino before anything else sees them. A wildcard reaches one level under a parent;
 * what sits deeper is the walk's (`stringifyBigints`, above), which censors the same names at any depth.
 */
const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  '*.authorization',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.connectorKey',
  '*.bank_account',
  '*.bankAccount',
  '*.ifsc',
  '*.pan',
  '*.gstin',
  '*.tan',
  '*.aadhaar',
  'password',
  'token',
  'connectorKey',
];

/**
 * The words a line is written with when a call passes only an error, or `{ err }`, and no message: pino would take the
 * error's own message for `msg`, outside every rule above, so it is given the safe one instead.
 */
function messageOf(arg: unknown): string | null {
  const error = arg instanceof Error ? arg : (arg as { err?: unknown } | null)?.err;
  if (!(error instanceof Error)) return null;
  return isPgError(error) ? redactPgMessage(error.code, error.message) : error.message;
}

export interface LoggerOptions {
  readonly level?: string;
  readonly destination?: NodeJS.WritableStream;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const base = {
    level: options.level ?? process.env['LOG_LEVEL'] ?? 'info',
    redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
    formatters: {
      // Runs on every log object, so a bigint cannot slip through from a
      // caller that did not think about it.
      log: (object: Record<string, unknown>) =>
        stringifyBigints(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(this: Logger, args: unknown[], method: (...args: unknown[]) => void): void {
        const message = args.length === 1 ? messageOf(args[0]) : null;
        method.apply(this, message === null ? args : [args[0], message]);
      },
    },
  };

  return options.destination ? pino(base, options.destination) : pino(base);
}

/**
 * A child logger bound to one request's context.
 *
 * Every line a request emits carries the same `tenantId`, `principalId` and
 * `requestId`, which is what makes "show me everything that happened for this
 * tenant on this request" a query rather than an archaeology exercise. The
 * `requestId` is the same value returned in an `ApiError`, so a support ticket
 * quoting it leads straight to the lines.
 *
 * `tenantId` is included even though RLS also scopes the data: a log line is
 * outside the database, and a reviewer asking "how do you know this request
 * only touched one tenant" wants it stated, not inferred.
 */
export function forRequest(logger: Logger, context: TenantContext): Logger {
  return logger.child({
    tenantId: context.tenantId,
    principalId: context.principal.id,
    principalKind: context.principal.kind,
    requestId: context.requestId,
  });
}

export type { Logger };
