import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { freshTenant, portalLogin, type Role } from '../support/tenants';
import {
  FINAL_HINT,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  addDays,
  banner,
  card,
  cellOf,
  chooseInSwitcher,
  crumbs,
  field,
  h1,
  istToday,
  line,
  listedCodes,
  makeVendor,
  moneyOnProject,
  navLink,
  open,
  pageOverflowX,
  principalId,
  project,
  projectRow,
  rawAddTeamMember,
  raiseOrder,
  readMenu,
  rupees,
  stageButtons,
  sub,
  submitOrder,
  success,
  uniqueCode,
  userOf,
  type MoneyByMonth,
  type ProjectWire,
} from './_helpers';

/**
 * A project's Overview (`projects/[projectId]/page.tsx`): its header and stage
 * buttons per state, who reaches it, not found, the API down, its tiles and
 * cards and where their actions go, and two device widths.
 *
 * Pooled tenant: each row creates the projects it reads. Where a row reads the
 * Team card as `manager`, the manager is first put on the project's team: the
 * team read answers 404 to anyone who is neither on the team nor holds
 * `manage_users` (`services/host/src/api/team.ts:59`), and the card then
 * reads "The team did not load." (plan deviation, fixture, written beside each).
 */

const PRIMARY = 'main header.pgh .pgh-a a.btn.primary';

async function moves(as: ReturnType<typeof api>, id: string): Promise<string[]> {
  return expectStatus(await as.get<ProjectWire>(`/api/v1/projects/${id}`), 200, 'get project').moves;
}

test('T-PROJ-041 · Overview of a Won project that has not started', async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  expect(await moves(apiAs('manager'), p.id)).toEqual(['in_progress', 'lost']);
  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  await expect(sub(page)).toHaveText(`${p.name} — what on it needs you, then the rest. Not started on site.`);
  await expect(stageButtons(page)).toHaveText(['Start on site', 'Mark lost']);
  await expect(card(page, 'Site this week').locator('.absent p')).toHaveText(
    'No daily report on this project yet. The site engineer’s reports show here, day by day, once one is filed.',
  );
});

test('T-PROJ-042 · Overview of a Lead project', async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'lead');
  expect(await moves(apiAs('manager'), p.id)).toEqual(['won', 'lost']);
  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  await expect(stageButtons(page)).toHaveText(['Mark won', 'Mark lost']);
});

test('T-PROJ-043 · Overview of a closed or lost project offers no move', async ({ as, apiAs, tenant, testId }) => {
  const page = await as('manager');
  for (const state of ['closed', 'lost'] as const) {
    const p = await project(tenant, testId, state);
    expect(await moves(apiAs('manager'), p.id), state).toEqual([]);
    await open(page, `/projects/${p.id}`);
    await expect(page.locator('main header.pgh').getByText(FINAL_HINT), state).toBeVisible();
    await expect(stageButtons(page), state).toHaveCount(0);
  }
});

test('T-PROJ-044 · Overview is in the project menu for manager, engineer and site', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  for (const role of ['manager', 'engineer', 'site'] as const) {
    const page = await as(role);
    await open(page, '/');
    await chooseInSwitcher(page, p.code);
    await expect(page, role).toHaveURL(new RegExp(`/projects/${p.id}$`));
    const menu = await readMenu(page);
    expect(menu[0], role).toBe('◂ All projects');
    expect(menu[1], role).toBe('Overview');
    await open(page, '/projects');
    await chooseInSwitcher(page, p.code);
    await navLink(page, 'Overview').click();
    await expect(page, role).toHaveURL(new RegExp(`/projects/${p.id}$`));
    await expect(h1(page), role).toHaveText('Overview');
  }
});

test('T-PROJ-045 · Finance has no Overview entry, yet the URL opens', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('finance');
  await open(page, '/');
  await chooseInSwitcher(page, p.code);
  const menu = await readMenu(page);
  await open(page, `/projects/${p.id}`);
  await expectNotThrottled(page);
  await bug(['N-03', 'N-01'], {
    symptom: async () => {
      expect(menu[0]).toBe('◂ All projects');
      expect(menu).not.toContain('Overview');
      expect(menu[1]).toMatch(/^Design \(Brief,/);
      await expect(h1(page)).toHaveText('Overview');
    },
    fixed: async () => {
      if (menu.includes('Overview')) await expect(h1(page)).toHaveText('Overview');
      else {
        await expect(h1(page).filter({ hasText: /^Overview$/ })).toHaveCount(0);
        await expect(page.locator('main [role="alert"]')).toHaveCount(1);
      }
    },
  });
});

