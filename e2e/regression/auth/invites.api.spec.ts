import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import {
  ACCEPT,
  ENTITLEMENTS,
  INVITES,
  base64url,
  inviteRow,
  mintInvite,
  principalByEmail,
  principalsWithEmail,
  tokenOf,
  userOf,
  inviteTenant,
  withProvisionTime,
} from './_helpers';

/**
 * T-AUTH at the API: redeeming an invitation (`POST /invite/v1/accept`,
 * `services/host/src/api/invite.ts`) and who may mint one (report C-1, N-07).
 *
 * Every refusal of `/accept` is one body, whatever the reason, so the route
 * tells a guesser nothing.
 */

const REFUSED = { code: 'VALIDATION_FAILED', message: 'That invitation cannot be used. Ask for a new one.' };

interface Refusal {
  readonly code: string;
  readonly message: string;
}

const pick = (b: Refusal) => ({ code: b.code, message: b.message });

async function principalsByExternalId(externalId: string) {
  return db.many(`SELECT tenant_id, id, kind, roles, email FROM identity.principals WHERE external_id = $1`, [externalId]);
}

test('T-AUTH-070 · An invitation can be redeemed only once', async ({ testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const invited = email('meera.pillai', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: invited, kind: 'staff', roles: ['site'] });
  const token = tokenOf(minted.url);

  const first = await api(invited).post(ACCEPT, { token });
  expect(first.status).toBe(201);
  const second = await api(email('meera.again', testId, 'navapath-interiors.example')).post<Refusal>(ACCEPT, { token });
  expect(second.status).toBe(400);
  expect(pick(second.body)).toEqual(REFUSED);
  expect(await principalsWithEmail(invited)).toHaveLength(1);
});

test('T-AUTH-071 · An expired invitation is refused with the same words', async ({ testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const invited = email('arjun.hegde', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: invited, kind: 'staff', roles: ['site'] });
  const row = await inviteRow(tenant.id, invited);
  await sqlFixture(
    'no route ages an invitation; expiry is a stored timestamp',
    tenant.id,
    `UPDATE identity.invites SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1 AND id = $2`,
    [row['id']],
  );
  const res = await api(invited).post<Refusal>(ACCEPT, { token: tokenOf(minted.url) });
  expect(res.status).toBe(400);
  expect(pick(res.body)).toEqual(REFUSED);
  expect((await inviteRow(tenant.id, invited))['accepted_at']).toBeNull();
  expect(await principalsWithEmail(invited)).toHaveLength(0);
});

test('T-AUTH-072 · A malformed token is refused before any lookup', async ({ testId }) => {
  // Plan deviation: "count unchanged" is scoped to this test's bearer, not the
  // whole table — other modules create principals concurrently.
  const bearer = email('malformed.token', testId, 'navapath-interiors.example');
  for (const token of [base64url(31, `${testId}:short`), base64url(257, `${testId}:long`)]) {
    const res = await api(bearer).post<Refusal>(ACCEPT, { token });
    expect(res.status).toBe(400);
    expect(pick(res.body)).toEqual(REFUSED);
  }
  expect(await principalsByExternalId(bearer)).toHaveLength(0);
  expect(await principalsWithEmail(bearer)).toHaveLength(0);
});

test('T-AUTH-073 · An unknown well-formed token is indistinguishable from an expired one', async ({ testId }) => {
  const bearer = email('unknown.token', testId, 'navapath-interiors.example');
  const res = await api(bearer).post<Refusal>(ACCEPT, { token: base64url(43, `${testId}:${String(Date.now())}`) });
  expect(res.status).toBe(400);
  // the exact body T-AUTH-071 gets for an expired one (the request id aside)
  expect(pick(res.body)).toEqual(REFUSED);
  expect(Object.keys(res.body as object).sort()).toEqual(['code', 'message', 'requestId']);
  expect(await principalsByExternalId(bearer)).toHaveLength(0);
});

test('T-AUTH-074 · Redemption is not bound to the invited address', { tag: ['@bug'] }, async ({ testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const invited = email('invited', testId, 'navapath-interiors.example');
  const someoneElse = email('someoneelse', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: invited, kind: 'staff', roles: ['site'] });
  const res = await api(someoneElse).post<{ kind: string; email: string }>(ACCEPT, { token: tokenOf(minted.url) });
  const made = await principalsByExternalId(someoneElse);
  await bug('RPT-C-1', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(made).toHaveLength(1);
      expect(made[0]?.['tenant_id']).toBe(tenant.id);
      expect(made[0]?.['roles']).toEqual(['site']);
      // and the stranger signs in as that login
      expect((await api(someoneElse).get<{ roles: string[] }>(ENTITLEMENTS)).body.roles).toEqual(['site']);
    },
    fixed: async () => {
      expect(res.status).toBe(400);
      expect(made).toHaveLength(0);
      expect((await inviteRow(tenant.id, invited))['accepted_at']).toBeNull();
    },
  });
});

test('T-AUTH-075 · Any staff login can mint an Administrator invitation', { tag: ['@bug'] }, async ({ testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const probe = email('probe', testId, 'navapath-interiors.example');
  const proc = await principalByEmail(tenant.id, userOf(tenant, 'proc'));
  const minted = await api(userOf(tenant, 'proc')).post<{ url: string }>(INVITES, { email: probe, kind: 'staff', roles: ['admin'] });
  const rows = await db.many(`SELECT created_by, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, probe]);

  // the subject is N-07's alone (`manage_users` on minting); RPT-C-1's ceiling and redemption checks are separate rows
  await bug('N-07', {
    symptom: async () => {
      expect(minted.status).toBe(201);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['created_by']).toBe(proc?.['id']);
      expect(rows[0]?.['roles']).toEqual(['admin']);
      const accepted = await api(probe).post<{ kind: string; email: string }>(ACCEPT, { token: tokenOf(minted.body.url) });
      expect(accepted.status).toBe(201);
      const ent = await api(probe).get<{ roles: string[]; actions: string[] }>(ENTITLEMENTS);
      expect(ent.status).toBe(200);
      expect(ent.body.roles).toEqual(['admin']);
      // exactly what the tenant's own administrator holds, user and settings management included
      const admins = await api(userOf(tenant, 'admin')).get<{ actions: string[] }>(ENTITLEMENTS);
      expect([...ent.body.actions].sort()).toEqual([...admins.body.actions].sort());
      expect(ent.body.actions).toContain('manage_users');
      expect(ent.body.actions).toContain('manage_settings');
    },
    fixed: async () => {
      expect(minted.status).toBe(403);
      expect(rows).toHaveLength(0);
    },
  });
});
