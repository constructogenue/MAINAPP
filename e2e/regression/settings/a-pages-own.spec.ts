import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { ORIGIN } from '../support/env';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, card, portalAccount, userOf, workerTenant } from './_helpers-a';

/**
 * T-SET render rows whose figures count the whole tenant: Company's "n of 4
 * supplied", People's counts, Numbering's next numbers, the trades in use, the
 * client and vendor logins, the locations and the audit count.
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`,
 * `_helpers-a.ts`), because the `b-*` specs write to the same pooled tenant at
 * the same time and a tenant-wide figure there is a race (review rule 5). Each
 * figure is compared, exactly, with the DB read in the same test.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

test('T-SET-002 · Company renders', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Company');
  const org = card(page, 'This organisation');
  await expect(org.locator('dt')).toHaveText(['Legal name', 'Slug', 'App origin']);
  await expect(org.locator('dd')).toHaveText([tenant.name, tenant.slug, ORIGIN.web]);
  const supplied = await db.maybe(
    `SELECT ((gstin IS NOT NULL)::int + (pan IS NOT NULL)::int + (tan IS NOT NULL)::int + (cin IS NOT NULL)::int) AS n FROM tenancy.company_profile WHERE tenant_id = $1`,
    [tenant.id],
  );
  await expect(card(page, 'Registered details').locator('.pill')).toHaveText(`${String(supplied?.['n'] ?? 0)} of 4 supplied`);
  await expect(card(page, 'Operational defaults').getByRole('button', { name: 'Save defaults' })).toBeVisible();
});

test('T-SET-004 · People renders', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/people');
  const counts = await db.one(
    `SELECT count(*) FILTER (WHERE disabled_at IS NULL)::int AS active, count(*)::int AS total FROM identity.principals WHERE tenant_id = $1 AND kind = 'staff'`,
    [tenant.id],
  );
  const people = card(page, /^People — /);
  await expect(people.locator('h2.ct')).toHaveText(`People — ${String(counts['active'])} active of ${String(counts['total'])}`);
  await expect(people.locator('thead th')).toHaveText(['Who', 'State', 'May do (tenant-wide)', 'Works on', 'Change']);
  await expect(card(page, 'Outstanding invitations')).toHaveCount(1);
  await expect(card(page, 'Invite someone').getByRole('button', { name: 'Create invitation link' })).toBeVisible();
});

test('T-SET-008 · Numbering renders', async ({ asUser }) => {
  const series = expectStatus(
    await api(userOf(tenant, 'admin')).get<{ items: Array<{ moduleType: string; number: string }> }>('/api/v1/settings/number-series'),
    200,
    'read the series',
  );
  const next = new Map(series.items.map((s) => [s.moduleType, s.number]));
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  for (const [title, type] of [
    ['Purchase orders', 'purchase_order'],
    ['Payment vouchers', 'payment_voucher'],
    ['Tax invoices', 'tax_invoice'],
  ] as const) {
    const section = card(page, new RegExp(`^${title}$`));
    await expect(section.locator('dl.kv dt'), title).toHaveText(['Next number', 'Financial year']);
    await expect(section.locator('dl.kv dd code')).toHaveText(next.get(type) ?? '(missing)');
    await expect(section.getByRole('button', { name: 'Save this format' })).toBeVisible();
  }
});

test('T-SET-009 · Trade packages renders', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/trade-packages');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Trade packages');
  const inUse = Number(await db.value(`SELECT count(*)::int FROM projects.trade_packages WHERE tenant_id = $1 AND is_active`, [tenant.id]));
  await expect(card(page, /^Trades — /).locator('h2.ct')).toHaveText(`Trades — ${String(inUse)} in use`);
  await expect(card(page, 'Add a trade').getByRole('button', { name: 'Add this trade' })).toBeVisible();
});

test('T-SET-011 · Client access renders', async ({ asUser }) => {
  const client = await portalAccount(tenant, 'client', 'seta');
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/client-access');
  // the plan's "— 1" is the pool's one client login; here the count is the DB's, read now
  const count = Number(await db.value(`SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1 AND kind = 'client'`, [tenant.id]));
  const logins = card(page, /^Client logins — /);
  await expect(logins.locator('h2.ct')).toHaveText(`Client logins — ${String(count)}`);
  await expect(logins.locator('thead th')).toHaveText(['Client', 'State', 'Can see', 'Give access to']);
  await expect(logins.locator('tbody tr', { hasText: client.email })).toHaveCount(1);
});

test('T-SET-012 · Vendor access renders', async ({ asUser }) => {
  const vendor = await portalAccount(tenant, 'vendor', 'seta');
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/vendor-access');
  const count = Number(await db.value(`SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1 AND kind = 'vendor'`, [tenant.id]));
  const logins = card(page, /^Vendor logins — /);
  await expect(logins.locator('h2.ct')).toHaveText(`Vendor logins — ${String(count)}`);
  await expect(logins.locator('thead th')).toHaveText(['Login', 'State', 'Represents', 'Give access to']);
  await expect(logins.locator('tbody tr', { hasText: vendor.email })).toHaveCount(1);
});

test('T-SET-013 · Stock locations renders', async ({ asUser, testId }) => {
  // one location, so the table is drawn rather than the empty state
  expectStatus(
    await api(userOf(tenant, 'admin')).post('/api/v1/purchase-orders/stock/locations', { name: uniqueName('Hebbal yard', testId), kind: 'store' }),
    201,
    'register a location',
  );
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/inventory');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Stock locations');
  const policy = expectStatus(await api(userOf(tenant, 'admin')).get<{ status: string }>('/api/v1/purchase-orders/stock/costing-policy'), 200, 'costing policy');
  await expect(card(page, 'Costing method').locator('dd .pill')).toHaveText(policy.status === 'confirmed' ? 'Confirmed' : 'Provisional');
  const count = Number(await db.value(`SELECT count(*)::int FROM procurement.stock_locations WHERE tenant_id = $1`, [tenant.id]));
  const locations = card(page, /^Stock locations/);
  await expect(locations.locator('h2.ct .sub')).toHaveText(`${String(count)} registered`);
  await expect(locations.locator('thead th')).toHaveText(['Name', 'Kind', 'State', '']);
  await expect(locations.getByRole('button', { name: 'Register location' })).toBeVisible();
});

test('T-SET-014 · Activity log renders', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/audit');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Activity log');
  const count = Number(await db.value(`SELECT count(*)::int FROM workflow.audit_events WHERE tenant_id = $1`, [tenant.id]));
  await expect(card(page, /^Audit — /).locator('h2.ct')).toHaveText(`Audit — ${String(count)} events`);
});
