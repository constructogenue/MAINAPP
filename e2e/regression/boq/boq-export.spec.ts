import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { DEAD_ORIGIN, ORIGIN } from '../support/env';
import { UTF8_BOM, captureDownload, csvRecords, parseCsv } from '../support/files';
import { exportNameToken, todayIST } from '../support/ids';
import { db } from '../support/db';
import { expectStatus } from '../support/api';
import { csvMoney } from '../reports/_helpers';
import {
  CLIENT_NAME,
  LA,
  LB,
  LC,
  addLines,
  boqPath,
  bugOnPage,
  cells,
  headerActions,
  lineRow,
  makeProject,
  open,
  userOf,
} from './_helpers';

/** T-BOQ: the BOQ export (`/export/boq`, `export/lists.ts` boq) and the BOQ printout. */

// The document's GST is figured at the firm's works-contract rate (CF-TST-03). The tenant is shared, so its rates are loaded
// before every test here: a test that exported before another loaded them, and fetched after, would read two documents.
test.beforeEach(async ({ apiAs }) => {
  const loaded = await apiAs('admin').post('/api/v1/settings/tax/statutory-values', {});
  expect([200, 201, 409], `load the provisional statutory values: ${loaded.text.slice(0, 200)}`).toContain(loaded.status);
});

const HEADER = 'Section,Item,Description,Unit,Quantity,Rate,Cost rate,Amount';
const LA_ROW = 'Ceilings,1,"False ceiling – gypsum board, 12 mm, GI frame",sqft,"1,250.5",145.50,118.25,"1,81,947.75"';
// the client document's table, under its letterhead (CF-TST-03): no cost rate
const TABLE_HEADER = 'Section,Item,Description,Unit,Quantity,Rate,Amount';
const LA_TABLE_ROW = 'Ceilings,1,"False ceiling – gypsum board, 12 mm, GI frame",sqft,"1,250.5",145.50,"1,81,947.75"';

/** The file's lines from its table's header down: the BOQ as a client document has its letterhead above them. */
function tableLines(text: string): string[] {
  const lines = text.slice(1).split('\r\n');
  const at = lines.indexOf(TABLE_HEADER);
  expect(at, 'the table under the letterhead').toBeGreaterThan(0);
  return lines.slice(at);
}

/** The table's lines as records, its subtotal and total rows (which carry no item number) left out. */
function tableRecords(text: string): Array<Record<string, string>> {
  const { header, records } = csvRecords(tableLines(text).join('\r\n'));
  expect(header).toEqual(TABLE_HEADER.split(','));
  return records.filter((r) => (r['Item'] ?? '') !== '');
}

/** The export as the signed-in page's session fetches it: status, headers and raw bytes. */
async function fetchExport(page: Page, query: string, origin = ORIGIN.web): Promise<{ status: number; headers: Record<string, string>; text: string; bytes: Buffer }> {
  const res = await page.request.get(`${origin}/export/boq${query}`);
  const bytes = await res.body();
  return { status: res.status(), headers: res.headers(), text: bytes.toString('utf8'), bytes };
}

