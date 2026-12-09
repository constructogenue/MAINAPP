import { test, expect } from '../support/fixtures';
import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import {
  ACCEPT,
  ENTITLEMENTS,
  INVITES,
  cx,
  expectNobody,
  expectRefusal,
  mutWorld,
  principalId,
  principalRow,
  tokenOf,
  userOf,
  type Minted,
} from './_helpers-c';

/**
 * T-SEC part c, invitations (262 ... 266): who may mint one, for which roles, and what a token is worth.
 *
 * They run in the part's MUT world (admin and proc), never in the pooled tenant: a tenant mints 50 and
 * redeems 30 an hour (`services/host/src/rate-limit.ts`). Per worker, a run spends in this file 8 mints (262, 263, 264 and 265 one each; 266 four: the
 * first, the late, the connector and the vendor invitation) and 4 redemption attempts (263 one; 266 three: the
 * first, the second by another identity, and the expired). The other files' mints in the same world come on top.
 */

const DOMAIN = 'navapath-interiors.example';
const REFUSED = { code: 'VALIDATION_FAILED', message: 'That invitation cannot be used. Ask for a new one.' };
/** The identity router's existing sentence for a missing `manage_users` (`services/identity/src/api/routes.ts` `forbidden`). */
const MANAGE_PEOPLE = 'Changing roles needs the "Manage people and roles" permission.';
/** The server's refusal of minting an invitation without `manage_users` (`route-grants.ts`, RPT-B-1). */
const SEND_INVITATIONS = 'You cannot send invitations.';

interface InviteRow {
  readonly roles: string[];
  readonly created_by: string;
  readonly kind: string;
  readonly accepted_at: unknown;
}

