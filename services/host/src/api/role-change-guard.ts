import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, type ActionKey } from '@cog/contracts';
import { keepRefusal, tenantOf, txOf } from '@cog/service-kit';
import { loadEntitlements, loadPrincipalRoles, oneChangeToPeopleAtATime, PAYMENT_POWERS, principalsHoldingAction, someoneToAsk } from '@cog/identity';
import { ROUTE_GRANTS } from './route-grants.js';
import { auditRecord, insertAuditRecord } from '@cog/workflow';


type TxOf = ReturnType<typeof txOf>;

const grantsBody = z.object({ modules: z.array(z.string()), actions: z.array(z.string()) });

/** Where a route's own grant names no module and its handler checks one (`mayDecide` in `approvals.ts`). */
const MODULE_IN_HANDLER: Partial<Record<ActionKey, readonly string[]>> = { approve_po: ['purchase_orders'] };

/**
 * The modules a power is used in. `authorize` checks a route's module before its action, so a role keeping the power and
 * losing the module has lost the power all the same.
 */
function modulesOfPower(power: ActionKey): readonly string[] {
  const used = new Set<string>(MODULE_IN_HANDLER[power] ?? []);
  for (const grant of Object.values(ROUTE_GRANTS)) {
    if ('action' in grant && grant.action === power && grant.module !== null) used.add(grant.module);
  }
  return [...used];
}

/** The powers a role holds that the caller does not and somebody else could answer for. */
async function heldAbove(tx: TxOf, callerActions: readonly string[], role: { readonly actions: readonly string[] }): Promise<readonly ActionKey[]> {
  const above: ActionKey[] = [];
  for (const power of PAYMENT_POWERS) {
    if (role.actions.includes(power) && !callerActions.includes(power) && (await someoneToAsk(tx, power))) above.push(power);
  }
  return above;
}

/**
 * Whether taking the people power from this role would leave nobody who both manages people and holds a power the
 * caller does not. Someone holding that power as well as another role that manages people is still somebody to ask.
 */
async function wouldUntether(tx: TxOf, callerActions: readonly string[], roleKey: string): Promise<boolean> {
  const managers = new Set(await principalsHoldingAction(tx, 'manage_users'));
  for (const power of PAYMENT_POWERS) {
    if (callerActions.includes(power)) continue;
    const both = (await principalsHoldingAction(tx, power)).filter((id) => managers.has(id));
    if (both.length === 0) continue;
    const staying = await tx.query(
      `SELECT 1
         FROM identity.principals p
         JOIN identity.role_grants g ON g.role_key = ANY(p.roles) AND g.grant_kind = 'action' AND g.grant_key = 'manage_users' AND g.role_key <> $2
         JOIN identity.role_catalog r ON r.tenant_id = g.tenant_id AND r.role_key = g.role_key AND r.retired_at IS NULL
        WHERE p.id = ANY($1::uuid[])
        LIMIT 1`,
      [both, roleKey],
    );
    if (staying.length === 0) return true;
  }
  return false;
}

const ASK_A_HOLDER = 'Only someone who holds the power over payments this affects can make that change. Ask someone who holds it.';