test('T-BOQ-095 · Export gives a CSV of the BOQ', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  const day = todayIST();
  const file = await captureDownload(page, () => headerActions(page).getByRole('link', { name: 'Export' }).click());
  expect(file.suggestedName).toBe(`boq-${exportNameToken(p.code)}-${day}.csv`);
  const res = await fetchExport(page, `?projectId=${p.id}`);
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(res.headers['content-disposition']).toBe(`attachment; filename="boq-${exportNameToken(p.code)}-${day}.csv"`);
  // the clicked download and the fetched file are the same bytes
  expect(file.bytes.equals(res.bytes)).toBe(true);
  const text = file.bytes.toString('utf8');
  expect(text.startsWith(UTF8_BOM)).toBe(true);
  const lines = text.slice(1).split('\r\n');
  expect(lines.at(-1)).toBe('');
  expect(text.slice(1).replace(/\r\n/g, '').includes('\n')).toBe(false);
  // a client document since CF-TST-03: the firm's registered name first, then the table, its lines, a subtotal per section and
  // the total
  const firm = String(await db.value(`SELECT legal_name FROM tenancy.tenants WHERE id = $1`, [tenant.id]));
  expect(parseCsv(lines[0] ?? '')).toEqual([[firm]]);
  const table = tableLines(text);
  expect(table[1]).toBe(LA_TABLE_ROW);
  const records = tableRecords(text);
  expect(records).toHaveLength(3);
  expect(records.map((r) => r['Section'])).toEqual(['Ceilings', 'Electrical', 'Glazing']);
  // each section is one line here, so its subtotal is that line's amount (a two-line section is J2's, T-JRN-044)
  for (const r of records) expect(table).toContain(`${r['Section'] ?? ''},,"Subtotal, ${r['Section'] ?? ''}",,,,"${r['Amount'] ?? ''}"`);
  expect(table).toContain(',,Total before GST,,,,"5,67,627.75"');
});

test('T-BOQ-096 · The export is not a client-facing BOQ, and it leaks the cost rate', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  // the firm's works-contract rate is loaded before each test (the file's beforeEach); its absence is the unit suite's
  const page = await as('admin');
  await open(page, boqPath(p.id));
  const file = await captureDownload(page, () => headerActions(page).getByRole('link', { name: 'Export' }).click());
  const text = file.bytes.toString('utf8');
  const rows = parseCsv(text);
  const { header, records } = csvRecords(text);
  await bugOnPage(page, 'CF-TST-03', {
    symptom: async () => {
      expect(header).toEqual(['Section', 'Item', 'Description', 'Unit', 'Quantity', 'Rate', 'Cost rate', 'Amount']);
      expect(records.map((r) => r['Cost rate'])).toEqual(['118.25', '', '3,480.00']);
      // nothing but the header and the three lines: no letterhead, details, subtotals, GST, total or terms
      expect(rows).toHaveLength(4);
      for (const absent of [tenant.name, CLIENT_NAME, p.code, p.name, 'GSTIN', 'GST', 'Total', '5,67,627.75', 'Terms']) expect(text, absent).not.toContain(absent);
    },
    fixed: async () => {
      // the table's own header, under the letterhead: no cost rate, and no cost figure anywhere
      const table = tableLines(text);
      expect(table[0]).toBe(TABLE_HEADER);
      for (const cost of ['118.25', '3,480.00']) expect(text, cost).not.toContain(cost);
      for (const present of [CLIENT_NAME, p.code, p.name]) expect(text, present).toContain(present);
      expect(table).toContain(',,Total before GST,,,,"5,67,627.75"');
      // the GST is finance's figure at the works-contract rate on that total, on the document's day, and the grand total adds it
      const estimate = expectStatus(
        await apiAs('admin').get<{ status: string; rateBp: number; gst: string; total: string; provisional: boolean }>(`/api/v1/money/gst/estimate?taxable=56762775&on=${todayIST()}`),
        200,
        'the GST estimate',
      );
      expect(estimate.status, 'the firm has its works-contract rate').toBe('present');
      expect(BigInt(estimate.total)).toBe(56762775n + BigInt(estimate.gst));
      expect(table).toContain(`,,GST at ${String(estimate.rateBp / 100)}%${estimate.provisional ? ' (provisional rate)' : ''},,,,"${csvMoney(estimate.gst)}"`);
      expect(table).toContain(`,,Grand total,,,,"${csvMoney(estimate.total)}"`);
      expect(table.some((l) => /^,,In words: Rupees [A-Za-z -]+ Only$/.test(l)), 'the grand total in words').toBe(true);
    },
  });
});

