import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db } from '../support/db';
import { api, expectStatus } from '../support/api';
import { captureDownload } from '../support/files';
import { financialYear, isoDate, todayIST } from '../support/ids';
import { confirmationOf, fillReceipt, inr, receiptButton, receiptForm } from '../money/_helpers';
import {
  CP,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  asClient,
  cancelInvoice,
  clientLogin,
  ensureInvoicing,
  makeProject,
  open,
  projectUrl,
  raiseInvoice,
  receive,
  staff,
  statNote,
  statValue,
  type PortalBilling,
} from './_helpers';
import type { Locator, Page } from '@playwright/test';

/** T-CP-017 to 023 and 058: Documents (SCR-006) and Billing (`/projects/[id]/billing`, SCR-005, CTL-338, CTL-339). */

const NANDINI = 'nandini.rathore@sukshmajivika-labs.example';

/**
 * The plan reads the seeded client Nandini Rathore on SUK-01, and the seed links her login to SUK-01 (CF-RG-78 looked the
 * project up by code in any tenant and linked LIP-01). The project is read from her own link (`identity.principal_links`) and
 * every figure is read from the database for that project; `expectNandiniOn` pins that the link is SUK-01.
 */
async function expectNandiniOn(link: { id: string; tenantId: string }): Promise<void> {
  const code = String(await db.value(`SELECT code FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [link.tenantId, link.id]));
  expect(code).toBe('SUK-01');
}

/** Her one link, with the tenant it is in: the seeded tenant is named, so no other tenant's login of the same address is read. */
async function nandiniProject(): Promise<{ id: string; tenantId: string }> {
  const link = await db.one(
    `SELECT l.subject_id::text AS id, l.tenant_id::text AS tenant_id
       FROM identity.principal_links l
       JOIN identity.principals pr ON pr.tenant_id = l.tenant_id AND pr.id = l.principal_id
       JOIN tenancy.tenants t ON t.id = pr.tenant_id
      WHERE t.slug = 'samarachana-fitouts' AND pr.email = $1`,
    [NANDINI],
  );
  return { id: String(link['id']), tenantId: String(link['tenant_id']) };
}

const invoiceCard = (page: Page, number: string): Locator => page.locator('ul.card-list li.card').filter({ has: page.locator('.top b', { hasText: number }) });
const kv = (scope: Locator, term: string): Locator => scope.locator(`dl.kv dt:text-is("${term}") + dd`);

function syntheticPdf(title: string): Buffer {
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

test('T-CP-017 · Documents is an honest empty state, even when the vault holds the project\'s files', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  // Plan deviation: the plan has the admin upload, but only a role holding `upload_document` can (the admin is refused 403
  // "You cannot upload documents."), so the accountant, who holds it, uploads.
  const uploader = staff(tenant, 'accountant');
  const fileName = `AND-01 signed agreement ${testId}.pdf`;
  const bytes = syntheticPdf(fileName);
  const form = expectStatus(
    await uploader.post<{ objectKey: string; url: string; fields: Record<string, string> }>('/api/v1/workflow/documents/uploads', { fileName, contentType: 'application/pdf', sizeBytes: bytes.length }),
    201,
    'start the upload',
  );
  const body = new FormData();
  for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  expect(stored.status, 'the storage accepts the upload').toBe(204);
  const doc = expectStatus(
    await uploader.post<{ id: string }>('/api/v1/workflow/documents', { objectKey: form.objectKey, entityType: 'project', entityId: pa.id, projectId: pa.id, fileName }),
    201,
    'register the document',
  );
  // the vault holds the file for PA
  expect(await db.value(`SELECT count(*)::int FROM workflow.documents WHERE tenant_id = $1 AND id = $2`, [tenant.id, doc.id])).toBe(1);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'documents'));
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible();
  // Since O-03 the page lists the client's own tax invoices (T-RPT-086); the firm's other files are not shared, and it says so.
  // PA has no invoice, so nothing is listed. Declared absence: the guard is against a partial list of vault files leaking in
  await expect(page.getByText('No tax invoices yet', { exact: true })).toBeVisible();
  await expect(page.getByText('Other files are not shared here yet', { exact: true })).toBeVisible();
  await expect(page.getByText(fileName)).toHaveCount(0);
  await expect(page.locator('.p-body a')).toHaveCount(0);
  // no client-portal route lists documents. An unmatched path under /portal/client falls through to the staff tree, which
  // refuses a portal principal with the staff sentence (`portal.ts:150-155`): CF-RG-84, where "not here" is meant.
  for (const route of [`${CP}/projects/${pa.id}/documents`, `${CP}/documents`]) {
    const res = await asClient(ca.email).get<{ code: string; message: string }>(route);
    await bug('CF-RG-84', {
      symptom: async () => {
        expect([res.status, res.body.code, res.body.message], route).toEqual([403, 'FORBIDDEN', 'This is the staff application. A client account signs in at its own portal.']);
      },
      fixed: async () => {
        expect([res.status, res.body.code], route).toEqual([404, 'NOT_FOUND']);
      },
    });
  }
});

test('T-CP-018 · Billing renders the invoices, and the totals match', { tag: ['@bug'] }, async ({ asUser }) => {
  const link = await nandiniProject();
  const id = link.id;
  await expectNandiniOn(link);
  const rows = await db.many(
    `SELECT i.number, i.state, i.provisional, i.taxable::text AS taxable, i.cgst::text AS cgst, i.sgst::text AS sgst, i.igst::text AS igst,
            i.round_off::text AS round_off, i.total::text AS total, i.description,
            to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date, to_char(i.expected_on, 'YYYY-MM-DD') AS expected_on,
            (SELECT coalesce(sum(r.amount), 0)::text FROM finance.client_receipts r WHERE r.tenant_id = i.tenant_id AND r.invoice_id = i.id) AS received
       FROM finance.client_invoices i WHERE i.tenant_id = $1 AND i.project_id = $2 ORDER BY i.number`,
    [link.tenantId, id],
  );
  expect(rows).toHaveLength(1);
  const r = rows[0];
  if (r === undefined) throw new Error('her project has no invoice');
  const total = String(r['total']);
  const received = String(r['received']);
  const balance = (BigInt(total) - BigInt(received)).toString();
  const page = await asUser(NANDINI, 'client-portal');
  await open(page, projectUrl(id, 'billing'));
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  await expect(statValue(page, 'Invoiced')).toHaveText(inr(total));
  await expect(statNote(page, 'Invoiced')).toHaveText('with GST');
  await expect(statValue(page, 'Paid')).toHaveText(inr(received));
  await expect(statNote(page, 'Paid')).toHaveText('received by your contractor');
  await expect(statValue(page, 'Due')).toHaveText(inr(balance));
  await expect(statNote(page, 'Due')).toHaveText('still to pay');
  const c = invoiceCard(page, String(r['number']));
  await expect(c).toHaveCount(1);
  expect(String(r['number'])).toMatch(new RegExp(`^INV/${financialYear(String(r['invoice_date']))}/\\d{4}$`));
  await expect(c.locator('.top small')).toHaveText(`${String(r['invoice_date'])} · ${String(r['description'])}`);
  await expect(c.locator('.top .pill')).toHaveText('Issued');
  await expect(c.locator('.amt .num')).toHaveText(inr(total));
  await expect(c.locator('.amt small')).toHaveText('invoiced, with GST');
  await expect(kv(c, 'Taxable value')).toHaveText(inr(String(r['taxable'])));
  expect(r['provisional']).toBe(true);
  await expect(kv(c, 'CGST · SGST · IGST')).toHaveText(`${inr(String(r['cgst']))} · ${inr(String(r['sgst']))} · ${inr(String(r['igst']))} Provisional`);
  await expect(kv(c, 'CGST · SGST · IGST').locator('.pill')).toHaveText('Provisional');
  await expect(kv(c, 'Round off')).toHaveText(inr(String(r['round_off'])));
  await expect(kv(c, 'Paid')).toHaveText(inr(received));
  await expect(kv(c, 'Due')).toHaveText(`${inr(balance)} · expected ${String(r['expected_on'])}`);
  await expect(c.getByText('Draft: provisional rates — the GST rate is still to be confirmed.')).toBeVisible();
  // the totals equal the receivables summary the API reports
  const api = (await asClient(NANDINI).get<PortalBilling>(`${CP}/projects/${id}/billing`)).body;
  expect([api.invoiced, api.received, api.balance]).toEqual([total, received, balance]);
  // Printed (O-04), beyond the plan row (a page row): the billing as it reads, at the sheet's content width (A4 less the
  // stylesheet's 12 mm margins), no control or navigation on the paper, every figure whole
  await page.emulateMedia({ media: 'print' });
  await page.setViewportSize({ width: 703, height: 1123 });
  const paper = await page.evaluate(() => {
    const shown = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const figures = Array.from(document.querySelectorAll('.portal :is(.num, .v)')).filter((el) => /₹/.test(el.textContent ?? ''));
    return {
      controls: Array.from(document.querySelectorAll('.portal :is(button, .btn, form, nav, summary)')).filter(shown).length,
      figures: figures.length,
      cut: figures.filter((el) => !shown(el) || el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth + 0.5).map((el) => el.textContent ?? ''),
    };
  });
  expect(paper.controls, 'no button, link-button, form or navigation on the paper').toBe(0);
  expect(paper.figures).toBeGreaterThan(0);
  expect(paper.cut, 'no figure cut').toEqual([]);
  await expect(statValue(page, 'Invoiced')).toBeVisible();
  await expect(statValue(page, 'Invoiced')).toHaveText(inr(total));
  await expect(statValue(page, 'Due')).toHaveText(inr(balance));
});

test('T-CP-019 · A cancelled invoice reads "Cancelled" and adds nothing to Due', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const first = await raiseInvoice(tenant, pa, { taxable: '25000000' });
  const second = await raiseInvoice(tenant, pa, { taxable: '10000000', description: 'RA bill 2, raised in error' });
  await cancelInvoice(tenant, second, 'Raised twice for RA bill 1, duplicate');
  expect(await db.value(`SELECT state FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, second.id])).toBe('cancelled');
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'billing'));
  await expect(invoiceCard(page, second.number).locator('.top .pill')).toHaveText('Cancelled');
  await expect(invoiceCard(page, second.number).locator('.top .pill')).toHaveAttribute('class', 'pill');
  await expect(invoiceCard(page, first.number).locator('.top .pill')).toHaveText('Issued');
  await expect(statValue(page, 'Due')).toHaveText(inr(first.total));
  const api = (await asClient(ca.email).get<PortalBilling>(`${CP}/projects/${pa.id}/billing`)).body;
  expect(api.balance).toBe(first.total);
  expect(api.invoices.find((i) => i.id === second.id)?.balance).toBe('0');
  // Documents lists both, and marks the cancelled one as Billing does (O-03)
  await open(page, projectUrl(pa.id, 'documents'));
  const doc = (n: string) => page.locator('ul.card-list > li.card').filter({ hasText: `Tax invoice ${n}` });
  await expect(doc(second.number).locator('.top .pill')).toHaveText('Cancelled');
  await expect(doc(first.number).locator('.top .pill')).toHaveCount(0);
});

