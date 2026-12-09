import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api } from '../support/api';
import { db, sqlFixture, suspendTenantDirectly } from '../support/db';
import { bug } from '../support/known-bugs';
import { ORIGIN } from '../support/env';
import { PROVISION_WAIT_MS, provisionTenant, type Tenant } from '../support/tenants';
import { OPERATOR, RUNTAG, clientLogin, consoleDay, findOrgRow, rowCells, userOf, vendorLogin } from './_helpers';

/**
 * T-ADM: a suspended organisation (RPT-C-19) — what its people can still do,
 * and what the console shows of it.
 *
 * Plan deviation: the plan's `rg-adm-susp` is a tenant of this file's own,
 * provisioned once per worker through the support `provisionTenant` (slug
 * `rg-admin-susp-w<n>-<tag>-…`), with a vendor and a client login, because
 * suspending the pooled tenant would break every other test of the module. No API or screen sets a tenant's status, so it is
 * set through `sqlFixture` — the product gap is RPT-C-19's own.
 */

interface Suspended {
  readonly tenant: Tenant;
  readonly vendor: string;
  readonly client: string;
}

/**
 * The suspended tenant is provisioned through the support `provisionTenant`,
 * which is not paced: it retries a throttle for up to PROVISION_WAIT_MS. Then a
 * vendor and a client login (an invitation each) and the module switches.
 */
const SUSPENDED_TENANT_TIMEOUT = 60_000 + PROVISION_WAIT_MS + 3 * 2_000;

let made: Promise<Suspended> | null = null;
function suspendedTenant(): Promise<Suspended> {
  made ??= (async () => {
    const tenant = await provisionTenant(`admin susp w${String(process.env['TEST_WORKER_INDEX'] ?? '0')} ${RUNTAG}`, ['admin']);
    const vendor = await vendorLogin(tenant, 'T-ADM-058');
    const client = await clientLogin(tenant, 'T-ADM-058');
    await suspendTenantDirectly('no API or screen sets a tenant status (RPT-C-19): suspend it directly', tenant.id);
    return { tenant, vendor: vendor.email, client: client.email };
  })();
  return made;
}

async function statusOf(tenantId: string): Promise<string> {
  return String(await db.value(`SELECT status FROM tenancy.tenants WHERE id = $1`, [tenantId]));
}

test('T-ADM-058 · A suspended organisation keeps full access', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(SUSPENDED_TENANT_TIMEOUT);
  const s = await suspendedTenant();
  expect(await statusOf(s.tenant.id)).toBe('suspended');

  const web = await asUser(userOf(s.tenant, 'admin'), 'web');
  await web.goto('/');
  const vendor = await asUser(s.vendor, 'vendor-portal');
  await vendor.goto('/');
  const client = await asUser(s.client, 'client-portal');
  await client.goto('/');

  const reads = [
    ['staff', await api(userOf(s.tenant, 'admin')).get<{ code?: string }>('/api/v1/projects')],
    ['vendor', await api(s.vendor).get<{ code?: string }>('/api/v1/portal/vendor/orders')],
    ['client', await api(s.client).get<{ code?: string }>('/api/v1/portal/client/projects')],
  ] as const;

  // A locked sign-in bucket is not the symptom: fail naming it, so it never reads as
  // "RPT-C-19 no longer reproduces". The usual cause is the stack-last lockout test
  // (T-AUTH-083), which locks a portal's sign-in bucket for 15 minutes.
  for (const page of [web, vendor, client]) await expectNotThrottled(page);
  for (const [who, r] of reads) {
    if (r.status === 429 || r.body.code === 'RATE_LIMITED') {
      throw new Error(`the ${who} read was rate limited (${String(r.status)} ${r.text.slice(0, 120)}): usually the stack-last lockout, T-AUTH-083. RPT-C-19 was not tested.`);
    }
  }

  await bug('RPT-C-19', {
    symptom: async () => {
      // the loading skeletons draw an h1 too, so the pages' own content is what is read
      await expect(web.getByRole('heading', { level: 1 }).first()).toHaveText(/^Good (morning|afternoon|evening)$/);
      await expect(web.locator('header.pgh p.ps')).toContainText('setup steps done');
      await expect(vendor.getByRole('heading', { level: 1, name: 'Your orders' }).first()).toBeVisible();
      await expect(vendor.locator('div.pgh p.ps')).toHaveText('0 orders');
      await expect(client.getByRole('heading', { level: 1, name: 'Your projects' }).first()).toBeVisible();
      await expect(client.locator('div.pgh p.ps')).toHaveText('1 project');
      expect(reads.map(([who, r]) => [who, r.status])).toEqual([
        ['staff', 200],
        ['vendor', 200],
        ['client', 200],
      ]);
    },
    fixed: async () => {
      for (const page of [web, vendor, client]) await expect(page.getByText('This organisation is not currently active.')).toBeVisible();
      expect(reads.map(([who, r]) => [who, r.status, r.body.code])).toEqual([
        ['staff', 403, 'TENANT_INACTIVE'],
        ['vendor', 403, 'TENANT_INACTIVE'],
        ['client', 403, 'TENANT_INACTIVE'],
      ]);
    },
  });
});

test('T-ADM-059 · The console does not show whether an organisation is suspended', async ({ asUser }) => {
  test.setTimeout(SUSPENDED_TENANT_TIMEOUT);
  const s = await suspendedTenant();
  expect(await statusOf(s.tenant.id)).toBe('suspended');
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  const row = await findOrgRow(page, s.tenant.slug);
  const cells = await rowCells(row);
  // the date goes through `consoleDay` (CF-RG-03: the UTC day while that is open, India's once fixed)
  const lastActive = await db.value(`SELECT ${consoleDay('last_active_at')} FROM tenancy.tenant_directory WHERE tenant_id = $1`, [s.tenant.id]);
  // the row is the four columns and nothing else: no status anywhere in it
  expect(cells).toEqual({
    legalName: s.tenant.name,
    // provisioned by the support provisioner with the web app as its origin
    sub: `${s.tenant.slug} · ${ORIGIN.web}`,
    plan: '—',
    planTitle: 'No plan has been recorded for this organisation.',
    tally: 'Never connected',
    lastActive: lastActive === null ? 'Not yet' : String(lastActive),
  });
  await expect(row.locator('td')).toHaveCount(4);
  await expect(page.getByRole('button', { name: /suspend|reactivate/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /suspend|reactivate/i })).toHaveCount(0);
});
