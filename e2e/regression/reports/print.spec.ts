import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { gstin } from '../support/ids';
import { approvedOrder, L1, makeVendor as makeOrdersVendor, poRow } from '../orders/_helpers';
import { captureDownload } from '../support/files';
import {
  PROVISION,
  SAMARACHANA,
  WIDE,
  allPages,
  asApi,
  expectNotThrottled,
  inr,
  open,
  raise,
  userOf,
  world,
} from './_helpers';

/**
 * T-RPT-078 to -081: the tax invoice as a document, and the browser's print of the BOQ, an order and an invoice
 * pane (OUT-027, OUT-029, O-03, O-04).
 *
 * Plan deviation (printing): the plan extracts the text of `page.pdf()`. Chromium writes that text as glyph ids behind
 * font maps that no parser here reads (the same cause as T-BOQ-102 and T-PO-104), so the printout is read from the
 * layout Chromium prints from: print media, at the sheet's content width (A4 less the stylesheet's 12 mm margins, 703 px). The PDF is still produced, to prove the page prints.
 * A control, a figure or a word is "in the print" when it is displayed, with a box, under print media.
 *
 * Plan deviation (-078): the fixed branch cannot read the PDF's words for the same reason; it asserts that the control
 * downloads a PDF, and the words the plan lists that the document's source or inputs would hold are not observable
 * until such a control exists (no branch of this test has seen one).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

/** Under print media at A4 width, is each selector displayed with a box? And the text the page would print. */
async function printLayout(page: Page, selectors: Record<string, string>): Promise<{ shown: Record<string, boolean>; text: string; scroll: number; client: number; pdf: Buffer }> {
  await page.emulateMedia({ media: 'print' });
  const pdf = await page.pdf({ format: 'A4' });
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  // the sheet's content width: A4 less the stylesheet's 12 mm margins
  await page.setViewportSize({ width: 703, height: 1123 });
  const out = await page.evaluate((sel) => {
    const shownEl = (el: Element | null): boolean => {
      if (el === null) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const shown: Record<string, boolean> = {};
    for (const [name, css] of Object.entries(sel)) shown[name] = Array.from(document.querySelectorAll(css)).some(shownEl);
    const wrap = document.querySelector('main .tbl-wrap');
    return { shown, text: document.body.innerText, scroll: wrap?.scrollWidth ?? 0, client: wrap?.clientWidth ?? 0 };
  }, selectors);
  return { ...out, pdf };
}

const CHROME = { topbar: 'header.topbar', sidebar: 'nav.side-nav' };

/** Every ₹ figure under `root` as printed: shown, not clipped by its own box, and inside the sheet. The ones that are not. */
async function cutFigures(page: Page, root: string): Promise<{ count: number; cut: string[] }> {
  return page.evaluate((r) => {
    const figures = Array.from(document.querySelectorAll(`${r} :is(.num, .v)`)).filter((el) => /₹/.test(el.textContent ?? ''));
    const cut = figures.filter((el) => {
      const box = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const shown = s.display !== 'none' && s.visibility !== 'hidden' && box.width > 0 && box.height > 0;
      return !shown || el.scrollWidth > el.clientWidth + 1 || box.right > window.innerWidth + 0.5;
    });
    return { count: figures.length, cut: cut.map((el) => el.textContent ?? '') };
  }, root);
}


test('T-RPT-078 · An issued tax invoice can be produced as a document', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const recipient = { gstin: gstin(`client:${w.tenant.slug}`, '27'), address: 'Plot 4, Baner Road, Pune 411045' };
  // N-17-DOC: the firm's signatory is saved before the invoice is raised, so the invoice keeps it as issued. A company save replaces
  // the whole record (`saveCompanyProfile`: an absent field is blanked), so the profile is read and sent back whole with only the
  // signatory added
  const signatory = 'Rekha Iyer, Director';
  const admin = asApi(userOf(w.tenant, 'admin'));
  const profile = expectStatus(await admin.get<Record<string, string | number | null>>('/api/v1/settings/company'), 200, 'read the company profile');
  const kept = Object.fromEntries(
    ['gstin', 'pan', 'cin', 'tan', 'address', 'phone', 'email', 'website', 'bankName', 'bankBranch', 'bankIfsc', 'documentFooter'].map((k) => [k, profile[k] ?? '']),
  );
  expectStatus(await admin.put('/api/v1/settings/company', { ...kept, signatory, expectedVersion: Number(profile['version']) }), [200, 204], 'record the authorised signatory');
  const invoice = await raise(w, { taxable: '1000050', state: '27', description: testId, clientGstin: recipient.gstin, clientAddress: recipient.address });
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/client-billing?invoice=${invoice.id}`);
  await expectNotThrottled(page);
  const pane = page.locator('main aside.pane');
  await expect(pane).toContainText(invoice.number);
  const control = pane.getByRole('button', { name: /print|pdf|download/i }).or(pane.getByRole('link', { name: /print|pdf|download/i }));
  await bug('O-03', {
    symptom: async () => {
      // no control, and nothing else on the page names a document either
      await expect(control).toHaveCount(0);
      await expect(page.locator('main').getByRole('link', { name: /tax invoice|download|pdf/i })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(control.first()).toBeVisible();
      const file = await captureDownload(page, async () => {
        await control.first().click();
      });
      expect(file.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // Rendered once, from the invoice as it was issued. Plan deviation: the PDF is Typst's, whose text is glyph ids
      // (po-document.spec's deviation, the same cause), so what it prints is read from the render's archived inputs,
      // unescaped as the template's `field()` prints them. And the row's HSN/SAC and "27 Maharashtra" are not printed: the
      // SAC code and the state's name are held for the CA (CA-26, fix-plan "O-03 (remainder)"); the place of supply is
      // printed as its code. Every other particular the row names is here, the figures W6's (T-MNY-121).
      expect(Number(await db.value(`SELECT count(*)::int FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2 AND state = 'rendered'`, [w.tenant.id, invoice.id]))).toBe(1);
      const doc = expectStatus(await asApi(userOf(w.tenant, 'director')).get<{ snapshot: { url: string } | null }>(`/api/v1/money/client-invoices/${invoice.id}/document`), 200, 'the document');
      const archived = ((await (await fetch(doc.snapshot?.url ?? '')).json()) as { inputs: Record<string, string> }).inputs;
      const inputs = Object.fromEntries(Object.entries(archived).map(([k, v]) => [k, v.replace(/\\(.)/g, '$1')]));
      const issued = await db.one(
        `SELECT to_char(i.invoice_date, 'YYYY-MM-DD') AS date, i.project_code, i.client_name, i.client_gstin, i.client_address,
                i.supplier_name, i.supplier_address, i.supplier_gstin, t.legal_name, p.gstin AS firm_gstin, p.address AS firm_address
           FROM finance.client_invoices i JOIN tenancy.tenants t ON t.id = i.tenant_id
           JOIN tenancy.company_profile p ON p.tenant_id = i.tenant_id
          WHERE i.tenant_id = $1 AND i.id = $2`,
        [w.tenant.id, invoice.id],
      );
      // the supplier is the firm as registered when it was issued, kept with the invoice (0142)
      expect([issued['supplier_name'], issued['supplier_address'], issued['supplier_gstin']]).toEqual([issued['legal_name'], issued['firm_address'], issued['firm_gstin']]);
      expect(String(issued['firm_address']), 'the world registers its firm with an office').not.toBe('');
      expect([issued['client_gstin'], issued['client_address']]).toEqual([recipient.gstin, recipient.address]);
      expect(inputs).toEqual({
        number: invoice.number,
        date: issued['date'],
        project: issued['project_code'],
        supplier: issued['legal_name'],
        supplier_address: issued['firm_address'],
        supplier_gstin: issued['firm_gstin'],
        recipient: issued['client_name'],
        recipient_address: recipient.address,
        recipient_gstin: recipient.gstin,
        place_of_supply: '27',
        supply: 'within the state',
        description: testId,
        taxable: '10,000.50',
        cgst_rate: '9%',
        sgst_rate: '9%',
        igst_rate: '0%',
        cgst: '900.05',
        sgst: '900.05',
        igst: '0.00',
        round_off: '0.40',
        total: '11,801.00',
        total_words: 'Rupees Eleven Thousand Eight Hundred One Only',
        provisional: 'These figures were computed at a rate a chartered accountant has not yet verified.',
        // N-17-DOC: the firm's signatory as it stood when the invoice was issued
        supplier_signatory: signatory,
        cancelled: '',
      });
      // the signature block is the template's own words
      const template = readFileSync(join(process.cwd(), 'services', 'worker', 'src', 'templates', 'tax-invoice.typ'), 'utf8');
      expect(template).toContain('Authorised signatory');
      // and the template reads the input, or the PDF would not change with it (as po-document.spec's `expectKeysRead` holds for the order)
      expect(template).toContain('"supplier_signatory"');
      // a PDF that cannot be made is said on the page, not an error page: here, an invoice that is not there
      await open(page, `/money/client-billing/${randomUUID()}/document`);
      await expect(page).toHaveURL(/\/money\/client-billing\?invoice=[0-9a-f-]{36}&pdf=refused$/);
      await expect(page.getByText('The PDF could not be made for this invoice.', { exact: true })).toBeVisible();
      // the list itself, not an error page
      await expect(page.getByText('Total receivables', { exact: true }).first()).toBeVisible();
      // pressed on a project's tab, the way back is that tab
      const tab = await db.value(`SELECT project_id::text FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, invoice.id]);
      await open(page, `/projects/${String(tab)}/client-billing?invoice=${invoice.id}`);
      const asked = page.waitForRequest((r) => r.url().includes(`/money/client-billing/${invoice.id}/document`));
      const fromTab = await captureDownload(page, () => page.locator('main aside.pane').getByRole('button', { name: 'Download the PDF' }).click());
      expect(new URL((await asked).url()).searchParams.get('project'), 'the press names the tab it was made on').toBe(String(tab));
      expect(fromTab.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      await open(page, `/money/client-billing/${randomUUID()}/document?project=${String(tab)}`);
      await expect(page).toHaveURL(new RegExp(`/projects/${String(tab)}/client-billing\\?invoice=[0-9a-f-]{36}&pdf=refused$`));
      await expect(page.getByText('The PDF could not be made for this invoice.', { exact: true })).toBeVisible();
      // and anything but a project's id is not a way anywhere else
      await open(page, `/money/client-billing/${randomUUID()}/document?project=${encodeURIComponent('//elsewhere.test')}`);
      await expect(page).toHaveURL(/\/money\/client-billing\?invoice=[0-9a-f-]{36}&pdf=refused$/);
    },
  });
});

