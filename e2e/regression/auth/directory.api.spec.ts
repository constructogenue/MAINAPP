import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { gstin, pan } from '../support/ids';
import { freshTenant, portalLogin } from '../support/tenants';
import { userOf } from './_helpers';

/** T-AUTH at the API: the directory of addresses, which under local auth is a list of credentials (report C-12). */

interface Listing {
  readonly items: Array<{ email: string }>;
}

test('T-AUTH-065 · Any staff login reads the whole directory of addresses', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  // Plan deviation: a tenant of its own, not the pool. The assertion is on the
  // WHOLE directory, which the pool (shared by every auth spec and reused
  // across runs) grows past the 200-row window of `?limit=200` over time.
  const own = await freshTenant(testInfo, ['admin', 'director', 'finance', 'sales']);
  const admin = api(userOf(own, 'admin'));
  const vendor = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name: 'Prakashvahini Electricals Private Limited',
      code: 'PVE-01',
      gstin: gstin(`${own.slug}:PVE-01`),
      pan: pan(`${own.slug}:PVE-01`),
    }),
    201,
    'create vendor',
  );
  const project = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', { code: 'ANU-LAB-01', name: 'Whitefield lab interiors', clientName: 'Anuvanshik Lifesciences Private Limited' }),
    201,
    'create project',
  );
  const vendorLogin = await portalLogin(own, 'vendor', vendor.id, `Prakashvahini ${testId}`);
  const clientLogin = await portalLogin(own, 'client', project.id, `Anuvanshik ${testId}`);

  const everyone = (await db.many(`SELECT email FROM identity.principals WHERE tenant_id = $1`, [own.id])).map((r) => String(r['email'])).sort();
  const staff = (await db.many(`SELECT email FROM identity.principals WHERE tenant_id = $1 AND kind = 'staff'`, [own.id])).map((r) => String(r['email'])).sort();
  expect(everyone).toHaveLength(6);
  expect(everyone).toContain(vendorLogin.email);
  expect(everyone).toContain(clientLogin.email);

  const sales = api(userOf(own, 'sales'));
  const principals = await sales.get<Listing>('/api/v1/identity/principals?limit=200');
  const people = await sales.get<Listing>('/api/v1/settings/people?limit=200');

  await bug('RPT-C-12', {
    symptom: async () => {
      expect(principals.status).toBe(200);
      // every address in the tenant, the two portal logins included
      expect(principals.body.items.map((p) => p.email).sort()).toEqual(everyone);
      expect(people.status).toBe(200);
      // Plan deviation: `/settings/people` lists STAFF only (`services/host/src/api/people.ts`,
      // `pagePrincipalsOfKind(tx, 'staff', …)`), so the portal logins are not in it; what it
      // gives a sales login is every staff address, the administrator's included.
      expect(people.body.items.map((p) => p.email).sort()).toEqual(staff);
    },
    fixed: async () => {
      expect(principals.status).toBe(403);
      expect(people.status).toBe(403);
    },
  });
});
