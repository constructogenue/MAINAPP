import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { uniqueCode } from '../support/ids';
import { portalLogin, tenantFor, type Role } from '../support/tenants';
import {
  LA,
  LB,
  LB_TYPED,
  LC,
  addForm,
  addLines,
  boqPath,
  boqRows,
  bugOnPage,
  cells,
  crumbs,
  emptyPanel,
  emptyTitle,
  expectNoCrash,
  expectUnreachable,
  fillLine,
  getBoq,
  groupRows,
  handedOverOn,
  headerActions,
  lineRow,
  linesTable,
  makeProject,
  open,
  openNavSection,
  navLink,
  otherTenant,
  pageTitle,
  statDelta,
  statValue,
  success,
  userOf,
  vendor,
} from './_helpers';
import { formHydrated } from '../support/hydration';

/** T-BOQ: the BOQ page itself (`projects/[projectId]/boq/page.tsx`, `lines-table.tsx`). */

test('T-BOQ-001 · BOQ renders lines, groups and server totals', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  const page = await as('admin');
  await open(page, boqPath(p.id));

  await expect(crumbs(page)).toHaveText([p.code, 'Build']);
  await expect(pageTitle(page)).toHaveText('BOQ');
  await expect(headerActions(page).getByRole('link', { name: 'Export' })).toBeVisible();
  await expect(headerActions(page).getByRole('link', { name: 'Add a line' })).toBeVisible();

  await expect(statValue(page, 'Client value')).toHaveText('₹5,67,627.75');
  await expect(statDelta(page, 'Client value')).toHaveText('3 lines · 3 trades');
  await expect(statValue(page, 'Cost')).toHaveText('—');
  await expect(statDelta(page, 'Cost')).toHaveText('add cost rates on Electrical 1 to see this');
  await expect(statValue(page, 'Margin')).toHaveText('—');
  await expect(statDelta(page, 'Margin')).toHaveText('appears with the cost');

  await expect(groupRows(page)).toHaveText(['Ceilings', 'Electrical', 'Glazing']);
  const la = cells(lineRow(page, LA.description));
  await expect(la.quantity).toHaveText('1,250.5 sqft');
  await expect(la.rate).toHaveText('₹145.50');
  await expect(la.cost).toHaveText('₹118.25');
  await expect(la.amount).toHaveText('₹1,81,947.75');
  const lcCost = cells(lineRow(page, LC.description)).cost.locator('span.muted');
  await expect(lcCost).toHaveText('—');
  await expect(lcCost).toHaveAttribute('title', 'No cost rate yet — add one to see margin');
  const foot = linesTable(page).locator('tfoot tr');
  await expect(foot.locator('td').nth(0)).toHaveText('Client value, calculated for you');
  await expect(foot.locator('td').nth(1)).toHaveText('₹5,67,627.75');

  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.totals).toEqual({ lineCount: 3, value: '56762775', cost: null, margin: null });
  const laItem = boq.items.filter((i) => i.description === LA.description);
  expect(laItem).toHaveLength(1);
  expect(laItem[0]?.amount).toBe('18194775');
  expect(laItem[0]?.quantityMicros).toBe('1250500000');
  expect(laItem[0]?.version).toBe(1);
});

test('T-BOQ-002 · All lines costed: Cost and Margin appear', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB]);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(statValue(page, 'Client value')).toHaveText('₹5,49,147.75');
  await expect(statValue(page, 'Cost')).toHaveText('₹4,48,543.63');
  await expect(statValue(page, 'Margin')).toHaveText('₹1,00,604.12');
  // no absent marks: neither stat carries the "add cost rates" or "appears with the cost" note
  await expect(statDelta(page, 'Cost')).toHaveCount(0);
  await expect(statDelta(page, 'Margin')).toHaveCount(0);

  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.totals).toEqual({ lineCount: 2, value: '54914775', cost: '44854363', margin: '10060412' });
  // the cost is the sum of the per-line rounded costs: 14787163 + 30067200
  expect(14787163n + 30067200n).toBe(BigInt(boq.totals.cost ?? '0'));
});

