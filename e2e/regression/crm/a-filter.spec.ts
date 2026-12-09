import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { captureDownload, csvRecords } from '../support/files';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  STAGE_LABEL,
  chipTags,
  chips,
  rows,
  lostLead,
  notThrottled,
  open,
  openLead,
  ownTenant,
  pagerCount,
  serverToday,
  stageCells,
  userOf,
  wonLead,
  type Stage,
} from './_helpers-a';

/**
 * T-CRM-015, 017, 029–033: the Stage filter, its chips, the kebab's Refresh and
 * the two Export links on Leads (`crm/page.tsx`; `export/[list]/route.ts`,
 * `export/lists.ts` `leads`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker:
 * "exactly one per stage" and the export's row count are tenant-wide. It holds
 * exactly seven leads, one per stage, and nothing here adds one. T-CRM-016 adds a
 * second Qualified lead, so it runs in `a-filter-combined.spec.ts`. The tenant is
 * new on every run and every worker, so the names need no run suffix.
 */

test.describe.configure({ mode: 'default' });

/** One lead per stage, value high to low in this order (the list's default sort). */
const LEADS_BY_STAGE: ReadonlyArray<readonly [Stage, string, string]> = [
  ['lead', 'Navagraha Hotels Private Limited', '700000000'],
  ['qualified', 'Tarangini Biotech Private Limited', '450000000'],
  ['proposal_shared', 'Jalatarang Foods Private Limited', '400000000'],
  ['negotiation', 'Sahyadri Agro Industries Limited', '350000000'],
  ['won', 'Krayashala Stores Private Limited', '300000000'],
  ['unqualified', 'Vranaropani Hospitals Private Limited', '200000000'],
  ['rejected', 'Nilgiri Crest Bank Limited', '100000000'],
];

const ALL = LEADS_BY_STAGE.map(([, name]) => name);

function nameOf(stage: Stage): string {
  const found = LEADS_BY_STAGE.find(([s]) => s === stage);
  if (found === undefined) throw new Error(`no lead for ${stage}`);
  return found[1];
}

const tenantOf = ownTenant('filter', ['admin', 'sales'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  for (const [stage, clientName, estimatedValue] of LEADS_BY_STAGE) {
    const open = stage === 'won' || stage === 'unqualified' || stage === 'rejected' ? 'negotiation' : stage;
    const lead = await openLead(sales, { clientName, stage: open, estimatedValue, probabilityPct: 40, projectType: 'Office fit-out', city: 'Bengaluru' });
    if (stage === 'won') await wonLead(sales, lead);
    if (stage === 'unqualified') await lostLead(sales, lead, 'Budget is for a refurbishment, not a fit-out.', 'unqualified');
    if (stage === 'rejected') await lostLead(sales, lead, 'Lost on price to Zenith Interiors.');
  }
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function salesPage(asUser: (c: string) => Promise<Page>): Promise<{ tenant: Tenant; page: Page }> {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(clients(page)).toHaveText(ALL);
  return { tenant, page };
}

/** The administrator's leads page: exporting needs `export_data` (RPT-C-27), which sales does not hold. */
async function exporterPage(asUser: (c: string) => Promise<Page>): Promise<{ tenant: Tenant; page: Page }> {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/crm');
  await expect(clients(page)).toHaveText(ALL);
  return { tenant, page };
}

/** The client links of the list, in order: a retrying locator. */
function clients(page: Page) {
  return rows(page).locator('td[data-p="1"] a[href^="/crm/"]');
}

function stageFold(page: Page) {
  return page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Stage:/ }) });
}

/** Filters › Stage › choose › Apply. `value` '' is "All". */
async function filterStage(page: Page, value: string): Promise<void> {
  const fold = stageFold(page);
  await fold.locator('summary').click();
  await fold.locator('select[name="stage"]').selectOption(value);
  await fold.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL((u) => (u.searchParams.get('stage') ?? '') === value);
}

function kebab(page: Page) {
  return page.locator('main header.pgh details.kebab-wrap');
}

async function kebabItem(page: Page, name: string) {
  await kebab(page).locator('summary').click();
  return kebab(page).getByRole('menuitem', { name });
}

