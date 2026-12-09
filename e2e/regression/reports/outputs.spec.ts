import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { captureDownload } from '../support/files';
import { db } from '../support/db';
import { BHITARANG, PROVISION, SAMARACHANA, WIDE, allPages, asApi, expectNotThrottled, open, world } from './_helpers';

/**
 * T-RPT-083 to -087: outputs the product says it does not make (OUT-034 to OUT-038), and what the two portals give a
 * client and a vendor.
 *
 * Plan deviation (-086): the plan names "Bhitarang LIP-01". The seeded client login is Samarachana's (`clientPortal`), and
 * the project it is linked to is read from `identity.principal_links`, not assumed (CF-RG-78: the seed links it to LIP-01
 * and not to SUK-01), so the row holds whichever way that goes.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

test('T-RPT-083 · Change orders carry only the client\'s signed approval, and the screen says only Export', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const anu = (await allPages<{ id: string; code: string }>(asApi(admin), '/api/v1/projects')).find((p) => p.code === 'ANU-01');
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${anu?.id ?? ''}/change-orders`);
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('Variations');
  // the header's actions are Export and New variation, and nothing else
  const actions = page.locator('main header.pgh .pgh-a').locator('a, button');
  await expect(actions).toHaveText(['Export', 'New variation']);
  // the one file control a variation carries is the client's signed approval, on a variation waiting for the client,
  // for someone who may upload (RPT-C-28): one per waiting card, and none on a draft or a decided one
  const waiting = page.locator('div.variation').filter({ has: page.locator('.vh .pill', { hasText: 'Waiting for client' }) });
  const files = page.locator('main input[type="file"]');
  await expect(files).toHaveCount(await waiting.count());
  await expect(page.locator('div.variation').filter({ hasNot: page.locator('.vh .pill', { hasText: 'Waiting for client' }) }).locator('input[type="file"]')).toHaveCount(0);
  await open(page, `/projects/${anu?.id ?? ''}/change-orders?new=1`);
  // the new-variation form is there, and it has no file control
  await expect(page.locator('#raise form')).toBeVisible();
  await expect(page.locator('#raise input[type="file"]')).toHaveCount(0);
  await expect(page.locator('#raise').getByText(/attach|upload/i)).toHaveCount(0);
});

test('T-RPT-084 · Handover says there is no handover pack', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const anu = (await allPages<{ id: string; code: string }>(asApi(admin), '/api/v1/projects')).find((p) => p.code === 'ANU-01');
  const page = await asUser(admin);
  await open(page, `/projects/${anu?.id ?? ''}/handover`);
  await expectNotThrottled(page);
  await expect(page.getByText('There is no handover pack to download', { exact: true })).toBeVisible();
  await expect(page.locator('main a[href*="handover-pack"], main a[href$=".pdf"]')).toHaveCount(0);
});

test('T-RPT-085 · Company says there is no logo upload', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/settings/company');
  await expectNotThrottled(page);
  await expect(page.getByText('No logo upload', { exact: true })).toBeVisible();
  await expect(page.locator('main input[type="file"]')).toHaveCount(0);
});

test('T-RPT-086 · A client can download its own tax invoice from the portal', { tag: ['@bug'] }, async ({ asUser }) => {
  const login = SAMARACHANA?.clientPortal.email ?? '';
  const linked = await db.many(
    `SELECT l.subject_id::text AS project FROM identity.principal_links l JOIN identity.principals p ON p.id = l.principal_id AND p.tenant_id = l.tenant_id
      WHERE p.email = $1 AND l.subject_kind = 'client' AND l.tenant_id = (SELECT id FROM tenancy.tenants WHERE slug = $2)`,
    [login, SAMARACHANA?.slug ?? ''],
  );
  expect(linked.length, 'the seeded client login is linked to one project').toBe(1);
  const lip = String(linked[0]?.['project']);
  const page = await asUser(login, 'client-portal');
  await page.setViewportSize(WIDE);
  await page.goto(`/projects/${lip}/billing`);
  await expectNotThrottled(page);
  // each invoice is one card of the billing list; the seeded project holds one
  const invoices = page.locator('ul.card-list > li.card');
  const hrefs = page.locator('a[href*="download"], a[href$=".pdf"], a[download]');
  await expect(invoices).toHaveCount(1);
  await expect(invoices.first()).toContainText('INV/');
  await bug('O-03', {
    symptom: async () => {
      // invoices are listed with no download beside them
      await expect(hrefs).toHaveCount(0);
    },
    fixed: async () => {
      for (const card of await invoices.all()) await expect(card.locator('a[href*="download"], a[href$=".pdf"], a[download]'), 'a download on each invoice').toHaveCount(1);
    },
  });
  await page.goto(`/projects/${lip}/documents`);
  await expectNotThrottled(page);
  await bug('O-03', {
    symptom: async () => {
      await expect(page.getByText('Documents are not shared here yet', { exact: true })).toBeVisible();
    },
    fixed: async () => {
      await expect(page.getByText('Documents are not shared here yet')).toHaveCount(0);
      // the project's one invoice, and its download gives the PDF
      const listed = page.locator('.p-body a[href*="download"], .p-body a[href$=".pdf"], .p-body a[download]');
      await expect(listed).toHaveCount(1);
      const file = await captureDownload(page, () => listed.first().click());
      expect(file.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // and an invoice it cannot reach is a refusal on Billing, not an error page
      await page.goto(`/projects/${lip}/billing/${randomUUID()}/download`);
      await expect(page).toHaveURL(new RegExp(`/projects/${lip}/billing\\?pdf=refused$`));
      await expect(page.getByText('The PDF could not be made for this invoice.', { exact: true })).toBeVisible();
    },
  });
});

test('T-RPT-087 · The vendor portal says documents are not offered yet', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.vendorPortal.email ?? '', 'vendor-portal');
  await page.goto('/documents');
  await expectNotThrottled(page);
  await expect(page.getByText('Documents are not shared here yet', { exact: true })).toBeVisible();
  await expect(page.getByText('This portal has no way yet to list or download documents for you', { exact: false })).toBeVisible();
  // no copy of any order is offered
  await expect(page.locator('main a[href$=".pdf"], main a[download]')).toHaveCount(0);
});
