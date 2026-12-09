import { expectStatus } from '../support/api';
import type { Tenant } from '../support/tenants';
import { as, asApi, principalId, tokenOf } from './_helpers';

/**
 * Helpers for the lead-to-project journey (`j1-lead-to-project.spec.ts`).
 */

/**
 * A client-portal login that is invited and redeemed but linked to no project: the state Settings › Client access
 * starts from ("a new client login is scoped to nothing until a project is granted"). `portalLogin` in
 * `support/tenants.ts` links at once, which is what the grant step of the journey must do through the screen.
 */
export async function unlinkedClientLogin(tenant: Tenant, label: string): Promise<{ email: string; principalId: string }> {
  const email = `client.${label.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${tenant.slug}@regress.example`;
  const invited = expectStatus(
    await as(tenant, 'admin').post<{ url: string }>('/api/v1/identity/invites', { email, kind: 'client', displayName: label }),
    201,
    `invite client ${email}`,
  );
  const accepted = expectStatus(await asApi(email).post<{ kind: string }>('/invite/v1/accept', { token: tokenOf(invited.url) }), 201, `redeem ${email}`);
  if (accepted.kind !== 'client') throw new Error(`redeemed a client invitation as ${accepted.kind}`);
  return { email, principalId: await principalId(tenant, email) };
}
