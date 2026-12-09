import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { formHydrated } from '../support/hydration';
import { isoDate } from '../support/ids';
import { LA, LB, LC, addLines, boqPath, cells, lineRow } from '../boq/_helpers';
import {
  controlsOf,
  formHaving,
  imprestsOf,
  ledgerCell,
  ledgerRow,
  manpowerOf,
  newReportForm,
  reportsOf,
  siteOf,
  submit,
  successOf,
  PURPOSE,
  REPORTS,
} from '../site/_helpers';
import { makeProject } from '../orders/_helpers';
import {
  PHONE,
  TABLET,
  asApi,
  brokenWords,
  expectNoSidewaysScroll,
  expectReachable,
  openAt,
  userOf,
  type Size,
  type Tenant,
} from './_helpers-a';
import { expectStatus } from '../support/api';

/**
 * T-NFR-015 to -022: the BOQ's item names, the daily report form's manpower row (Project › Site and Site › Daily
 * reports), and Measurements & imprest, at a phone and at a tablet.
 *
 * The BOQ and the manpower row are measured from the layout: a name's cell width, the words the browser broke inside, and
 * whether an input sits inside the window or off to the side of a scroller.
 */

// ----------------------------------------------------------------- BOQ --

/** What N-08 measured: a name cell is at least this wide, in px, and no word is broken inside (plan T-NFR-015/016). */
const NAME_MIN = 120;

async function boq(page: Page, size: Size, tenant: Tenant, testId: string): Promise<{ widths: number[]; broken: string[] }> {
  const p = await makeProject(tenant, testId);
  const lines = [LA, LB, LC];
  await addLines(tenant, p.id, lines, asApi(userOf(tenant, 'admin')));
  await openAt(page, size, boqPath(p.id));
  const widths: number[] = [];
  const broken: string[] = [];
  for (const l of lines) {
    const row = lineRow(page, l.description);
    await expect(row).toHaveCount(1);
    const item = cells(row).item;
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    if (box === null) throw new Error(`the name cell of "${l.description}" has no box`);
    widths.push(Math.round(box.width));
    broken.push(...(await brokenWords(item)));
  }
  await expectNotThrottled(page);
  return { widths, broken };
}

test('T-NFR-015 · web BOQ at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('admin');
  const { widths, broken } = await boq(page, PHONE, tenant, testId);
  await expectNoSidewaysScroll(page);
  await bug('N-08', {
    symptom: async () => {
      // "squeezed to about 60 px and broken mid-word"
      for (const w of widths) expect(w, 'a name cell is narrower than 120 px').toBeLessThan(NAME_MIN);
      // "Framele / ss glass / partition": the browser breaks inside these two words of the three lines
      expect(broken, 'words broken inside').toEqual(['toughened', 'frameless']);
    },
    fixed: async () => {
      for (const w of widths) expect(w, 'a name cell is at least 120 px wide').toBeGreaterThanOrEqual(NAME_MIN);
      expect(broken, 'no word is broken inside').toEqual([]);
    },
  });
});

test('T-NFR-016 · web BOQ at 768×1024', async ({ as, tenant, testId }) => {
  const page = await as('admin');
  const { widths, broken } = await boq(page, TABLET, tenant, testId);
  for (const w of widths) expect(w, 'a name cell is at least 120 px wide').toBeGreaterThanOrEqual(NAME_MIN);
  expect(broken, 'no word is broken inside').toEqual([]);
  await expectNoSidewaysScroll(page);
});

// ------------------------------------------------------ the manpower row --

/** The input is inside a scroller whose content is wider than it is: its left part hides what lies off to the side. */
async function hiddenScroller(el: Locator): Promise<boolean> {
  return el.evaluate((node) => {
    for (let a = node.parentElement; a !== null && a !== document.body; a = a.parentElement) {
      const o = getComputedStyle(a).overflowX;
      if ((o === 'auto' || o === 'scroll') && a.scrollWidth > a.clientWidth + 1) return true;
    }
    return false;
  });
}

const BUTTON = 'Record report';

/** File a report with one manpower row through the form, then read it back; returns the three inputs' placement. */
async function manpowerRow(page: Page, form: Locator, tenant: Tenant, projectId: string, option?: string): Promise<{ inside: boolean[]; scroller: boolean[] }> {
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  const inputs = [form.getByLabel('Row 1 floor', { exact: true }), form.getByLabel('Row 1 trade', { exact: true }), form.getByLabel('Row 1 count', { exact: true })];
  const width = await page.evaluate(() => document.documentElement.clientWidth);
  const inside: boolean[] = [];
  const scroller: boolean[] = [];
  for (const input of inputs) {
    const box = await input.boundingBox();
    inside.push(box !== null && box.x >= 0 && box.x + box.width <= width + 1);
    scroller.push(await hiddenScroller(input));
  }
  if (option !== undefined) await form.locator('#projectId').selectOption({ label: option });
  // the report can be filed whatever the placement: Playwright scrolls an input into view before it types
  await inputs[0]?.fill('Ground');
  await inputs[1]?.fill('Carpenter');
  await inputs[2]?.fill('9');
  await form.locator('#reportDate').fill(isoDate(-1));
  await form.locator('#notes').fill('Grid ceiling 60% done on GF');
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText(`Recorded for ${isoDate(-1)}.`);
  const stored = await reportsOf(tenant, projectId);
  expect(stored.map((r) => [r.day, r.notes])).toEqual([[isoDate(-1), 'Grid ceiling 60% done on GF']]);
  expect(await manpowerOf(tenant, stored[0]?.id ?? '')).toEqual([['Ground', 'Carpenter', 9]]);
  return { inside, scroller };
}