async function inviteRows(tenantId: string, address: string): Promise<InviteRow[]> {
  return (await db.many(`SELECT roles, created_by::text AS created_by, kind, accepted_at FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenantId, address])) as unknown as InviteRow[];
}

async function roleActions(tenantId: string, role: string): Promise<string[]> {
  return (
    await db.many(`SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2 AND grant_kind = 'action' ORDER BY grant_key`, [tenantId, role])
  ).map((r) => String(r['grant_key']));
}

test('T-SEC-262 · Invite escalation: a proc login mints an admin invitation', { tag: ['@bug'] }, async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const proc = userOf(tenant, 'proc');
  const target = email('esc', testId, DOMAIN);
  // proc holds no manage_users: the fixed branch is reachable only from a login that lacks it
  expect(await roleActions(tenant.id, 'proc')).not.toContain('manage_users');

  const res = await as(proc).post<Minted>(INVITES, { kind: 'staff', roles: ['admin'], email: target });
  const rows = await inviteRows(tenant.id, target);

  // proc minting at all is N-07's (`manage_users` on minting, RPT-B-1's grant); RPT-C-1's ceiling for holders is
  // a separate row
  await bug('N-07', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(res.body.kind).toBe('staff');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.roles).toEqual(['admin']);
      expect(rows[0]?.created_by).toBe(await principalId(tenant.id, proc));
    },
    fixed: async () => {
      expectRefusal(res, 403, 'FORBIDDEN', SEND_INVITATIONS, 'proc minting an invitation');
      expect(rows).toHaveLength(0);
    },
  });
});

test('T-SEC-263 · Invite escalation completed: redeeming the proc-minted invite yields an administrator', { tag: ['@bug'] }, async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const proc = userOf(tenant, 'proc');
  const target = email('esc.redeem', testId, DOMAIN);

  const minted = await as(proc).post<Minted>(INVITES, { kind: 'staff', roles: ['admin'], email: target });
  // redeem whatever was minted; with nothing minted, a token nobody issued
  const token = minted.status === 201 ? tokenOf(minted.body.url) : 'n'.repeat(43);
  const accepted = await as(target).post<{ kind: string; email: string }>(ACCEPT, { token });
  const entitlements = await as(target).get<{ roles: string[]; actions: string[] }>(ENTITLEMENTS);
  const made = await principalRow(tenant.id, target);

  // proc minting at all is N-07's (`manage_users` on minting, RPT-B-1's grant); RPT-C-1's ceiling for holders is
  // a separate row
  await bug('N-07', {
    symptom: async () => {
      expect(minted.status).toBe(201);
      expect(accepted.status).toBe(201);
      expect(accepted.body).toEqual({ kind: 'staff', email: target });
      expect(made?.['roles']).toEqual(['admin']);
      expect(entitlements.status).toBe(200);
      expect(entitlements.body.roles).toEqual(['admin']);
      expect(entitlements.body.actions).toContain('manage_users');
      expect(entitlements.body.actions).toContain('manage_settings');
    },
    fixed: async () => {
      // nothing to redeem: the mint was refused, and a token nobody issued opens nothing
      expectRefusal(minted, 403, 'FORBIDDEN', SEND_INVITATIONS, 'proc minting an invitation');
      expectRefusal(accepted, 400, REFUSED.code, REFUSED.message, 'redeeming a token nobody issued');
      expect(made).toBeUndefined();
      // the identity has no principal: the one refusal for a bearer that identifies nobody
      expectNobody(entitlements, 'the entitlements of an identity nobody redeemed');
    },
  });
});

test('T-SEC-264 · Invite roles are not validated against the role catalogue', { tag: ['@bug'] }, async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const target = email('ghostrole', testId, DOMAIN);
  expect(await db.value(`SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = 'no-such-role'`, [tenant.id])).toBe(0);

  const res = await as(userOf(tenant, 'admin')).post<Minted>(INVITES, { kind: 'staff', roles: ['no-such-role'], email: target });
  const rows = await inviteRows(tenant.id, target);

  await bug('RPT-C-1', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.roles).toEqual(['no-such-role']);
    },
    fixed: async () => {
      expect(res.status).toBe(400);
      expect((res.body as unknown as { code: string }).code).toBe('VALIDATION_FAILED');
      expect(res.text, 'the refusal names the role').toContain('no-such-role');
      expect(rows).toHaveLength(0);
    },
  });
});

test('T-SEC-265 · Invite roles may exceed the inviter\'s: admin invites a director', { tag: ['@bug'] }, async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const target = email('overreach', testId, DOMAIN);
  // the premise: the director holds actions the admin does not, so this is an escalation and not a lateral move
  const admin = await roleActions(tenant.id, 'admin');
  const director = await roleActions(tenant.id, 'director');
  const above = director.filter((a) => !admin.includes(a));
  expect(above).toEqual(expect.arrayContaining(['approve_po', 'approve_payment']));

  const res = await as(userOf(tenant, 'admin')).post<Minted>(INVITES, { kind: 'staff', roles: ['director'], email: target });
  const rows = await inviteRows(tenant.id, target);

  await bug('RPT-C-1', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.roles).toEqual(['director']);
    },
    fixed: async () => {
      // the ceiling's own wording: names the role or says "above your own" - and is not the manage-people sentence
      expect(res.status, res.text.slice(0, 200)).toBe(403);
      const body = res.body as unknown as { code?: string; message?: string };
      expect(body.code).toBe('FORBIDDEN');
      expect(body.message, 'the refusal says why: a role above the inviter own').toMatch(/director|above your own/i);
      expect(body.message, 'and is not the manage-people sentence (the admin holds manage_users)').not.toBe(MANAGE_PEOPLE);
      expect(body.message).not.toMatch(/manage_users|Manage people/i);
      expect(rows).toHaveLength(0);
    },
  });
});

test('T-SEC-266 · Invite token: single use, expiry, kind rules', async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const admin = as(userOf(tenant, 'admin'));

  // 1) redeemed twice: the second is refused, in the one sentence every refusal uses, and one principal exists
  const once = email('once', testId, DOMAIN);
  const first = await admin.post<Minted>(INVITES, { kind: 'staff', roles: ['proc'], email: once });
  expect(first.status).toBe(201);
  const token = tokenOf(first.body.url);
  expect((await as(once).post(ACCEPT, { token })).status).toBe(201);
  // the second redemption comes from a FRESH identity, which the used token must not make a principal
  const thief = email('once.thief', testId, DOMAIN);
  expectRefusal(await as(thief).post(ACCEPT, { token }), 400, REFUSED.code, REFUSED.message, 'the second redemption, by another identity');
  // Note: `acceptInvite` inserts the principal with the INVITE's email, so a lookup by the thief's email is empty
  // either way (the email constraint refuses it too). The identity the thief signed in as is its external id.
  expect(await db.value(`SELECT count(*)::int FROM identity.principals WHERE external_id = $1`, [thief]), 'no principal holds the second identity as its external id').toBe(0);
  expect(await db.value(`SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, once])).toBe(1);
  expect(await inviteRows(tenant.id, once)).toHaveLength(1);

  // 2) expired: no route ages an invitation, so the stored timestamp is moved
  const late = email('late', testId, DOMAIN);
  const second = await admin.post<Minted>(INVITES, { kind: 'staff', roles: ['proc'], email: late });
  expect(second.status).toBe(201);
  await sqlFixture(
    'no route ages an invitation; expiry is a stored timestamp',
    tenant.id,
    `UPDATE identity.invites SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1 AND email = $2`,
    [late],
  );
  expectRefusal(await as(late).post(ACCEPT, { token: tokenOf(second.body.url) }), 400, REFUSED.code, REFUSED.message, 'the expired invitation');
  expect((await inviteRows(tenant.id, late))[0]?.accepted_at, 'the expired invitation stays unaccepted').toBeNull();
  expect(await principalRow(tenant.id, late)).toBeUndefined();

  // 3) kind connector: refused by the contract, naming the field and the kinds there are
  const conn = email('connector', testId, DOMAIN);
  const asConnector = await admin.post(INVITES, { kind: 'connector', roles: [], email: conn });
  expect(asConnector.status).toBe(400);
  expect(asConnector.body).toMatchObject({
    code: 'VALIDATION_FAILED',
    message: 'Some of the submitted values are not valid.',
    details: [{ path: 'kind', reason: 'Invalid option: expected one of "staff"|"vendor"|"client"' }],
  });
  expect(await inviteRows(tenant.id, conn)).toHaveLength(0);

  // 4) a vendor invitation carrying roles
  const vend = email('vendor', testId, DOMAIN);
  const withRoles = await admin.post(INVITES, { kind: 'vendor', roles: ['admin'], email: vend });
  expect(withRoles.status).toBe(400);
  expect(withRoles.body).toMatchObject({
    code: 'VALIDATION_FAILED',
    message: 'Some of the submitted values are not valid.',
    details: [{ path: 'roles', reason: 'a vendor or client invitation cannot carry roles — an external principal holds none, and what it may see comes from its project or vendor link' }],
  });
  expect(await inviteRows(tenant.id, vend)).toHaveLength(0);
});
