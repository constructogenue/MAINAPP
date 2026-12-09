import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { captureDownload, csvRecords, parseCsv } from '../support/files';
import { formHydrated } from '../support/hydration';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  cellOf,
  columnHeads,
  createProject,
  emptyState,
  field,
  fillNewProject,
  istToday,
  line,
  listRow,
  listTable,
  listTitle,
  viewsOpener,
  listedCodes,
  makeVendor,
  moveTo,
  newProjectForm,
  open,
  ownTenantOnce,
  pageOverflowX,
  projectRow,
  projectsCoded,
  raiseOrder,
  rupees,
  search,
  success,
  sub,
  tab,
  tabs,
  userOf,
  type ProjectList,
  type ProjectWire,
} from './_helpers';

/**
 * The Projects list's state tabs, header counts, columns, views, export and
 * row links — plus L6 (a new project appears first) and the first create.
 *
 * Own tenant (plan `rg-proj-tabs`): one project in each of the six states,
 * and one draft order on the in-progress one so "ordered so far" is a figure
 * and not ₹0.00. The tab counts, "6 projects · 1 in progress" and "first under
 * All" are tenant-wide, which the pooled tenant's parallel writers cannot hold
 * still, so the file runs in its own tenant, in order on one worker.
 *
 * T-PROJ-016 and T-PROJ-019 create projects, so they are declared LAST: every
 * row before them asserts the tenant's six, and T-PROJ-019's "first under All"
 * is the same tenant-wide order as T-PROJ-016's.
 */

test.describe.configure({ mode: 'default' });

/** The contract every seeded project carries: ₹50,00,000.00, so each reads "On track". */
const CONTRACT = '500000000';
/** The draft order on INP-01: 25 × ₹1,450.00 + 18 % GST = ₹42,775.00 gross. */
const ORDERED = '4277500';

interface Seeded {
  readonly byState: Readonly<Record<string, ProjectWire>>;
}

const STATES: ReadonlyArray<readonly [string, string, string]> = [
  ['lead', 'LEAD-01', 'Lead'],
  ['won', 'WON-01', 'Won'],
  ['in_progress', 'INP-01', 'In progress'],
  ['handed_over', 'HND-01', 'Handed over'],
  ['closed', 'CLS-01', 'Closed'],
  ['lost', 'LST-01', 'Lost'],
];

const own = ownTenantOnce('tabs', ['admin', 'manager', 'proc'], async (tenant: Tenant): Promise<Seeded> => {
  const admin = api(userOf(tenant, 'admin'));
  const byState: Record<string, ProjectWire> = {};
  for (const [state, code] of STATES) {
    const p = await createProject(admin, { code, name: `${code} Indiranagar office fit-out`, clientName: 'Vishwakarma Software Services Private Limited', originalValue: CONTRACT });
    byState[state] = (await moveTo(admin, p.id, state)) ?? p;
  }
  const vendor = await makeVendor(admin, 'Sri Venkateshwara Plywood Traders', `tabs:${tenant.slug}`);
  await raiseOrder(api(userOf(tenant, 'proc')), { vendorId: vendor.id, projectId: byState['in_progress']?.id ?? '', lines: [line('Commercial plywood, 18 mm', 25, '145000')] });
  return { byState };
});

function codeOf(data: Seeded, state: string): string {
  const p = data.byState[state];
  if (p === undefined) throw new Error(`no seeded ${state} project`);
  return p.code;
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await own();
});