test('T-RPT-079 · Printing the BOQ prints the document, not the app, and no amount is cut', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = SAMARACHANA?.admin.email ?? '';
  const suk = (await allPages<{ id: string; code: string }>(asApi(admin), '/api/v1/projects')).find((p) => p.code === 'SUK-01');
  const page = await asUser(admin);
  await page.setViewportSize({ width: 1400, height: 900 });
  await open(page, `/projects/${suk?.id ?? ''}/boq`);
  await expectNotThrottled(page);
  const blockwork = page.locator('table[aria-label="BOQ lines"] tbody tr.row-link').filter({ has: page.locator('a.row-id', { hasText: 'Blockwork 100mm' }) });
  await expect(blockwork.locator('td .num').last()).toHaveText('₹10,00,310.25');
  // the firm's own figures, read on screen before printing: the cost and margin tiles and Blockwork's cost rate
  const tile = (label: string) => page.locator('main .stat').filter({ has: page.locator('.l', { hasText: label }) }).locator('.v');
  const internal = [(await tile('Cost').textContent()) ?? '', (await tile('Margin').textContent()) ?? '', (await blockwork.locator('td').nth(6).textContent()) ?? ''].map((t) => t.trim());
  expect(internal.every((t) => t !== ''), `the internal figures are on screen: ${internal.join(' | ')}`).toBe(true);
  const printed = await printLayout(page, {
    ...CHROME,
    export: 'header.pgh .pgh-a a[href^="/export/boq"]',
    addLine: 'header.pgh .pgh-a a.btn.primary, header.pgh .pgh-a button',
    checkbox: 'table[aria-label="BOQ lines"] tbody input[type="checkbox"]',
  });
  // the Amount as printed: the characters of Blockwork's Amount cell left of the wrapper's clip
  const amount = await page.evaluate(() => {
    const table = document.querySelector('table[aria-label="BOQ lines"]');
    const edge = table?.closest('.tbl-wrap')?.getBoundingClientRect().right ?? 0;
    const row = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] tbody tr.row-link')).find((tr) => tr.querySelector('a.row-id')?.textContent === 'Blockwork 100mm');
    // the Amount column by its heading: the table has an Ordered column before the rates (J-04), so a fixed position reads another cell
    const amountAt = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] thead th')).findIndex((th) => th.textContent?.trim() === 'Amount');
    const cell = amountAt < 0 ? null : (row?.querySelectorAll(':scope > td')[amountAt]?.querySelector('.num') ?? null);
    let visible = '';
    const node = cell?.firstChild ?? null;
    if (node !== null && node.nodeType === Node.TEXT_NODE) {
      const s = node.textContent ?? '';
      for (let i = 0; i < s.length; i += 1) {
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        if (range.getBoundingClientRect().right <= edge + 0.5) visible += s.charAt(i);
      }
    }
    // the Cost rate column, found by its header's text, and whether it is printed
    const head = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] thead th')).find((th) => th.textContent?.trim().toLowerCase() === 'cost rate') ?? null;
    const box = head?.getBoundingClientRect();
    const costRate = head !== null && getComputedStyle(head).display !== 'none' && getComputedStyle(head).visibility !== 'hidden' && (box?.width ?? 0) > 0;
    // the amount cell is printed (a hidden cell's characters all sit at 0, inside any edge), and under its own heading
    const cellBox = cell?.getBoundingClientRect();
    const amountHead = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] thead th')).find((th) => th.textContent?.trim() === 'Amount')?.getBoundingClientRect();
    const shownCell = cell !== null && cellBox !== undefined && cellBox.width > 0 && cellBox.height > 0 && getComputedStyle(cell).visibility !== 'hidden';
    const underAmount = cellBox !== undefined && amountHead !== undefined && cellBox.left < amountHead.right && amountHead.left < cellBox.right;
    // the collapsed columns take no width: the selection box, the row's actions and the cost rate
    const heads = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] thead th'));
    const collapsed = [heads.find((th) => th.classList.contains('check')), head, heads.find((th) => th.classList.contains('row-act'))].map((th) => th?.getBoundingClientRect().width ?? -1);
    return { full: cell?.textContent ?? '', visible, costRate, shownCell, underAmount, collapsed };
  });
  expect(amount.full).toBe('₹10,00,310.25');
  await bug('O-04', {
    symptom: async () => {
      // the app's chrome, its buttons and its checkboxes are printed, the cost rate with them, and the Amount is cut
      expect([printed.shown['topbar'], printed.shown['sidebar'], printed.shown['export'], printed.shown['addLine'], printed.shown['checkbox'], amount.costRate]).toEqual([true, true, true, true, true, true]);
      expect(amount.visible.length).toBeLessThan(amount.full.length);
      expect(amount.full.startsWith(amount.visible)).toBe(true);
      expect(printed.scroll).toBeGreaterThan(printed.client);
    },
    fixed: async () => {
      expect([printed.shown['topbar'], printed.shown['sidebar'], printed.shown['export'], printed.shown['addLine'], printed.shown['checkbox']]).toEqual([false, false, false, false, false]);
      expect(amount.visible).toBe('₹10,00,310.25');
      expect(printed.scroll).toBeLessThanOrEqual(printed.client);
      // printed, under its heading, and the firm's cost rate off the paper (the plan row's "no cost rate")
      expect([amount.shownCell, amount.underAmount, amount.costRate]).toEqual([true, true, false]);
      expect(amount.collapsed, 'the selection, cost-rate and action columns take no width').toEqual([0, 0, 0]);
      // nor the cost or margin tiles, nor a cost rate in a line
      for (const figure of internal) expect(printed.text, figure).not.toContain(figure);
    },
  });
});