test('T-CP-020 · L1: no invoices', async ({ tenant, asUser, testId }) => {
  const pc = await makeProject(tenant, testId, { original: null });
  const cm = await clientLogin(tenant, [pc], testId, { local: 'procurement' });
  const page = await asUser(cm.email, 'client-portal');
  await open(page, projectUrl(pc.id, 'billing'));
  await expect(page.getByText('No invoices yet', { exact: true })).toBeVisible();
  await expect(page.locator('.stats')).toHaveCount(0);
  expect(await db.value(`SELECT count(*)::int FROM finance.client_invoices WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, pc.id])).toBe(0);
});

test('T-CP-021 · L6 and L7: a new invoice and a receipt reflect; an unreachable API is not "No invoices yet"', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'billing'));
  await expect(page.getByText('No invoices yet', { exact: true })).toBeVisible();
  const invoice = await raiseInvoice(tenant, pa, { taxable: '10000050' });
  expect(await db.value(`SELECT taxable::text FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, invoice.id])).toBe('10000050');
  await receive(tenant, invoice, invoice.total);
  expect(await db.value(`SELECT sum(amount)::text FROM finance.client_receipts WHERE tenant_id = $1 AND invoice_id = $2`, [tenant.id, invoice.id])).toBe(invoice.total);
  await page.reload();
  const c = invoiceCard(page, invoice.number);
  await expect(kv(c, 'CGST · SGST · IGST')).toHaveText('₹9,000.05 · ₹9,000.05 · ₹0.00 Provisional');
  await expect(kv(c, 'Round off')).toHaveText('₹0.40');
  await expect(c.locator('.amt .num')).toHaveText('₹1,18,001.00');
  await expect(statValue(page, 'Paid')).toHaveText('₹1,18,001.00');
  await expect(statValue(page, 'Due')).toHaveText('₹0.00');
  const dead = await asUser(ca.email, 'client-portal', { dead: true });
  await open(dead, projectUrl(pa.id, 'billing'));
  await expect(dead.getByText(UNREACHABLE_TITLE)).toBeVisible();
  await expect(dead.getByText(UNREACHABLE_BODY)).toBeVisible();
  await expect(dead.getByText('No invoices yet')).toHaveCount(0);
});