test('T-PROJ-012 · L3 each state tab', async ({ asUser }) => {
  const { tenant, data } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects');
  for (const [label, state, rows] of [
    ['In progress', 'in_progress', [codeOf(data, 'in_progress')]],
    ['Won', 'won', [codeOf(data, 'won')]],
    ['Handed over', 'handed_over', [codeOf(data, 'handed_over')]],
    ['All', null, ['LST-01', 'CLS-01', 'HND-01', 'INP-01', 'WON-01', 'LEAD-01']],
  ] as const) {
    await tab(page, label).click();
    await expect(page, label).toHaveURL(state === null ? /\/projects$/ : new RegExp(`[?&]state=${state}(&|$)`));
    await expect(tab(page, label), label).toHaveAttribute('aria-current', 'page');
    expect(await listedCodes(page), label).toEqual([...rows]);
    const n = Number(
      await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1 AND ($2::text IS NULL OR state = $2)`, [tenant.id, state]),
    );
    expect(n, label).toBe(rows.length);
  }
});

test('T-PROJ-013 · L3 tab and search combined', async ({ asUser }) => {
  const { tenant, data } = await own();
  const won = codeOf(data, 'won');
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects?state=won');
  await search(page, won);
  expect(await listedCodes(page)).toEqual([won]);
  // the toolbar's hidden field keeps the tab in the address
  await expect(page).toHaveURL(/[?&]state=won(&|$)/);
  await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');

  await search(page, 'Zenith');
  await expect(page).toHaveURL(/[?&]state=won(&|$)/);
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No project matches these filters');
  await expect(emptyState(page).locator('p').first()).toHaveText('State Won · Search Zenith. Widen it, or drop one.');
  await expect(emptyState(page).getByRole('link', { name: 'Clear the filters' })).toHaveCount(1);
});

test('T-PROJ-014 · No tab for Lead, Lost or Closed, and no state column', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects');
  // the list streams in behind its loading skeleton: read the tabs and the heads once they are drawn
  await expect(tabs(page)).toBeVisible();
  await expect(listTable(page).locator('tbody tr').first()).toBeVisible();
  const tabLabels = (await tabs(page).getByRole('link').allTextContents()).map((s) => s.trim());
  const heads = await columnHeads(page);
  await expectNotThrottled(page);
  await bug('CF-PRJ-29', {
    symptom: async () => {
      expect(tabLabels).toEqual(['In progress', 'Won', 'Handed over', 'All']);
      expect(heads).toEqual(['Project', 'Health', 'Contract', 'Ordered so far', 'Ordered against contract', 'Margin at risk']);
    },
    fixed: async () => {
      const everyState = ['Lead', 'Lost', 'Closed'].every((l) => tabLabels.includes(l));
      expect(everyState || heads.includes('State'), `tabs: ${tabLabels.join(', ')}; columns: ${heads.join(', ')}`).toBe(true);
    },
  });
});

test('T-PROJ-017 · Header counts and "ordered so far" match the server', async ({ asUser }) => {
  const { tenant } = await own();
  const manager = api(userOf(tenant, 'manager'));
  const rollup = expectStatus(await manager.get<{ orderedSoFar: string }>('/api/v1/rollups/projects'), 200, 'rollup');
  expect(rollup.orderedSoFar).toBe(ORDERED);
  const inProgress = expectStatus(await manager.get<ProjectList>('/api/v1/projects?state=in_progress'), 200, 'in progress');
  expect(inProgress.count).toBe(1);
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects');
  await expect(sub(page)).toHaveText(`6 projects · 1 in progress · ${rupees(ORDERED)} ordered so far`);
  expect(rupees(ORDERED)).toBe('₹42,775.00');
});

test('T-PROJ-033 · Columns: hide Health and Margin at risk, then Default', async ({ asUser }) => {
  const { tenant } = await own();
  const manager = userOf(tenant, 'manager');
  const page = await asUser(manager);
  await open(page, '/projects');
  const colwrap = page.locator('main .colwrap details.colwrap, main details.colwrap').first();
  await colwrap.locator('summary').click();
  const dialog = page.getByRole('dialog', { name: 'Columns' });
  await expect(dialog).toBeVisible();
  // Project is locked: its box is ticked and disabled
  const projectBox = dialog.locator('label').filter({ hasText: 'Project' }).first().locator('input[type="checkbox"]');
  await expect(projectBox).toBeChecked();
  await expect(projectBox).toBeDisabled();
  await expect(dialog.locator('label.lock')).toHaveText(['Projectalways shown']);
  await dialog.locator('input[value="health"]').uncheck();
  await dialog.locator('input[value="margin"]').uncheck();
  await dialog.getByRole('button', { name: 'Apply' }).click();
  const without = ['Project', 'Contract', 'Ordered so far', 'Ordered against contract'];
  await expect(listTable(page).locator('thead th:not(.check)')).toHaveText(without);
  const stored = async (): Promise<unknown> => {
    const row = await db.maybe(
      `SELECT pp.preferences -> 'columns' -> 'projects' AS cols FROM workflow.person_preferences pp
         JOIN identity.principals p ON p.id = pp.principal_id WHERE pp.tenant_id = $1 AND p.email = $2`,
      [tenant.id, manager],
    );
    return row === undefined ? undefined : row['cols'];
  };
  expect(await stored()).toEqual(['contract', 'ordered', 'share']);
  await page.reload();
  await expect(listTable(page).locator('thead th:not(.check)')).toHaveText(without);

  await colwrap.locator('summary').click();
  await page.getByRole('dialog', { name: 'Columns' }).getByRole('button', { name: 'Back to the default columns' }).click();
  const all = ['Project', 'Health', 'Contract', 'Ordered so far', 'Ordered against contract', 'Margin at risk'];
  await expect(listTable(page).locator('thead th:not(.check)')).toHaveText(all);
  expect(await stored()).toBeNull();
  await page.reload();
  await expect(listTable(page).locator('thead th:not(.check)')).toHaveText(all);
});

test('T-PROJ-034 · Views: save the Won tab as a view, then pick it', async ({ asUser }) => {
  const { tenant, data } = await own();
  const manager = userOf(tenant, 'manager');
  const page = await asUser(manager);
  await open(page, '/projects?state=won');
  const name = 'Won, not started';
  await viewsOpener(page).click();
  const menu = page.getByRole('listbox', { name: 'Views' });
  await expect(menu).toBeVisible();
  await menu.locator('details.views-new > summary').click();
  await menu.locator('input[name="name"]').fill(name);
  await menu.getByRole('button', { name: 'Save the view' }).click();
  await expect(page).toHaveURL(/[?&]view=[0-9a-f-]{36}/);
  const saved = await db.one(
    `SELECT v.id, v.criteria FROM workflow.saved_views v JOIN identity.principals p ON p.id = v.created_by
      WHERE v.tenant_id = $1 AND v.list_key = 'projects' AND v.name = $2 AND p.email = $3`,
    [tenant.id, name, manager],
  );
  expect(saved['criteria']).toEqual({ state: 'won' });

  await open(page, '/projects');
  await expect(tab(page, 'All')).toHaveAttribute('aria-current', 'page');
  await viewsOpener(page).click();
  await page.getByRole('listbox', { name: 'Views' }).getByRole('option', { name: new RegExp(`^${name}`) }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]view=${String(saved['id'])}`));
  await expect(listTitle(page)).toHaveText(name);
  await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');
  expect(await listedCodes(page)).toEqual([codeOf(data, 'won')]);
  await page.reload();
  await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');
  expect(await listedCodes(page)).toEqual([codeOf(data, 'won')]);
});