test('T-BOQ-003 · Every role holding `boq` sees BOQ with the same figures', async ({ tenant, as, testId }) => {
  // Nine sign-ins and nine page loads in one test, one per role the plan parametrises:
  // the default 60 s is sized for one flow, so the test gets 20 s per role.
  test.setTimeout(9 * 20_000);
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  // every default role holding `boq`; sales no longer does (N-06, migration 0124)
  const roles: Role[] = ['designer', 'site', 'engineer', 'proc', 'manager', 'finance', 'accountant', 'director'];
  for (const role of roles) {
    await test.step(role, async () => {
      const page = await as(role);
      await open(page, `/projects/${p.id}`);
      await openNavSection(page, 'Build');
      const link = navLink(page, 'BOQ');
      await expect(link).toHaveCount(1);
      await link.click();
      await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
      await expect(statValue(page, 'Client value')).toHaveText('₹5,67,627.75');
      await expect(statDelta(page, 'Client value')).toHaveText('3 lines · 3 trades');
      await expect(statValue(page, 'Cost')).toHaveText('—');
      await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹1,81,947.75');
      await page.context().close();
    });
  }
});

test('T-BOQ-004 · A zero-role login is refused the BOQ', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  const page = await as('zero');
  await open(page, `/projects/${p.id}`);
  // the half that holds today: the sidebar draws no BOQ for a login holding no role
  await expect(navLink(page, 'BOQ')).toHaveCount(0);
  await open(page, boqPath(p.id));
  const res = await apiAs('zero').get<{ items?: unknown[] }>(`/api/v1/projects/${p.id}/boq`);
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      await expect(cells(lineRow(page, LA.description)).cost).toHaveText('₹118.25');
      await expect(statValue(page, 'Client value')).toHaveText('₹5,67,627.75');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(3);
    },
    fixed: async () => {
      // a screen whose module the role does not reach draws "Not here"; "Refused" is for an action not held (N-01's Expected,
      // `apps/web/lib/routes.ts`, test-plan.md "Refusals"): zero holds no module at all
      await expect(page.locator('main [role="alert"]')).toContainText('Not here');
      await expect(linesTable(page)).toHaveCount(0);
      await expect(page.getByText('₹5,67,627.75')).toHaveCount(0);
      expect(res.status).toBe(403);
    },
  });
});

test('T-BOQ-005 · Portal credentials cannot reach the BOQ API', async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const vendorLogin = await portalLogin(tenant, 'vendor', v1.id, `Prakashvahini ${uniqueCode('V', testId)}`);
  const clientLogin = await portalLogin(tenant, 'client', p.id, `Nirmaan ${uniqueCode('C', testId)}`);
  for (const credential of [vendorLogin.email, clientLogin.email]) {
    const res = await api(credential).get(`/api/v1/projects/${p.id}/boq`);
    expect(res.status, credential).toBe(403);
    expect(res.text).not.toContain(LA.description);
    expect(res.text).not.toContain('18194775');
    expect((res.body as { items?: unknown }).items).toBeUndefined();
  }
});

test('T-BOQ-006 · A handed-over project\'s BOQ header is read-only', async ({ tenant, as, testId }) => {
  // the line goes in while the project is open; then it is handed over through the state route (RPT-D-22)
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const admin = api(userOf(tenant, 'admin'));
  for (const state of ['handed_over']) expect((await admin.post(`/api/v1/projects/${p.id}/state`, { state })).status).toBe(200);
  const day = await handedOverOn(p.id);
  expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const page = await as('admin');
  await open(page, boqPath(p.id));
  const banner = page.locator('header.pgh + .notice');
  await expect(banner.locator('strong.t')).toHaveText(`Read-only · handed over on ${String(day)}`);
  await expect(banner.locator('p').first()).toHaveText(
    `Snags, final bills and retention are still worked from here, from Money. Nothing else on ${p.code} can be raised or changed; everything stays readable and exportable.`,
  );
  await expect(headerActions(page).getByRole('link', { name: 'Add a line' })).toHaveCount(0);
  await expect(headerActions(page).getByRole('link', { name: 'Export' })).toBeVisible();
});