export function roleChangeGuard(): MiddlewareHandler {
  return async (c, next) => {
    const kind = changeOf(c);
    if (kind === null) return next();
    const tx = txOf(c);
    await oneChangeToPeopleAtATime(tx);
    // from the path: the guard is mounted on `/identity/roles/*`, which declares no `:roleKey` for `param()` to read
    const roleKey = decodeURIComponent(/\/identity\/roles\/([^/]+)/.exec(c.req.path)?.[1] ?? '');
    const callerRoles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
    const caller = await loadEntitlements(tx, callerRoles);
    if (!caller.actions.includes('manage_users')) return next();

    if (kind === 'grants') {
      const parsed = grantsBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return next();
      // A key this tenant does not have is identity's 404: there is no role to widen, or to record a refusal against.
      if ((await tx.query('SELECT 1 FROM identity.role_catalog WHERE role_key = $1', [roleKey])).length === 0) return next();
      const before = await loadEntitlements(tx, [roleKey]);
      const added = PAYMENT_POWERS.filter((p) => parsed.data.actions.includes(p) && !before.actions.includes(p));
      const beyond = added.filter((p) => !caller.actions.includes(p) || callerRoles.includes(roleKey));
      if (beyond.length > 0) {
        keepRefusal(c);
        await record(c, 'role.grants_refused', roleKey, grantsOf(before), parsed.data);
        return c.json(
          {
            code: 'FORBIDDEN' as const,
            message: callerRoles.includes(roleKey)
              ? 'You cannot give your own role a power over payments. Ask someone else who holds it.'
              : 'You cannot give a power over payments that you do not hold yourself.',
            requestId: tenantOf(c).requestId,
          },
          HTTP_STATUS.FORBIDDEN as 403,
        );
      }
      // Taking from a role what the caller could not give to one: a power over payments, or the people power beside it.
      const above = await heldAbove(tx, caller.actions, before);
      const dropped = before.modules.filter((m) => !parsed.data.modules.includes(m));
      const takes = above.filter((p) => !parsed.data.actions.includes(p) || modulesOfPower(p).some((m) => dropped.includes(m)));
      const untethers =
        before.actions.includes('manage_users') && !parsed.data.actions.includes('manage_users') && (await wouldUntether(tx, caller.actions, roleKey));
      if (takes.length > 0 || untethers) {
        keepRefusal(c);
        await record(c, 'role.grants_refused', roleKey, grantsOf(before), parsed.data);
        return c.json(
          {
            code: 'FORBIDDEN' as const,
            message: ASK_A_HOLDER,
            requestId: tenantOf(c).requestId,
          },
          HTTP_STATUS.FORBIDDEN as 403,
        );
      }
      await next();
      if (c.res.status === 200) await record(c, 'role.grants_changed', roleKey, grantsOf(before), parsed.data);
      return;
    }

    if (kind === 'retire') {
      const before = await loadEntitlements(tx, [roleKey]);
      if (
        (await heldAbove(tx, caller.actions, before)).length > 0 ||
        (before.actions.includes('manage_users') && (await wouldUntether(tx, caller.actions, roleKey)))
      ) {
        keepRefusal(c);
        await record(c, 'role.retire_refused', roleKey, grantsOf(before), undefined);
        return c.json(
          {
            code: 'FORBIDDEN' as const,
            message: ASK_A_HOLDER,
            requestId: tenantOf(c).requestId,
          },
          HTTP_STATUS.FORBIDDEN as 403,
        );
      }
      await next();
      // `deleted`, the route's own verb (DELETE), though a role is retired rather than removed: the plan names it so
      // the record names what was retired, not only what it held: the key goes with its grants
      if (c.res.status === 200) await record(c, 'role.deleted', roleKey, { key: roleKey, ...grantsOf(before) }, undefined);
      return;
    }

    // kind === 'add': the key is in the body
    const body = z.object({ key: z.string(), label: z.string() }).safeParse(await c.req.json().catch(() => null));
    await next();
    if (body.success && c.res.status === 201) await record(c, 'role.added', body.data.key, undefined, { key: body.data.key, label: body.data.label });
  };
}

/** A role's grants as the trail records them. */
function grantsOf(e: { readonly modules: readonly string[]; readonly actions: readonly string[] }): Record<string, unknown> {
  return { modules: [...e.modules], actions: [...e.actions] };
}

function changeOf(c: Context): 'grants' | 'add' | 'retire' | null {
  const method = c.req.method;
  const path = c.req.path;
  if (method === 'PUT' && /\/identity\/roles\/[^/]+\/grants$/.test(path)) return 'grants';
  if (method === 'POST' && /\/identity\/roles$/.test(path)) return 'add';
  if (method === 'DELETE' && /\/identity\/roles\/[^/]+$/.test(path)) return 'retire';
  return null;
}

async function record(
  c: Context,
  action: string,
  roleKey: string,
  before: Readonly<Record<string, unknown>> | undefined,
  after: Readonly<Record<string, unknown>> | undefined,
): Promise<void> {
  await insertAuditRecord(
    txOf(c),
    auditRecord(tenantOf(c), {
      action,
      entityType: 'role',
      entityId: roleKey,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    }),
  );
}