test('T-RPT-080 · Printing an order prints the order, not the app', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeOrdersVendor(w.tenant, testId, 'Kaveri Buildcon Pvt Ltd', { state: '27' });
  const po = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L1] });
  // proc: the order page's own buttons (Rename needs `create_po`, which proc holds) are part of
  // what printing must leave out
  const page = await asUser(userOf(w.tenant, 'proc'));
  await page.setViewportSize({ width: 1400, height: 900 });
  await open(page, `/purchase-orders/${po.id}`);
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText(po.number);
  const printed = await printLayout(page, { ...CHROME, buttons: 'main button, main a.btn' });
  await bug('O-04', {
    symptom: async () => {
      expect([printed.shown['topbar'], printed.shown['sidebar'], printed.shown['buttons']]).toEqual([true, true, true]);
    },
    fixed: async () => {
      expect([printed.shown['topbar'], printed.shown['sidebar'], printed.shown['buttons']]).toEqual([false, false, false]);
      expect(printed.text).toContain(po.number);
      // and its money, whole: in the print, and no figure of it cut
      expect(printed.text).toContain(inr((await poRow(w.tenant, po.id)).gross));
      const figures = await cutFigures(page, 'main');
      expect(figures.count).toBeGreaterThan(0);
      expect(figures.cut).toEqual([]);
    },
  });
});