async function expectManpowerReadable(placed: { inside: boolean[]; scroller: boolean[] }): Promise<void> {
  expect(placed.inside, 'Floor, Trade and Head count inside the window').toEqual([true, true, true]);
  expect(placed.scroller, 'no hidden scroller around them').toEqual([false, false, false]);
}

async function manpowerSymptom(placed: { inside: boolean[]; scroller: boolean[] }): Promise<void> {
  // "only a FLOOR column shows; Trade and Head count sit off to the right in a horizontal scroller"
  expect(placed.inside).toEqual([true, false, false]);
  expect(placed.scroller).toEqual([true, true, true]);
}

test('T-NFR-017 · web project Site at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openAt(page, PHONE, siteOf(p.id));
  const placed = await manpowerRow(page, formHaving(page, '#reportDate'), tenant, p.id);
  await expectNotThrottled(page);
  await bug('N-09', { symptom: () => manpowerSymptom(placed), fixed: () => expectManpowerReadable(placed) });
  await page.reload();
  await expectNoSidewaysScroll(page);
});

test('T-NFR-018 · web project Site at 768×1024', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openAt(page, TABLET, siteOf(p.id));
  const placed = await manpowerRow(page, formHaving(page, '#reportDate'), tenant, p.id);
  await expectNotThrottled(page);
  await expectManpowerReadable(placed);
  await page.reload();
  await expectNoSidewaysScroll(page);
});

async function dailyReports(page: Page, size: Size, tenant: Tenant, p: { id: string; code: string; name: string }): Promise<{ inside: boolean[]; scroller: boolean[] }> {
  await openAt(page, size, `${REPORTS}?new=1&project=${p.id}#record`);
  const form = newReportForm(page);
  await expect(form).toBeVisible();
  const placed = await manpowerRow(page, form, tenant, p.id, `${p.code} — ${p.name}`);
  await expectNotThrottled(page);
  await expectNoSidewaysScroll(page);
  return placed;
}

test('T-NFR-019 · web Daily reports form at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const placed = await dailyReports(await as('admin'), PHONE, tenant, p);
  await bug('N-09', { symptom: () => manpowerSymptom(placed), fixed: () => expectManpowerReadable(placed) });
});

test('T-NFR-020 · web Daily reports form at 768×1024', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const placed = await dailyReports(page, TABLET, tenant, p);
  await expectManpowerReadable(placed);
  await expectNoSidewaysScroll(page);
});

// ------------------------------------------------- Measurements & imprest --

const SITE_PURPOSE = 'Scaffold hire for the stair core';

// finance, who requests cash here and holds the imprest chain's step (J-12). Its own request would draw a Sanction it could only be
// refused, so the sanction measured is on a request the site engineer made
async function imprestPage(page: Page, size: Size, tenant: Tenant, projectId: string): Promise<void> {
  await openAt(page, size, controlsOf(projectId));
  const request = formHaving(page, '#amountRequested');
  await formHydrated(request.getByRole('button', { name: 'Request', exact: true }));
  await expectNoSidewaysScroll(page);
  const amount = request.locator('#amountRequested');
  const purpose = request.locator('#purpose');
  const send = request.getByRole('button', { name: 'Request', exact: true });
  for (const [what, el] of [['Amount', amount], ['Purpose', purpose]] as const) await expectReachable(page, el, `the ${what} field`);
  await amount.fill('12000');
  await purpose.fill(PURPOSE);
  await expectReachable(page, send, 'Request');
  await submit(page, request, 'Request');
  await expect(successOf(request)).toHaveText('Requested.');
  expect((await imprestsOf(tenant, projectId)).map((i) => [i.purpose, i.requested, i.status])).toEqual([[PURPOSE, '1200000', 'requested']]);
  expectStatus(
    await asApi(userOf(tenant, 'site')).post('/api/v1/siteops/imprest', { projectId, purpose: SITE_PURPOSE, amountRequested: '800000' }),
    201,
    "the site engineer's request",
  );
  await page.reload();
  const row = ledgerRow(page, PURPOSE);
  await expect(row).toHaveCount(1);
  await expect(ledgerCell(row, 'Requested')).toHaveText('₹12,000.00');
  // the sanction action sits in the row, inside the window
  await expectReachable(page, ledgerRow(page, SITE_PURPOSE).getByRole('button', { name: 'Sanction', exact: true }), 'Sanction');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-021 · web Measurements & imprest at 375×812', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  await imprestPage(await as('finance'), PHONE, tenant, p.id);
});

test('T-NFR-022 · web Measurements & imprest at 768×1024', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  await imprestPage(await as('finance'), TABLET, tenant, p.id);
});