test('T-BOQ-097 · The export filename does not name the project', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const p2 = await makeProject(tenant, testId, { tag: 'p2' });
  await addLines(tenant, p1.id, [LA]);
  await addLines(tenant, p2.id, [LB]);
  const page = await as('admin');
  const names: string[] = [];
  for (const p of [p1, p2]) {
    await open(page, boqPath(p.id));
    names.push((await captureDownload(page, () => headerActions(page).getByRole('link', { name: 'Export' }).click())).suggestedName);
  }
  const day = todayIST();
  await bugOnPage(page, 'O-07', {
    symptom: async () => {
      expect(names).toEqual([`boq-${day}.csv`, `boq-${day}.csv`]);
    },
    fixed: async () => {
      expect(names[0]).toContain(p1.code);
      expect(names[1]).toContain(p2.code);
    },
  });
});

test('T-BOQ-098 · The export guards against spreadsheet formulas', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [{ ...LA, description: '=HYPERLINK("http://x.example","Click")' }]);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  const file = await captureDownload(page, () => headerActions(page).getByRole('link', { name: 'Export' }).click());
  const text = file.bytes.toString('utf8');
  // quoted, with `""` escaping, and the leading `'` that stops a spreadsheet evaluating it
  expect(tableLines(text)[1]).toBe('Ceilings,1,"\'=HYPERLINK(""http://x.example"",""Click"")",sqft,"1,250.5",145.50,"1,81,947.75"');
  expect(tableRecords(text).map((r) => r['Description'])).toEqual(['\'=HYPERLINK("http://x.example","Click")']);
});

test('T-BOQ-099 · Export from a read-only project, and with no project', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  expect((await apiAs('admin').post(`/api/v1/projects/${p.id}/state`, { state: 'handed_over' })).status).toBe(200);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  const ph = await fetchExport(page, `?projectId=${p.id}`);
  expect(ph.status).toBe(200);
  expect(ph.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(tableLines(ph.text)[1]).toBe(LA_TABLE_ROW);
  const none = await fetchExport(page, '');
  expect(none.status).toBe(400);
  expect(none.headers['content-type']).toBe('text/plain; charset=utf-8');
  expect(none.text).toBe('This export needs the project it is for.\n');
});

test('T-BOQ-100 · A zero-role login can export the cost rates', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await as('zero');
  await open(page, '/');
  const res = await fetchExport(page, `?projectId=${p.id}`);
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.text.slice(1).split('\r\n').slice(0, 2)).toEqual([HEADER, LA_ROW]);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('118.25');
    },
  });
});

test('T-BOQ-101 · Export with the API unreachable', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  const res = await fetchExport(page, `?projectId=${p.id}`, DEAD_ORIGIN.web);
  expect(res.status).toBe(503);
  expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
  expect(res.text).toBe('The API is not reachable, so nothing was exported.\n');
});