test('T-PROJ-046 · Zero-role login opens an Overview', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('zero' as Role);
  await open(page, `/projects/${p.id}`);
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await expect(h1(page)).toHaveText('Overview');
      await expect(crumbs(page)).toHaveText([p.code]);
    },
    fixed: async () => {
      await expect(h1(page).filter({ hasText: /^Overview$/ })).toHaveCount(0);
      await expect(page.locator('main [role="alert"]')).toHaveCount(1);
    },
  });
});

test('T-PROJ-047 · Project not found, including another tenant\'s project', async ({ as, tenant, testId }) => {
  const suk = await db.one(
    `SELECT p.id::text AS id, p.name FROM projects.projects p JOIN tenancy.tenants t ON t.id = p.tenant_id
      WHERE t.slug LIKE 'samarachana%' AND p.code = 'SUK-01'`,
  );
  const page = await as('admin');
  for (const id of [randomUUID(), String(suk['id'])]) {
    await open(page, `/projects/${id}`);
    const empty = page.locator('main .empty');
    await expect(empty.locator('b.es-h'), id).toHaveText('This project could not be found');
    const back = empty.getByRole('link', { name: 'Back to Projects' });
    await expect(back, id).toHaveAttribute('href', '/projects');
    const text = await page.locator('body').innerText();
    expect(text, id).not.toContain('SUK-01');
    expect(text, id).not.toContain(String(suk['name']));
  }
  await page.locator('main .empty').getByRole('link', { name: 'Back to Projects' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  // a project of its own firm that a scoped login is not on reads the same as one that is not there (ADR-0018)
  const offTeam = await project(tenant, testId, 'in_progress', { team: false });
  const manager = await as('manager');
  await open(manager, `/projects/${offTeam.id}`);
  await expect(manager.locator('main .empty b.es-h')).toHaveText('This project could not be found');
  const shown = await manager.locator('body').innerText();
  expect(shown).not.toContain(offTeam.code);
  expect(shown).not.toContain(offTeam.name);
});

test('T-PROJ-048 · Overview with the API down', async ({ asUser, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await asUser(userOf(tenant, 'manager'), 'web', { dead: true });
  await page.goto(`/projects/${p.id}`);
  const empty = page.locator('main .empty');
  await expect(empty.locator('b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(empty.locator('p').first()).toContainText(UNREACHABLE_BODY);
});

test('T-PROJ-064 · Raise an order goes to the BOQ', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  await expect(page.locator(PRIMARY)).toHaveText('Raise an order');
  await page.locator(PRIMARY).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
});

test('T-PROJ-065 · A handed-over, closed or lost Overview still offers Raise an order, with no banner', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('manager');
  for (const state of ['handed_over', 'closed', 'lost'] as const) {
    const p = await project(tenant, testId, state);
    await open(page, `/projects/${p.id}`);
    await expect(h1(page)).toHaveText('Overview');
    const title = state === 'handed_over' ? `Read-only · handed over on ${String(p.handedOverOn)}` : state === 'closed' ? 'Closed · final' : 'Lost · final';
    await expectNotThrottled(page);
    await bug('CF-PRJ-20', {
      symptom: async () => {
        await expect(page.locator(PRIMARY), state).toHaveText('Raise an order');
        await expect(banner(page), state).toHaveCount(0);
      },
      fixed: async () => {
        await expect(page.locator(PRIMARY), state).toHaveCount(0);
        await expect(banner(page).locator('strong.t'), state).toHaveText(title);
      },
    });
  }
});

test('T-PROJ-066 · Period picker: financial year and quarter', async ({ as, apiAs, tenant, testId }) => {
  test.setTimeout(120_000); // the money fixture is eleven API calls and a portal invitation
  const p = await project(tenant, testId, 'in_progress');
  await moneyOnProject(tenant, p.id, testId);
  // the director: money in and out needs Payments and Client billing (`money.ts`), which the manager does not both hold
  const fy = expectStatus(await apiAs('director').get<MoneyByMonth>(`/api/v1/money/by-month?period=fy&projectId=${p.id}`), 200, 'money fy');
  const q = expectStatus(await apiAs('director').get<MoneyByMonth>(`/api/v1/money/by-month?period=q&projectId=${p.id}`), 200, 'money q');
  // ₹50,000.00 received; ₹59,000.00 paid (the bill's gross: no TDS section on the vendor, no retention)
  for (const m of [fy, q]) {
    expect(m.collected).toBe('5000000');
    expect(m.paidOut).toBe('5900000');
    expect(m.net).toBe('-900000');
  }

  const page = await as('director');
  await open(page, `/projects/${p.id}`);
  const money = card(page, 'Money in and out');
  const figures = async (m: MoneyByMonth): Promise<void> => {
    await expect(money.locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${m.label}`);
    // money out is its colour and its label, with no minus sign, which pastes into a sheet as a negative amount (D-18)
    await expect(money.locator('dl.cash-figs dd')).toHaveText([`+${rupees(m.collected)}`, rupees(m.paidOut), rupees(m.net)]);
    // T13: the paid-out figure carries the money-out class, which is the colour; the text alone would pass without it
    await expect(money.locator('dl.cash-figs dd').nth(1).locator('.money.out')).toHaveCount(1);
  };
  await figures(fy);
  await money.locator('details.period > summary').click();
  await money.getByRole('link', { name: 'This quarter to date' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}\\?period=q$`));
  await figures(q);
  await page.reload();
  await figures(q);
  await money.locator('details.period > summary').click();
  await money.getByRole('link', { name: 'Financial year to date' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}\\?period=fy$`));
  await figures(fy);
  expect(fy.label).not.toBe(q.label);

  // a project with no money recorded says so, in the period's words
  const quiet = await project(tenant, testId, 'in_progress', { label: 'quiet' });
  await open(page, `/projects/${quiet.id}`);
  await expect(card(page, 'Money in and out').locator('.empty-plot')).toHaveText(`Nothing recorded on this project in ${fy.label} yet`);
});

/** Click a card's action, assert where it lands, and come back. */
async function follow(page: Page, cardTitle: string, action: string, path: RegExp): Promise<void> {
  const from = page.url();
  await card(page, cardTitle).getByRole('link', { name: action, exact: true }).click();
  await expect(page, `${cardTitle} › ${action}`).toHaveURL(path);
  await page.goBack();
  // back from a client-side (Link) navigation fires no load event, so `goBack` can return before the Overview is
  // back; a `goto` made then is overtaken by it (T-PROJ-067, 2026-11-04). Wait for the page it left, drawn.
  await expect(page).toHaveURL(from);
  await expect(card(page, cardTitle)).toBeVisible();
}

test('T-PROJ-067 · Card actions go where they say', async ({ as, tenant, testId }) => {
  const admin = api(userOf(tenant, 'admin'));
  // the director reaches every card's module; the manager does not reach Payments, whose payables tile this follows
  const director = await principalId(tenant, userOf(tenant, 'director'));
  const priced = await project(tenant, testId, 'in_progress', { label: 'priced', originalValue: '6200000000' });
  expectStatus(
    await admin.post(`/api/v1/projects/${priced.id}/boq`, {
      lines: [{ section: 'Partitions', itemNo: 1, description: 'Gypsum board partition, 12.5 mm, both sides', uom: 'sqm', quantityWhole: 120, quantityMillionths: 0, rate: '185000', costRate: '142000' }],
    }),
    [200, 201],
    'a costed BOQ line',
  );
  const bare = await project(tenant, testId, 'in_progress', { label: 'bare' });
  // the Team card reads the team, which answers 404 to someone not on it (team.ts:59): put them on it
  for (const p of [priced, bare]) await rawAddTeamMember(tenant, p.id, director, 'Project manager');

  const page = await as('director');
  await open(page, `/projects/${priced.id}`);
  await follow(page, 'Ordered and billed', 'Orders', new RegExp(`/projects/${priced.id}/procurement$`));
  await follow(page, 'Margin at risk', 'Orders', new RegExp(`/projects/${priced.id}/procurement$`));
  await follow(page, 'Unsigned variations', 'Variations', new RegExp(`/projects/${priced.id}/change-orders$`));
  await follow(page, 'Payables this week', 'Bills', /\/money\/bills$/);
  await follow(page, 'Milestones this week', 'Milestones', new RegExp(`/projects/${priced.id}/milestones$`));
  await follow(page, 'Team', 'Team', new RegExp(`/projects/${priced.id}/team$`));

  // the Site card's action is drawn once a report is filed; one, as site
  expectStatus(await api(userOf(tenant, 'site')).post('/api/v1/siteops/daily-reports', { projectId: bare.id, reportDate: await istToday() }), 201, 'a daily report');
  await open(page, `/projects/${bare.id}`);
  await follow(page, 'Ordered and billed', 'Contract', new RegExp(`/projects/${bare.id}/commercials$`));
  await follow(page, 'Margin at risk', 'BOQ', new RegExp(`/projects/${bare.id}/boq$`));
  await follow(page, 'Site this week', 'Reports', /\/site-reports$/);
});

test('T-PROJ-068 · The Contract action cannot fix a missing contract value', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  const tile = card(page, 'Ordered and billed');
  await expect(tile.locator('p.meaning')).toHaveText('ordered · no contract value yet to set it against');
  await tile.getByRole('link', { name: 'Contract', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/commercials$`));

  // the agreement at ₹62,00,000, its one stage at 100 %, then recorded as signed
  let form = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Save the agreement' }) });
  await formHydrated(field(form, 'contractValue'));
  await field(form, 'contractValue').fill('62,00,000');
  await form.getByRole('button', { name: 'Save the agreement' }).click();
  // the first save replaces "No agreement yet" with the Agreement, so the form (and its "Saved.") is re-mounted:
  // the agreement's own value is what shows it landed
  const agreed = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Agreement$/ }) });
  await expect(agreed.locator('dt').filter({ hasText: /^Contract value$/ }).locator('xpath=following-sibling::dd[1]')).toHaveText('₹62,00,000.00');
  form = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Replace the schedule' }) });
  await formHydrated(field(form, 'stages'));
  await field(form, 'stages').fill('Design, supply and installation | 100 | Agreement signed');
  await form.getByRole('button', { name: 'Replace the schedule' }).click();
  await expect(success(form)).toHaveText('Saved. The stages come to 100%, so the agreement can be signed.');
  form = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Record it' }) });
  await formHydrated(field(form, 'status'));
  await field(form, 'status').selectOption('signed');
  await field(form, 'signedOn').fill(await istToday());
  await form.getByRole('button', { name: 'Record it' }).click();
  await expect(page.getByText('Signed, so the schedule is fixed.', { exact: false })).toBeVisible();
  // straight away, before any reload: the header on this page and the project in the side navigation (CF-PRJ-07)
  await expect(page.locator('main header.pgh p.ps')).toContainText('contract ₹62,00,000.00');
  await expect(page.locator('.nav-proj small')).toContainText('₹62,00,000.00');

  const agreement = await db.one(`SELECT contract_value_paise::text AS v, status FROM projects.commercial_agreements WHERE project_id = $1`, [p.id]);
  // ₹62,00,000.00 is 620000000 paise
  expect(agreement['v']).toBe('620000000');
  expect(agreement['status']).toBe('signed');
  const headerSub = page.locator('main header.pgh p.ps');
  await page.reload();

  await expectNotThrottled(page);
  await bug(['CF-PRJ-07', 'RPT-F-9'], {
    symptom: async () => {
      expect((await projectRow(p.id))['original_value']).toBeNull();
      await expect(headerSub).toContainText('contract —');
      await open(page, `/projects/${p.id}`);
      await expect(card(page, 'Ordered and billed').locator('p.meaning')).toHaveText('ordered · no contract value yet to set it against');
      await open(page, `/projects?q=${encodeURIComponent(p.code)}`);
      expect(await listedCodes(page)).toEqual([p.code]);
      await expect(await cellOf(page, p.code, 'Health')).toHaveText('Add contract value');
      await expect(await cellOf(page, p.code, 'Contract')).toHaveText('—');
    },
    fixed: async () => {
      // the contract value lands on the project itself: ₹62,00,000 is 620000000 paise
      expect((await projectRow(p.id))['original_value']).toBe('620000000');
      await expect(headerSub).toContainText('contract ₹62,00,000.00');
      await open(page, `/projects/${p.id}`);
      await expect(card(page, 'Ordered and billed').locator('.split, dl').first()).toContainText('₹62,00,000.00');
      await open(page, `/projects?q=${encodeURIComponent(p.code)}`);
      await expect(await cellOf(page, p.code, 'Contract')).toHaveText('₹62,00,000.00');
      await expect(await cellOf(page, p.code, 'Health')).toHaveText('On track');
    },
  });
});

