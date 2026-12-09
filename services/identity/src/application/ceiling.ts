import type { ActionKey } from '@cog/contracts';
import { loadEntitlements, principalsHoldingAction } from './authz.js';
import { loadPrincipalRoles } from './roles.js';

interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

/**
 * The powers over money that a login cannot be handed by whoever merely manages people.
 *
 * Otherwise `manage_users` reaches payments by inviting a second address of its own (RPT-C-1, RPT-C-7). The rule is held in
 * three places, and each is a route to the same thing: a role's grants (`role-change-guard.ts` in the host), a person's
 * roles and access (`people.ts`), and an invitation, when it is sent and again when it is taken up (`invitationStands`).
 */
export const PAYMENT_POWERS: readonly ActionKey[] = ['approve_payment', 'reject_payment', 'approve_po'];

/** Whether somebody could give this power instead of the caller: a login holding it that also manages people. */
export async function someoneToAsk(tx: TxLike, power: ActionKey): Promise<boolean> {
  const managers = new Set(await principalsHoldingAction(tx, 'manage_users'));
  return (await principalsHoldingAction(tx, power)).some((id) => managers.has(id));
}

/**
 * Whether an invitation can still be taken up, on what is true now and not what was true when it was sent.
 *
 * Whoever sent it has to be able to send it still: a manager who has left, or been moved off that role, takes their links
 * with them, or a link sent to a personal address would bring them back. And a power over payments above them stops being
 * theirs to give once somebody above them has arrived, or a firm's first administrator could send one to a second address,
 * invite a director, and have the link redeemed afterwards.
 */
export async function invitationStands(tx: TxLike, sentBy: string, roles: readonly string[]): Promise<boolean> {
  const sender = await loadEntitlements(tx, await loadPrincipalRoles(tx, sentBy));
  if (!sender.actions.includes('manage_users')) return false;
  for (const role of roles) {
    const { actions } = await loadEntitlements(tx, [role]);
    for (const power of PAYMENT_POWERS) {
      if (actions.includes(power) && !sender.actions.includes(power) && (await someoneToAsk(tx, power))) return false;
    }
  }
  return true;
}