test('T-RPT-081 · Printing an invoice pane prints no receipt form and no dashboard', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const invoice = await raise(w, { taxable: '1000050', state: '27', description: testId });
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize({ width: 1400, height: 900 });
  await open(page, `/money/client-billing?invoice=${invoice.id}`);
  await expectNotThrottled(page);
  const pane = page.locator('main aside.pane');
  await expect(pane).toContainText(invoice.number);
  await expect(pane.getByRole('button', { name: 'Record a receipt', exact: true })).toBeVisible();
  const printed = await printLayout(page, {
    ...CHROME,
    receiptForm: 'main aside.pane form button[type="submit"]',
    dashboard: 'main .stat, main .owe-row',
  });
  await bug('O-04', {
    symptom: async () => {
      // a live receipt form and the receivables dashboard are on the paper
      expect(printed.shown['receiptForm']).toBe(true);
      expect(printed.shown['dashboard']).toBe(true);
    },
    fixed: async () => {
      // the invoice is what is printed, its total whole
      expect(printed.text).toContain(invoice.number);
      expect(printed.text).toContain(inr(invoice.total));
      // the pane's figures printed whole, none cut
      const figures = await cutFigures(page, 'main aside.pane');
      expect(figures.count).toBeGreaterThan(0);
      expect(figures.cut).toEqual([]);
      expect(printed.text).not.toContain('Record a receipt');
      expect(printed.shown['receiptForm']).toBe(false);
      expect(printed.shown['dashboard']).toBe(false);
    },
  });
  // Not asserted: the supplier's GSTIN in the print. O-03's fix is a Rule 46 tax-invoice document and a download, not the
  // pane's print, so what the pane prints is O-04's alone.
});