/** Type into the toolbar's search and press Enter: the same GET form carries the stage already applied. */
async function searchWithin(page: Page, typed: string): Promise<void> {
  const box = page.locator('main form.lv-q input[type="search"][name="q"]');
  await box.fill(typed);
  await box.press('Enter');
  await expect(page).toHaveURL((u) => u.searchParams.get('q') === typed && u.searchParams.get('stage') === 'qualified');
  await expect(chipTags(page)).toHaveText(['StageQualified', `Search${typed}`]);
}

const HEADER = ['Client', 'Stage', 'Estimated value', 'Probability %', 'Next step on', 'Next step', 'Closed on'];

test('T-CRM-015 · L3 Stage filter, each of the seven values', { tag: ['@bug'] }, async ({ asUser }) => {
  // Seven filter rounds, each an Apply and a reload: 15 page loads, which under a
  // loaded stack ran past the 60 s default (seen once at 60 s). The cause is the
  // row's length, not a wait for anything.
  test.setTimeout(120_000);
  const { tenant, page } = await salesPage(asUser);
  for (const [stage, clientName] of LEADS_BY_STAGE) {
    // each Apply is made from the page the last one left (the filter's own form)
    await filterStage(page, stage);
    const label = STAGE_LABEL[stage];
    const check = async (): Promise<void> => {
      await expect(clients(page)).toHaveText([clientName]);
      await expect(stageCells(page)).toHaveText([label]);
      await expect(chipTags(page)).toHaveText([`Stage${label}`]);
      await expect(stageFold(page).locator('select[name="stage"]')).toHaveValue(stage);
      await expect(stageFold(page).locator('summary')).toHaveText(`Stage: ${label}`);
      await bug('CF-RG-31', {
        symptom: async () => {
          await expect(pagerCount(page)).toHaveText('Total 1 leads filtered from 7 · 50 per page · 1–1', { useInnerText: true });
        },
        fixed: async () => {
          await expect(pagerCount(page)).toHaveText('Total 1 lead filtered from 7 · 50 per page · 1–1', { useInnerText: true });
        },
      });
    };
    await check();
    await page.reload();
    await check();
    expect(Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1 AND stage = $2`, [tenant.id, stage]))).toBe(1);
  }
});

test('T-CRM-017 · Chip × and Clear all without a saved view', async ({ asUser }) => {
  const { page } = await salesPage(asUser);
  // 1. Stage Lost
  await filterStage(page, 'rejected');
  await expect(clients(page)).toHaveText([nameOf('rejected')]);
  // 2. × on the chip
  await chips(page).getByRole('link', { name: 'Remove the filter Stage: Lost' }).click();
  await expect(page).toHaveURL((u) => !u.searchParams.has('stage'));
  await expect(chips(page)).toHaveCount(0);
  await expect(clients(page)).toHaveText(ALL);
  await page.reload();
  await expect(chips(page)).toHaveCount(0);
  await expect(clients(page)).toHaveText(ALL);
  // 3. Stage Won with the search `a`, then Clear all
  await page.locator('main form.lv-q input[name="q"]').fill('a');
  await filterStage(page, 'won');
  await expect(page).toHaveURL((u) => u.searchParams.get('q') === 'a');
  await expect(clients(page)).toHaveText([nameOf('won')]);
  await expect(chipTags(page)).toHaveText(['StageWon', 'Searcha']);
  await chips(page).getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL((u) => !u.searchParams.has('stage') && !u.searchParams.has('q'));
  await expect(chips(page)).toHaveCount(0);
  await expect(clients(page)).toHaveText(ALL);
  await page.reload();
  await expect(chips(page)).toHaveCount(0);
  await expect(clients(page)).toHaveText(ALL);
});

test('T-CRM-029 · Kebab Refresh keeps the filters', async ({ asUser }) => {
  const { page } = await salesPage(asUser);
  await filterStage(page, 'qualified');
  const before = new URL(page.url());
  await (await kebabItem(page, 'Refresh')).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('stage') === 'qualified' && u.searchParams.get('sort') === before.searchParams.get('sort'));
  await expect(clients(page)).toHaveText([nameOf('qualified')]);
  await expect(chipTags(page)).toHaveText(['StageQualified']);
});

test('T-CRM-030 · Export from the toolbar honours the stage filter and search', async ({ asUser }) => {
  const { tenant, page } = await exporterPage(asUser);
  const link = page.locator('main .toolbar a.tb-export');
  const day = await serverToday();
  const lead = await db.one(`SELECT stage, estimated_value::text AS v FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, nameOf('qualified')]);
  expect(lead).toEqual({ stage: 'qualified', v: '450000000' });
  // Two exports, each with a stage AND a search, so only a file that honours both is right:
  // 1. Qualified + `tarangini`: the one lead matching both.
  // 2. Qualified + `jalatarang`: the stage alone holds Tarangini and the search alone holds
  //    Jalatarang (Proposal sent), so a file honouring both holds no lead at all.
  const cases: Array<[string, string[]]> = [
    ['tarangini', [nameOf('qualified')]],
    ['jalatarang', []],
  ];
  for (const [q, expected] of cases) {
    await open(page, '/crm');
    await filterStage(page, 'qualified');
    await searchWithin(page, q);
    const href = `/export/leads?stage=qualified&sort=value%3Adesc&q=${q}`;
    await expect(link).toHaveAttribute('href', href);
    // the response itself: status and headers
    const res = await page.request.get(href);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-disposition']).toBe(`attachment; filename="leads-${day}.csv"`);
    // and the file the click downloads
    const file = await captureDownload(page, () => link.click());
    expect(file.suggestedName).toBe(`leads-${day}.csv`);
    const { header, records } = csvRecords(file.bytes.toString('utf8'));
    expect(header).toEqual(HEADER);
    expect(records.map((r) => r['Client'])).toEqual(expected);
    if (expected.length === 1) {
      // the Stage column's wording is T-CRM-032's subject (O-15): this row reads whatever that bug leaves
      expect(records).toEqual([
        {
          Client: nameOf('qualified'),
          Stage: isOpen('O-15') ? 'qualified' : 'Qualified',
          'Estimated value': '45,00,000.00',
          'Probability %': '40',
          'Next step on': '',
          'Next step': '',
          'Closed on': '',
        },
      ]);
    }
  }
});

