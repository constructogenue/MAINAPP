import type { Loaded } from '@cog/design-system';
import { EXPORT_WHY_ATTRIBUTES, EXPORT_WHY_COOKIE } from '../app/_components/export-words';

/**
 * How `/export/<list>` answers, kept apart from the route so it can be read and tested without a request: the status for a
 * refusal's code, whether a code means the caller is nobody, the gate the caller's grants make before any row is read, and
 * the cookie that carries the server's own sentence back to the page.
 */

/** The HTTP status for a refusal the API gave the export, by its code. */
export function statusFor(code: string): number {
  if (code.startsWith('AUTH_')) return 401;
  if (code === 'FORBIDDEN') return 403;
  if (code === 'NOT_FOUND') return 404;
  if (code === 'VALIDATION_FAILED') return 400;
  // a refusal for the record's state (a 26Q with no TAN to name its deductor) is a conflict, not a fault of a server further
  // along: every such refusal used to answer 502 (CF-MNY-12)
  if (code === 'CONFLICT') return 409;
  if (code === 'RATE_LIMITED') return 429;
  return 502;
}

/** The codes that say the caller is nobody: the session is gone, so the answer is the sign-in page (as `identifiesNobody` reads them). */
export function noSession(code: string): boolean {
  return code.startsWith('AUTH_') || code === 'TENANT_NOT_RESOLVED';
}

/** What the export does before reading a row: go on, send the caller to sign in, or refuse with a code the page draws. */
export type ExportGate =
  | { readonly kind: 'go' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'refuse'; readonly code: string; readonly status: number; readonly message: string; readonly why?: string };

/**
 * The gate the caller's grants make (RPT-C-27): exporting is `export_data`'s, and a report's file is also its screen's power
 * (`action`). It is read from the entitlements read itself, not through `callerActions`, which reads every refusal as no
 * powers: a session that has ended signs in again, and a read refused for anything else (a limit, a fault, a service that did
 * not answer) is said by its own code and words, never as a missing "Export data" the person may well hold.
 */
export function exportGate(me: Loaded<{ readonly actions: readonly string[] }>, action: string | undefined): ExportGate {
  if (me.kind === 'unreachable') return { kind: 'refuse', code: 'unreachable', status: 503, message: 'The API is not reachable, so nothing was exported.' };
  if (me.kind === 'refused') {
    if (noSession(me.error.code)) return { kind: 'sign-in' };
    return { kind: 'refuse', code: me.error.code, status: statusFor(me.error.code), message: me.error.message, why: me.error.message };
  }
  if (!me.data.actions.includes('export_data')) {
    return { kind: 'refuse', code: 'no-export', status: 403, message: 'You cannot export lists. It needs the "Export data" permission.' };
  }
  if (action !== undefined && !me.data.actions.includes(action)) {
    return { kind: 'refuse', code: 'no-analytics', status: 403, message: 'You cannot export this report. It needs the "See analytics" permission.' };
  }
  return { kind: 'go' };
}

/** The most of the server's sentence the cookie carries, counted in characters as a person reads them (code points). */
const WHY_LIMIT = 300;

/** Half of a UTF-16 pair with no other half beside it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The `Set-Cookie` that carries the server's sentence to the page the export came from (`ExportRefused`), or clears one an
 * earlier refusal left. The sentence is cut by code points, never between the two halves of a pair (an emoji):
 * `encodeURIComponent` throws on half a pair, which turned a refusal into a crash. A half that arrived alone in the server's
 * words is written as U+FFFD for the same reason.
 */
export function exportWhyCookie(why: string | undefined): string {
  if (why === undefined) return `${EXPORT_WHY_COOKIE}=; ${EXPORT_WHY_ATTRIBUTES}; Max-Age=0`;
  const cut = Array.from(why).slice(0, WHY_LIMIT).join('').replace(LONE_SURROGATE, '�');
  return `${EXPORT_WHY_COOKIE}=${encodeURIComponent(cut)}; ${EXPORT_WHY_ATTRIBUTES}; Max-Age=60`;
}