test('T-CP-022 · The client cannot get an invoice document', { tag: ['@bug'] }, async ({ asUser }) => {
  const link = await nandiniProject();
  const id = link.id;
  await expectNandiniOn(link);
  const number = String(await db.value(`SELECT number FROM finance.client_invoices WHERE tenant_id = $1 AND project_id = $2 AND state = 'issued'`, [link.tenantId, id]));
  const total = String(await db.value(`SELECT total::text FROM finance.client_invoices WHERE tenant_id = $1 AND project_id = $2 AND state = 'issued'`, [link.tenantId, id]));
  const page = await asUser(NANDINI, 'client-portal');
  await open(page, projectUrl(id, 'billing'));
  const c = invoiceCard(page, number);
  await expect(c).toHaveCount(1);
  await bug('O-03', {
    symptom: async () => {
      await expect(c.locator('a')).toHaveCount(0);
      const hrefs = await page.locator('a[href]').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
      expect(hrefs).toEqual(['/', `/projects/${id}`, `/projects/${id}/variations`, `/projects/${id}/documents`, `/projects/${id}/billing`]);
    },
    // Plan deviation: the PDF is Typst's, whose text is glyph ids `pdfText` cannot read (po-document.spec's deviation, the
    // same cause). What it prints is the render's archived inputs, unescaped as the template's `field()` prints them, and the
    // template's own words; the client downloads the PDF, and the inputs are read as staff, since the client is never given them.
    fixed: async () => {
      const download = c.getByRole('link', { name: /download|pdf|invoice/i }).first();
      const file = await captureDownload(page, () => download.click());
      expect(file.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const issued = await db.one(`SELECT id::text AS id, place_of_supply FROM finance.client_invoices WHERE tenant_id = $1 AND project_id = $2 AND number = $3`, [
        link.tenantId,
        id,
        number,
      ]);
      // read as one of the firm's administrators: the client is never given the render's inputs
      const admin = String(await db.value(`SELECT email FROM identity.principals WHERE tenant_id = $1 AND kind = 'staff' AND 'admin' = ANY(roles) ORDER BY email LIMIT 1`, [link.tenantId]));
      const doc = expectStatus(
        await api(admin).get<{ render: { checksum: string | null } | null; snapshot: { url: string } | null }>(`/api/v1/money/client-invoices/${String(issued['id'])}/document`),
        200,
        'the document',
      );
      // the bytes the client was given are the render's, whose inputs these are
      expect(createHash('sha256').update(file.bytes).digest('hex')).toBe(doc.render?.checksum);
      const archived = ((await (await fetch(doc.snapshot?.url ?? '')).json()) as { inputs: Record<string, string> }).inputs;
      const inputs = Object.fromEntries(Object.entries(archived).map(([k, v]) => [k, v.replace(/\\(.)/g, '$1')]));
      expect([inputs['number'], inputs['total'], inputs['place_of_supply']]).toEqual([number, inr(total).replace('₹', ''), issued['place_of_supply']]);
      // the template prints it under its own words
      expect(readFileSync(join(process.cwd(), 'services', 'worker', 'src', 'templates', 'tax-invoice.typ'), 'utf8')).toContain('[Place of supply]');
    },
  });
});

test('T-CP-023 · Client TDS cannot be recorded, so the client is told a balance is due forever', { tag: ['@bug'] }, async ({ tenant, as, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  await ensureInvoicing(tenant);
  const invoice = await raiseInvoice(tenant, pa, { taxable: '38500000', place: '36', description: 'RA bill 3, TDS deducted at source' });
  expect(invoice.total).toBe('45430000');
  const finance = await as('finance');
  const p = await receiptForm(finance, invoice);
  const tdsField = p.getByLabel(/Tax deducted by the client/i);
  const portal = await asUser(ca.email, 'client-portal');
  await bug('J-11', {
    symptom: async () => {
      // Received, Received on and Bank reference only
      await expect(tdsField).toHaveCount(0);
      const names = await p
        .locator('form')
        .filter({ has: finance.getByRole('button', { name: 'Record a receipt', exact: true }) })
        .locator('input:not([type="hidden"]), select, textarea')
        .evaluateAll((els) => els.map((e) => e.getAttribute('name')));
      expect(names).toEqual(['amount', 'receivedOn', 'reference']);
      await fillReceipt(p, '4,46,600', todayIST());
      await receiptButton(p).click();
      await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
      expect(await db.value(`SELECT sum(amount)::text FROM finance.client_receipts WHERE tenant_id = $1 AND invoice_id = $2`, [tenant.id, invoice.id])).toBe('44660000');
      await open(portal, projectUrl(pa.id, 'billing'));
      const c = invoiceCard(portal, invoice.number);
      await expect(kv(c, 'Due')).toHaveText(`₹7,700.00 · expected ${isoDate(30)}`);
      await expect(statValue(portal, 'Due')).toHaveText('₹7,700.00');
      expect((await asClient(ca.email).get<PortalBilling>(`${CP}/projects/${pa.id}/billing`)).body.balance).toBe('770000');
    },
    // Unobserved: the fixed branch is a guess at the TDS field J-11 asks for (its label and the clearing); it does not exist yet.
    fixed: async () => {
      await expect(tdsField).toHaveCount(1);
      await fillReceipt(p, '4,46,600', todayIST());
      await tdsField.fill('7,700');
      await receiptButton(p).click();
      await expect.poll(async () => (await asClient(ca.email).get<PortalBilling>(`${CP}/projects/${pa.id}/billing`)).body.balance).toBe('0');
      await open(portal, projectUrl(pa.id, 'billing'));
      await expect(statValue(portal, 'Due')).toHaveText('₹0.00');
    },
  });
});

test('T-CP-058 · Flow: staff invoices → the client sees it → a receipt clears it', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  const invoice = await raiseInvoice(tenant, pa, { taxable: '25000000', description: 'RA bill 2 — partitions and ceilings' });
  expect(invoice.total).toBe('29500000');
  await open(page, projectUrl(pa.id, 'billing'));
  const c = invoiceCard(page, invoice.number);
  await expect(c.locator('.top .pill')).toHaveText('Issued');
  await expect(c.locator('.top small')).toHaveText(`${todayIST()} · RA bill 2 — partitions and ceilings`);
  await expect(kv(c, 'CGST · SGST · IGST')).toHaveText('₹22,500.00 · ₹22,500.00 · ₹0.00 Provisional');
  await expect(c.locator('.amt .num')).toHaveText('₹2,95,000.00');
  await expect(statValue(page, 'Due')).toHaveText('₹2,95,000.00');
  await expect(statValue(page, 'Paid')).toHaveText('₹0.00');
  await receive(tenant, invoice, invoice.total);
  await page.reload();
  await expect(statValue(page, 'Paid')).toHaveText('₹2,95,000.00');
  await expect(statValue(page, 'Due')).toHaveText('₹0.00');
  await expect(kv(invoiceCard(page, invoice.number), 'Due')).toHaveText(`₹0.00 · expected ${isoDate(30)}`);
  // the invoice and the receipt rows match what the client sees
  const row = await db.one(`SELECT total::text AS total, state FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, invoice.id]);
  expect([row['total'], row['state']]).toEqual(['29500000', 'issued']);
  expect(await db.value(`SELECT sum(amount)::text FROM finance.client_receipts WHERE tenant_id = $1 AND invoice_id = $2`, [tenant.id, invoice.id])).toBe('29500000');
});