const EXPORT_HEADERS = ['Code', 'Project', 'Client', 'State', 'Health', 'Contract', 'Ordered so far', 'Margin at risk', 'Margin status'];

test('T-PROJ-035 · Export honours the state tab', async ({ asUser }) => {
  const { tenant, data } = await own();
  // exported by the administrator: exporting needs `export_data` (RPT-C-27), which the manager does not hold
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/projects?state=won');
  await page.locator('main header.pgh summary[aria-label="More actions"]').click();
  const file = await captureDownload(page, () => page.getByRole('menu', { name: 'More actions' }).getByRole('menuitem', { name: 'Export' }).click());
  expect(file.suggestedName).toBe(`projects-${await istToday()}.csv`);
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(EXPORT_HEADERS);
  expect(records.map((r) => r['Code'])).toEqual([codeOf(data, 'won')]);
  const won = await projectRow(data.byState['won']?.id ?? '');
  expect(won['state']).toBe('won');
  expect(records[0]?.['Contract']).toBe(rupees(CONTRACT).replace('₹', ''));
});

test('T-PROJ-036 · Projects export prints raw state enums', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  // exported by the administrator: exporting needs `export_data` (RPT-C-27), which the manager does not hold
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/projects');
  const file = await captureDownload(page, () => page.locator('main a.tb-export').click());
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(EXPORT_HEADERS);
  const stateOf = (code: string): string | undefined => records.find((r) => r['Code'] === code)?.['State'];
  await expectNotThrottled(page);
  await bug('O-15', {
    symptom: async () => {
      expect(stateOf('INP-01')).toBe('in_progress');
      expect(stateOf('HND-01')).toBe('handed_over');
    },
    fixed: async () => {
      expect(stateOf('INP-01')).toBe('In progress');
      expect(stateOf('HND-01')).toBe('Handed over');
    },
  });
});