test('T-BOQ-007 · An empty BOQ on a handed-over project still offers "Add a line"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(emptyTitle(page)).toHaveText('No lines yet');
  await expect(headerActions(page).getByRole('link', { name: 'Add a line' })).toHaveCount(0);
  const offered = emptyPanel(page).getByRole('link', { name: 'Add a line' });
  await bugOnPage(page, 'CF-RG-19', {
    symptom: async () => {
      await expect(offered).toHaveCount(1);
      await expect(offered).toHaveAttribute('href', `/projects/${p.id}/boq?new=1#add-line`);
    },
    fixed: async () => {
      // the panel agrees with the header
      await expect(offered).toHaveCount(0);
    },
  });
});

test('T-BOQ-008 · Unknown and cross-tenant project ids', async ({ as, apiAs, testId }) => {
  const t2 = await otherTenant();
  const q1 = await makeProject(t2, testId, { tag: 'q1' });
  await addLines(t2, q1.id, [LA]);
  const random = crypto.randomUUID();
  const page = await as('admin');
  for (const id of [random, q1.id]) {
    await open(page, boqPath(id));
    // Plan deviation: the plan quotes "No such project." That sentence is the API's body;
    // the page's project layout draws its not-found state for a NOT_FOUND (`answer()`).
    await expect(emptyTitle(page)).toHaveText('This project could not be found');
    await expect(page.getByText('₹1,81,947.75')).toHaveCount(0);
    await expect(linesTable(page)).toHaveCount(0);
    const res = await apiAs('admin').get<{ code: string; message: string }>(`/api/v1/projects/${id}/boq`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.body.message).toBe('No such project.');
  }
});

test('T-BOQ-009 · L1 BOQ lines: empty state', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(emptyTitle(page)).toHaveText('No lines yet');
  await expect(emptyPanel(page).getByRole('link', { name: 'Add a line' })).toBeVisible();
  await expect(statValue(page, 'Client value')).toHaveText('₹0.00');
  await expect(statDelta(page, 'Client value')).toHaveText('0 lines · 0 trades');
  await expect(statValue(page, 'Cost')).toHaveText('—');
  await expect(linesTable(page)).toHaveCount(0);
  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.totals).toEqual({ lineCount: 0, value: '0', cost: null, margin: null });
});

test('T-BOQ-010 · L4 BOQ lines: fixed order by section, then item number as a number', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  for (const itemNo of [2, 10, 1]) await addLines(tenant, p.id, [{ ...LA, itemNo, description: `${LA.description} · bay ${String(itemNo)}` }]);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(groupRows(page)).toHaveText(['Ceilings']);
  await expect(linesTable(page).locator('tbody tr.row-link > td:nth-child(2)')).toHaveText(['1', '2', '10']);
  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.items.map((i) => i.itemNo)).toEqual(['1', '2', '10']);
  expect((await boqRows(p.id)).map((r) => r['item_no'])).toEqual(['1', '2', '10']);
});

test('T-BOQ-011 · L6 BOQ lines: a new line joins its group and the totals update', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  await open(page, `${boqPath(p.id)}?new=1`);
  const form = addForm(page);
  await formHydrated(form);
  await fillLine(form, LB_TYPED);
  await form.getByRole('button', { name: 'Add line' }).click();
  await expect(success(form)).toHaveText('Line 1 added.');
  await expect(groupRows(page)).toHaveText(['Ceilings', 'Glazing']);
  await expect(statValue(page, 'Client value')).toHaveText('₹5,49,147.75');

  const rows = await boqRows(p.id);
  expect(rows.map((r) => r['description'])).toEqual([LA.description, LB.description]);
  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.totals.value).toBe('54914775');

  await page.reload();
  await expect(groupRows(page)).toHaveText(['Ceilings', 'Glazing']);
  await expect(statValue(page, 'Client value')).toHaveText('₹5,49,147.75');
});

test('T-BOQ-012 · L7 BOQ lines: an unreachable API is not an empty BOQ', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await asUser(userOf(tenantFor(test.info()), 'admin'), 'web', { dead: true });
  await page.goto(boqPath(p.id));
  await expectUnreachable(page);
  await expect(page.getByText('No lines yet')).toHaveCount(0);
  await expect(page.getByText('₹0.00')).toHaveCount(0);
  await expectNoCrash(page);
});
