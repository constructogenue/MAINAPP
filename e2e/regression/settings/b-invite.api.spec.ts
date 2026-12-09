import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import { NAVAPATH, mineTenant, roleId, userOf, tid } from './_helpers-b';

/**
 * T-SET: minting an invitation through the API as a login without `manage_users`.
 * The drawn form is T-SET-018 and T-SET-032 (N-01); this row is the API half.
 *
 * Plan deviation: `pool` → the worker's own tenant. Every POST, accepted or
 * refused, counts against the tenant's 50 invitations an hour
 * (`limitInvitesCreated`), and today both are accepted and left outstanding;
 * the pool's budget and its invitation list are shared by both halves of this
 * module across every run.
 */

test('T-SET-156 · E4 invite: minted by a login without `manage_users`', { tag: ['@bug'] }, async ({ testId }) => {
  const mine = await mineTenant();
  for (const role of ['finance', 'zero'] as const) {
    const address = email(`probe.${role}`, tid(testId), NAVAPATH);
    const res = await api(userOf(mine, role)).post<{ url?: string; kind?: string }>('/api/v1/identity/invites', { email: address, kind: 'staff' });
    const rows = await db.many(`SELECT created_by, kind, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [mine.id, address]);
    const creator = await roleId(mine, role);
    // N-07's alone (`manage_users` on minting); RPT-C-1's ceiling and redemption checks are separate rows
    await bug('N-07', {
      symptom: async () => {
        expect(res.status, `${role}: POST /api/v1/identity/invites`).toBe(201);
        expect(res.body.url).toMatch(/^http:\/\/localhost:3000\/\?invite=[A-Za-z0-9_-]{32,}$/);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.['created_by']).toBe(creator);
        expect(rows[0]?.['kind']).toBe('staff');
      },
      fixed: async () => {
        expect(res.status, `${role}: POST /api/v1/identity/invites`).toBe(403);
        expect(rows).toHaveLength(0);
      },
    });
  }
});