test('T-PROJ-037 · A role without `export_data` exports margins', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  const proc = userOf(tenant, 'proc');
  const actions = expectStatus(await api(proc).get<{ actions: string[] }>('/api/v1/identity/me/entitlements'), 200, 'proc entitlements').actions;
  expect(actions).not.toContain('export_data');
  const page = await asUser(proc);
  await open(page, '/');
  const res = await page.request.get('/export/projects');
  const body = await res.text();
  await expectNotThrottled(page);
  await bug('CF-MNY-10', {
    symptom: async () => {
      expect(res.status()).toBe(200);
      expect(parseCsv(body)[0]).toEqual(EXPORT_HEADERS);
      expect(parseCsv(body)[0]).toContain('Margin at risk');
    },
    fixed: async () => {
      expect(res.status()).toBe(403);
    },
  });
});

test('T-PROJ-038 · Kebab Refresh, row link and the name link', async ({ asUser }) => {
  const { tenant, data } = await own();
  const won = data.byState['won'];
  if (won === undefined) throw new Error('no seeded won project');
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects?state=won');
  await page.locator('main header.pgh summary[aria-label="More actions"]').click();
  await page.getByRole('menu', { name: 'More actions' }).getByRole('menuitem', { name: 'Refresh' }).click();
  await expect(page).toHaveURL(/[?&]state=won(&|$)/);
  await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');
  // the row itself (not its link): the Health cell, which holds no control
  await (await cellOf(page, won.code, 'Health')).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${won.id}$`));
  await page.goBack();
  await expect(page).toHaveURL(/[?&]state=won(&|$)/);
  await listRow(page, won.code).getByRole('link', { name: won.code, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${won.id}$`));
});

test('T-PROJ-090 · Projects list at phone width', async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, '/projects');
  expect(await pageOverflowX(page)).toBe(0);
  for (const [, code, label] of STATES) {
    await expect(listRow(page, code).locator('td[data-p="1"] .sub.alt'), code).toHaveText(`${label} · On track`);
  }
  // the tabs wrap, or scroll inside their own bar: never past the window
  const bar = await tabs(page).boundingBox();
  expect(bar).not.toBeNull();
  expect((bar?.x ?? 0) + (bar?.width ?? 0)).toBeLessThanOrEqual(375);
  for (const label of ['In progress', 'Won', 'Handed over', 'All']) await expect(tab(page, label)).toBeAttached();
});

// ---- the two rows below create projects, so they come last (see the file head) ----

test('T-PROJ-016 · L6 a new project appears first under All, not under In progress', async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects?new=1#new-project');
  const form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  await fillNewProject(form, { code: 'NEW-01', name: 'Bellandur pantry and breakout refit', clientName: 'Vishwakarma Software Services Private Limited' });
  await form.getByRole('button', { name: 'Create project' }).click();
  await expect(success(form)).toHaveText('NEW-01 created.');
  const [row] = await projectsCoded(tenant, 'NEW-01');
  expect(row?.['state']).toBe('lead');

  await open(page, '/projects');
  expect((await listedCodes(page))[0]).toBe('NEW-01');
  await tab(page, 'In progress').click();
  expect(await listedCodes(page)).toEqual(['INP-01']);
  await page.reload();
  expect(await listedCodes(page)).toEqual(['INP-01']);
});

test('T-PROJ-019 · Create a project', async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects?new=1#new-project');
  const form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  await fillNewProject(form, { code: 'SKY-01', name: 'Skyline Towers 7th floor fit-out', clientName: 'Akashdeep Realty LLP', originalValue: '₹ 1,25,00,000.50' });
  await form.getByRole('button', { name: 'Create project' }).click();
  await expect(success(form)).toHaveText('SKY-01 created.');

  const rows = await projectsCoded(tenant, 'SKY-01');
  expect(rows).toHaveLength(1);
  const row = await projectRow(String(rows[0]?.['id']));
  expect(row['state']).toBe('lead');
  expect(row['original_value']).toBe('1250000050');
  expect(row['version']).toBe(1);
  expect(row['name']).toBe('Skyline Towers 7th floor fit-out');
  expect(row['client_name']).toBe('Akashdeep Realty LLP');

  // the list (revalidated by the action) shows it first under All, at the exact contract
  await open(page, '/projects');
  expect((await listedCodes(page))[0]).toBe('SKY-01');
  await expect(await cellOf(page, 'SKY-01', 'Contract')).toHaveText('₹1,25,00,000.50');
  await page.reload();
  expect((await listedCodes(page))[0]).toBe('SKY-01');
  await expect(await cellOf(page, 'SKY-01', 'Contract')).toHaveText('₹1,25,00,000.50');
});