test('T-PROJ-069 · "Add a member" leads to a page that cannot add anyone', { tag: ['@bug'] }, async ({ as, asUser, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const page = await as('admin');
  await open(page, `/projects/${p.id}`);
  const team = card(page, 'Team');
  await expect(team.locator('.absent p')).toHaveText(`Nobody is on this project yet. Add the team, and give ${p.clientName} a login to sign for them.`);
  await team.getByRole('link', { name: 'Add a member' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/team$`));
  await expect(page.locator('main .empty b.es-h')).toHaveText('Nobody is on this project yet');
  await expectNotThrottled(page);
  await bug('CF-PRJ-14', {
    symptom: async () => {
      await expect(page.locator('main form')).toHaveCount(0);
      await expect(page.locator('main').getByRole('button')).toHaveCount(0);
      await expect(page.locator('main .empty a')).toHaveCount(0);
    },
    fixed: async () => {
      // the control is named: "Add a member" (the Overview card's own label) or "Add a person" (the nav's quick-create)
      const addMember = /^Add a (member|person)$/;
      await expect(page.locator('main').getByRole('button', { name: addMember }).or(page.locator('main').getByRole('link', { name: addMember }))).toHaveCount(1);
      // and it adds: the row, the table, and after a reload
      const who = userOf(tenant, 'site');
      const form = page.locator('main form').filter({ has: page.locator('select[name="principalId"]') });
      await form.locator('select[name="principalId"]').selectOption(String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, who])));
      await form.getByRole('button', { name: 'Add a member' }).click();
      const row = page.locator('main table tbody tr').filter({ hasText: who });
      await expect(row).toHaveCount(1);
      const principal = String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, who]));
      expect(await db.many(`SELECT principal_id::text AS who FROM projects.project_members WHERE project_id = $1`, [p.id])).toEqual([{ who: principal }]);
      await page.reload();
      await expect(row).toHaveCount(1);
      // and it takes them off, asking first; a second removal from a page left open says there is nobody to remove
      const stale = await asUser(userOf(tenant, 'admin'));
      await open(stale, `/projects/${p.id}/team`);
      await row.getByRole('button', { name: 'Remove' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(row).toHaveCount(0);
      expect(await db.many(`SELECT 1 FROM projects.project_members WHERE project_id = $1`, [p.id])).toEqual([]);
      await stale.locator('main table tbody tr').filter({ hasText: who }).getByRole('button', { name: 'Remove' }).click();
      await stale.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(stale.locator('main').getByText('That person is not on this project.')).toBeVisible();
    },
  });
});

test('T-PROJ-070 · Team card lists members and the client\'s signatory', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const manager = userOf(tenant, 'manager');
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, manager), 'Project manager');
  const client = await portalLogin(tenant, 'client', p.id, `Akashdeep ${uniqueCode('C', testId)}`);
  const plain = await project(tenant, testId, 'in_progress', { label: 'no-login', clientName: 'Jalatarang Foods Private Limited', team: false });

  const page = await as('admin');
  await open(page, `/projects/${p.id}`);
  const rows = card(page, 'Team').locator('ul.who-list > li');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('b')).toHaveText(manager);
  await expect(rows.nth(0).locator('small')).toHaveText('Project manager');
  await expect(rows.nth(1).locator('b')).toHaveText(client.email);
  await expect(rows.nth(1).locator('small')).toHaveText(`signs for ${p.clientName}`);

  await open(page, `/projects/${plain.id}`);
  // no member and no login: the empty panel; so put one member on, and the client line shows
  await rawAddTeamMember(tenant, plain.id, await principalId(tenant, manager), 'Project manager');
  await page.reload();
  const plainRows = card(page, 'Team').locator('ul.who-list > li');
  await expect(plainRows).toHaveCount(2);
  await expect(plainRows.nth(1).locator('b')).toHaveText('Jalatarang Foods Private Limited');
  await expect(plainRows.nth(1).locator('small')).toHaveText('no client login yet');
});

test('T-PROJ-071 · Milestone names link to Milestones', { tag: ['@bug'] }, async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const today = await istToday();
  const manager = apiAs('manager');
  const made = expectStatus(
    await manager.post<{ id: string }>(`/api/v1/design-build/milestones/projects/${p.id}`, {
      name: 'Ceiling grid complete',
      trade: 'Ceilings',
      plannedStart: addDays(today, -20),
      plannedFinish: addDays(today, -5),
    }),
    201,
    'add the milestone',
  );
  expectStatus(
    await manager.post(`/api/v1/design-build/milestones/${made.id}/progress`, { status: 'delayed', delayReason: 'Grid material held at Bhiwandi', recoveryPlan: 'Second truck booked for Thursday' }),
    200,
    'record the delay',
  );
  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  const items = card(page, 'Milestones this week').locator('ul.list.day > li');
  await expect(items).toHaveCount(1);
  // the card answers to the module its read is granted on (CF-PRJ-19)
  await expect(card(page, 'Milestones this week')).toHaveAttribute('data-module', 'projects');
  await expect(items.locator('a')).toHaveText('Ceiling grid complete');
  await expect(items.locator('small')).toHaveText('Ceilings · Grid material held at Bhiwandi');
  // CF-RG-33: lateness counts from the server's UTC day (`delivery-milestones.ts:91`), which is one
  // short of the IST day from 00:00 to 05:30 IST. Which the symptom reads depends on when the run is.
  const utcToday = String(await db.value(`SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD')`));
  await expectNotThrottled(page);
  await bug('CF-RG-33', {
    symptom: async () => {
      await expect(items.locator('.when .late')).toHaveText(utcToday === today ? '5 days late' : '4 days late');
    },
    fixed: async () => {
      await expect(items.locator('.when .late')).toHaveText('5 days late');
    },
  });
  await items.getByRole('link', { name: 'Ceiling grid complete' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/milestones$`));
});

test('T-PROJ-072 · Milestones card with the module off', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  // Own tenant (plan: `enableModules()`, then Delivery milestones off): switching a module off is
  // tenant-wide, and T-PROJ-071 needs it on in the pool.
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = api(userOf(tenant, 'admin'));
  expectStatus(await admin.put('/api/v1/settings/modules/delivery_milestones', { enabled: false }), 200, 'switch Delivery milestones off');
  const p = await project(tenant, 'T-PROJ-072', 'in_progress');
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${p.id}`);
  const milestones = card(page, 'Milestones this week');
  await expectNotThrottled(page);
  await bug('CF-PRJ-19', {
    symptom: async () => {
      await expect(milestones.locator('.absent p')).toHaveText(
        'No milestone on this project is due or slipping this week. Give each milestone a date and the ones due or slipping show here.',
      );
      await milestones.getByRole('link', { name: 'Milestones', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/milestones$`));
      await expect(page.locator('main .empty b.es-h')).toHaveText('This page could not be found');
    },
    fixed: async () => {
      // the plan takes "hidden, or says the module is off"; the fix hides it. Asserted once a card that does not depend
      // on milestones is drawn, again after a reload, and on Today, which draws the same card
      await expect(card(page, 'Site this week')).toBeVisible();
      await expect(milestones).toHaveCount(0);
      await page.reload();
      await expect(card(page, 'Site this week')).toBeVisible();
      await expect(milestones).toHaveCount(0);
      await open(page, '/');
      await expect(card(page, 'Ordered against contract')).toBeVisible();
      await expect(card(page, 'Milestones this week')).toHaveCount(0);
      // Ordered against contract takes the row the milestones card left
      await expect(card(page, 'Ordered against contract')).toHaveClass(/\bc12\b/);
    },
  });
});

test('T-PROJ-073 · The project hero and its action', async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const vendor = await makeVendor(api(userOf(tenant, 'admin')), 'Sri Venkateshwara Plywood Traders', `${testId}:hero`);
  const order = await raiseOrder(apiAs('proc'), { vendorId: vendor.id, projectId: p.id, lines: [line('Commercial plywood, 18 mm', 25, '145000')] });
  await submitOrder(apiAs('proc'), order);
  const hero = expectStatus(await apiAs('manager').get<{ hero: { kind: string; count?: number } }>(`/api/v1/today/hero?projectId=${p.id}`), 200, 'hero');
  expect(hero.hero.kind).toBe('blocked-approvals');
  expect(hero.hero.count).toBe(1);

  const page = await as('manager');
  await open(page, `/projects/${p.id}`);
  const day = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date(`${await istToday()}T12:00:00+05:30`));
  const section = page.locator('main section.hero');
  await expect(section.locator('.eyebrow')).toHaveText(`${p.code} · ${day}`);
  await expect(section.locator('.a a')).toHaveText('Open all 1');
  await section.locator('.a a').click();
  await expect(page).toHaveURL(/\/approvals$/);
  await expect(page.locator('main').getByText(order.number).first()).toBeVisible();
});

test('T-PROJ-074 · Site this week reflects reports and issues', async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const site = apiAs('site');
  const today = await istToday();
  const dates = [addDays(today, -2), addDays(today, -1), today];
  for (const [i, reportDate] of dates.entries()) {
    expectStatus(
      await site.post('/api/v1/siteops/daily-reports', { projectId: p.id, reportDate, manpower: [{ floor: '7th floor', trade: 'Carpentry', headCount: 6 + i }] }),
      201,
      `daily report ${reportDate}`,
    );
  }
  // severities are `SITE_ISSUE_SEVERITIES`: minor, major, blocking
  expectStatus(await site.post('/api/v1/siteops/issues', { projectId: p.id, title: 'Exhaust duct clashes with sprinkler main', severity: 'blocking' }), 201, 'blocking issue');
  expectStatus(await site.post('/api/v1/siteops/issues', { projectId: p.id, title: 'Skirting short by 12 rft', severity: 'minor' }), 201, 'minor issue');
  const issues = expectStatus(await site.get<{ summary: { open: number; blocking: number } }>(`/api/v1/siteops/issues?projectId=${p.id}`), 200, 'issues');
  expect(issues.summary).toEqual({ open: 2, blocking: 1 });

  const page = await as('site');
  await open(page, `/projects/${p.id}`);
  const siteCard = card(page, 'Site this week');
  const weekday = (iso: string): string => new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(`${iso}T00:00:00+05:30`));
  await expect(siteCard.locator('figure.chart ol.x > li')).toHaveText(dates.map(weekday));
  await expect(siteCard.locator('figure.chart .chart-table thead th')).toHaveText(['On site, by day', 'On site']);
  await expect(siteCard.locator('p.issues-line')).toHaveText('2 open issues · 1 blocking: Exhaust duct clashes with sprinkler main');
});

/** A visible control's box is at least 24 px each way. */
async function tapSize(page: Page, name: string): Promise<void> {
  const el = page.locator('main header.pgh').getByRole(name === 'Raise an order' ? 'link' : 'button', { name, exact: true });
  await expect(el, name).toBeVisible();
  const box = await el.boundingBox();
  expect(box?.width ?? 0, name).toBeGreaterThanOrEqual(24);
  expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(24);
}

test('T-PROJ-089 · Overview at phone width', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('manager');
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, `/projects/${p.id}`);
  expect(await pageOverflowX(page)).toBe(0);
  // the manager's three tiles stack (this project's payables are Payments', which it does not hold): one column, each
  // below the last
  const tiles = page.locator('main section.card.tile');
  await expect(tiles).toHaveCount(3);
  const boxes = await tiles.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: Math.round(r.x), top: r.top, bottom: r.bottom })));
  for (let i = 1; i < boxes.length; i += 1) {
    expect(boxes[i]?.x, `tile ${String(i)}`).toBe(boxes[0]?.x);
    expect(boxes[i]?.top ?? 0, `tile ${String(i)}`).toBeGreaterThanOrEqual(boxes[i - 1]?.bottom ?? 0);
  }
  for (const name of ['Mark handed over', 'Close project', 'Raise an order']) await tapSize(page, name);
});

test('T-PROJ-091 · Overview at tablet width', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  // the director: the money chart needs Payments and Client billing (`money.ts`), which the manager does not both
  // hold. The Team card reads the team, which answers 404 to someone not on it (team.ts:59): put them on it
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, userOf(tenant, 'director')), 'Project manager');
  const page = await as('director');
  await page.setViewportSize({ width: 768, height: 1024 });
  await open(page, `/projects/${p.id}`);
  expect(await pageOverflowX(page)).toBe(0);
  for (const title of ['Team', 'Money in and out']) {
    const box = await card(page, title).boundingBox();
    expect(box, title).not.toBeNull();
    expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= 768, title).toBe(true);
  }
  await expect(card(page, 'Team').locator('ul.who-list > li b').first()).toHaveText(userOf(tenant, 'director'));
  await expect(card(page, 'Money in and out').locator('dl.cash-figs dt')).toHaveText(['Collected', 'Paid out', 'Net']);
});