test('T-CRM-031 · Export from the kebab (no filter) holds every lead', async ({ asUser }) => {
  const { tenant, page } = await exporterPage(asUser);
  const item = await kebabItem(page, 'Export');
  await expect(item).toHaveAttribute('href', '/export/leads');
  const file = await captureDownload(page, () => item.click());
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(HEADER);
  const inDb = (await db.many(`SELECT client_name FROM projects.leads WHERE tenant_id = $1 ORDER BY client_name`, [tenant.id])).map((r) => String(r['client_name']));
  expect(inDb).toHaveLength(7);
  expect(records.map((r) => r['Client']).sort()).toEqual([...inDb].sort());
  expect(records).toHaveLength(inDb.length);
});

test('T-CRM-032 · Export prints raw stage enums', { tag: ['@bug'] }, async ({ asUser }) => {
  const { page } = await exporterPage(asUser);
  const item = await kebabItem(page, 'Export');
  const file = await captureDownload(page, () => item.click());
  const { records } = csvRecords(file.bytes.toString('utf8'));
  const stageOf = Object.fromEntries(records.map((r) => [r['Client'] ?? '', r['Stage'] ?? '']));
  await notThrottled(page);
  await bug('O-15', {
    symptom: async () => {
      expect(stageOf).toEqual(Object.fromEntries(LEADS_BY_STAGE.map(([stage, name]) => [name, stage])));
    },
    fixed: async () => {
      expect(stageOf).toEqual(Object.fromEntries(LEADS_BY_STAGE.map(([stage, name]) => [name, STAGE_LABEL[stage]])));
    },
  });
});

test('T-CRM-033 · Export by a role without `export_data`', { tag: ['@bug'] }, async ({ asUser }) => {
  // `sales` holds no named action at all (`packages/contracts/src/authz.ts`, role `sales`: actions [])
  const { tenant, page } = await salesPage(asUser);
  const res = await page.request.get('/export/leads');
  const body = await res.text();
  const day = await serverToday();
  await notThrottled(page);
  await bug('CF-MNY-10', {
    symptom: async () => {
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers()['content-disposition']).toBe(`attachment; filename="leads-${day}.csv"`);
      expect(csvRecords(body).records).toHaveLength(Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1`, [tenant.id])));
    },
    fixed: async () => {
      expect(res.status()).toBe(403);
      expect(body).toMatch(/export/i);
    },
  });
});
