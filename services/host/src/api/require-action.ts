import type { Context, MiddlewareHandler } from 'hono';
import { HTTP_STATUS, type ActionKey } from '@cog/contracts';
import { tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import { loadEntitlements, loadPrincipalRoles } from '@cog/identity';

/**
 * Refuse a write unless the caller's roles carry one named action.
 *
 * For a route a service owns that must answer to a grant only `identity`
 * knows: the service may not import `identity` (no service imports another),
 * so the host — the one module that may — puts the check in front of it. The
 * vault's two writes are the first (§12 row 28): the screen drew Upload only
 * for `upload_document`, and the API took the upload from anyone who could
 * reach the documents module.
 *
 * Only `method` is checked; a read on the same path passes through.
 */
export function requireAction(action: ActionKey, what: string, method = 'POST'): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== method) return next();
    const tx = txOf(c);
    const roles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
    const { actions } = await loadEntitlements(tx, roles);
    if (!actions.includes(action)) return forbidden(c, what);
    return next();
  };
}

function forbidden(c: Context, what: string): Response {
  return c.json(
    { code: 'FORBIDDEN' as const, message: `You cannot ${what}.`, requestId: requestIdFor(c) },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}