test.describe('the printout', () => {
  test.use({ viewport: { width: 1400, height: 900 } });

  test('T-BOQ-102 · Printing the BOQ prints the app chrome and clips the amounts', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
    const p = await makeProject(tenant, testId);
    const chiller = 'Chiller piping – MS';
    await addLines(tenant, p.id, [LA, LB, LC, { section: 'HVAC', itemNo: 1, description: chiller, uom: 'lot', quantityWhole: 1, quantityMillionths: 0, rate: '100031025', costRate: '91000000' }]);
    const page = await as('admin');
    await open(page, boqPath(p.id));
    await expect(cells(lineRow(page, chiller)).rate).toHaveText('₹10,00,310.25');
    await page.emulateMedia({ media: 'print' });
    // Plan deviation: the plan extracts the text of `page.pdf()`. Chromium writes that text as
    // CID glyphs behind ToUnicode maps, which `pdfText` (written for Typst's literal strings)
    // cannot read, and no PDF parser is installed. So the printout is read from the layout
    // Chromium prints from: print media, at A4's 794 px. The PDF is still produced, to prove
    // the page prints at all.
    const pdf = await page.pdf({ format: 'A4' });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    await page.setViewportSize({ width: 703, height: 1123 });
    const printed = await page.evaluate((chillerName) => {
      const shown = (el: Element | null): boolean => {
        if (el === null) return false;
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const table = document.querySelector('table[aria-label="BOQ lines"]');
      const wrap = table?.closest('.tbl-wrap') ?? null;
      const edge = wrap?.getBoundingClientRect().right ?? 0;
      // the amount as printed: the characters of the chiller's Amount cell left of the wrapper's clip
      const row = Array.from(document.querySelectorAll('table[aria-label="BOQ lines"] tbody tr.row-link')).find((tr) => tr.querySelector('a.row-id')?.textContent === chillerName);
      // the Amount column by its heading: the table has an Ordered column before the rates (J-04), so a fixed position reads another cell
      const amountAt = Array.from(table?.querySelectorAll('thead th') ?? []).findIndex((th) => th.textContent?.trim() === 'Amount');
      const amount = amountAt < 0 ? null : (row?.querySelectorAll(':scope > td')[amountAt]?.querySelector('.num') ?? null);
      let visible = '';
      const node = amount?.firstChild ?? null;
      if (node !== null && node.nodeType === Node.TEXT_NODE) {
        const s = node.textContent ?? '';
        for (let i = 0; i < s.length; i += 1) {
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          if (range.getBoundingClientRect().right <= edge + 0.5) visible += s.charAt(i);
        }
      }
      const actions = document.querySelector('header.pgh .pgh-a');
      // the amount cell is printed (a hidden cell's characters all sit at 0) and under its own heading
      const cellBox = amount?.getBoundingClientRect();
      const amountHead = Array.from(table?.querySelectorAll('thead th') ?? []).find((th) => th.textContent?.trim() === 'Amount')?.getBoundingClientRect();
      return {
        shownCell: amount !== null && cellBox !== undefined && cellBox.width > 0 && cellBox.height > 0 && getComputedStyle(amount).visibility !== 'hidden',
        underAmount: cellBox !== undefined && amountHead !== undefined && cellBox.left < amountHead.right && amountHead.left < cellBox.right,
        topbar: shown(document.querySelector('header.topbar')),
        sidebar: shown(document.querySelector('nav.side-nav')),
        export: shown(actions?.querySelector('a[href^="/export/boq"]') ?? null),
        addLine: shown(Array.from(actions?.querySelectorAll('a') ?? []).find((a) => a.textContent?.includes('Add a line')) ?? null),
        checkbox: shown(document.querySelector('table[aria-label="BOQ lines"] tbody input[type="checkbox"]')),
        scroll: wrap?.scrollWidth ?? 0,
        client: wrap?.clientWidth ?? 0,
        full: amount?.textContent ?? '',
        visible,
      };
    }, chiller);
    await bugOnPage(page, 'O-04', {
      symptom: async () => {
        expect([printed.topbar, printed.sidebar, printed.export, printed.addLine, printed.checkbox]).toEqual([true, true, true, true, true]);
        expect(printed.full).toBe('₹10,00,310.25');
        // The log read "₹10,00,31" off the paper (wrapper 656 of 801 px); laid out at 794 px with
        // this fixture's four trades the wrapper clips at 656 of 819 px, after "₹10,0".
        expect(printed.visible).toBe('₹10,0');
        expect([printed.client, printed.scroll]).toEqual([656, 819]);
      },
      fixed: async () => {
        expect([printed.topbar, printed.sidebar, printed.export, printed.addLine, printed.checkbox]).toEqual([false, false, false, false, false]);
        expect(printed.visible).toBe('₹10,00,310.25');
        expect(printed.scroll).toBeLessThanOrEqual(printed.client);
        expect([printed.shownCell, printed.underAmount]).toEqual([true, true]);
      },
    });
  });
});
