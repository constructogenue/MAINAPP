import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import {
  BHITARANG_ADMIN,
  ERROR_PAGE,
  LEADS,
  STAGE_LABEL,
  UNREACHABLE,
  UNREACHABLE_BODY,
  cardOf,
  emptyState,
  expectNoCrash,
  fact,
  h1,
  headerPill,
  listTitle,
  mainNav,
  open,
  optionsOf,
  pageSub,
  rows,
  rupees,
  section,
  stageCells,
  PROVISION,
  openLead,
  ownTenant,
  userOf,
  wonLead,
  type LeadWire,
  type Stage,
} from './_helpers-a';
import { makeProject } from './_helpers-b';

/**
 * T-CRM pages that only READ: the seeded Bhitarang tenant (read-only, plan/20
 * "Shared fixtures") as its administrator, and the dead-API copy of the staff
 * app (plan §6). Nothing here writes, so the tests run in parallel.
 *
 * Expectations are read from the API and the database at run time, never typed
 * in from memory: the seed is fixed, but the figures it yields (the quarter, the
 * weighted total) depend on the day the suite runs.
 */

interface Pipeline {
  readonly items: LeadWire[];
  readonly count: number;
  readonly totals: {
    readonly openCount: number;
    readonly total: string;
    readonly weightedByStage: string;
    readonly byStage: Array<{ stage: string; count: number; value: string }>;
    readonly wonThisQuarter: { count: number; value: string; since: string };
  };
}

const RAW = ['lead', 'qualified', 'proposal_shared', 'negotiation', 'won', 'unqualified', 'rejected'];

async function bhitarangId(): Promise<string> {
  return String(await db.value(`SELECT id::text FROM tenancy.tenants WHERE slug = 'bhitarang-interiors'`));
}

async function seededPipeline(): Promise<Pipeline> {
  return expectStatus(await api(BHITARANG_ADMIN).get<Pipeline>(`${LEADS}?limit=200&sort=value:desc`), 200, 'list Bhitarang leads');
}

async function seededLead(clientName: string): Promise<string> {
  return String(
    await db.value(`SELECT id::text FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [await bhitarangId(), clientName]),
  );
}

/** The page-level unreachable state, the shell around it intact. */
async function expectUnreachable(page: Page): Promise<void> {
  await expect(emptyState(page).locator('.es-h')).toHaveText(UNREACHABLE);
  await expect(emptyState(page).locator('p').first()).toHaveText(UNREACHABLE_BODY);
  await expect(page.getByText('No leads yet', { exact: true })).toHaveCount(0);
  // the shell survives: the frame is drawn around the state. Its sidebar is built from
  // the caller's entitlements, an API read, so with the API down it is drawn empty
  // (the `nav` element, no entries) rather than taking the page down.
  await expect(page.locator('header.topbar')).toBeVisible();
  await expect(mainNav(page)).toHaveCount(1);
  await expectNoCrash(page);
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
}

test('T-CRM-001 · Leads list renders the seeded pipeline', async ({ asUser }) => {
  const p = await seededPipeline();
  const inDb = Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1`, [await bhitarangId()]));
  // the seed's nine leads, as the API reads them
  expect([p.count, inDb, p.items.length]).toEqual([9, 9, 9]);

  const page = await asUser(BHITARANG_ADMIN);
  await open(page, '/crm');
  await expect(listTitle(page)).toHaveText('All leads');
  await expect(pageSub(page)).toHaveText(
    `${rupees(p.totals.total)} in the pipeline · ${String(p.totals.openCount)} open · ${String(p.totals.wonThisQuarter.count)} won this quarter`,
  );
  await expect(page.locator('main .stat .l')).toHaveText(['Pipeline, weighted by stage', 'Won this quarter', 'Next site visit']);
  await expect(rows(page)).toHaveCount(p.count);
  // the default order is the server's `value:desc`, the order the API answered in
  await expect(stageCells(page)).toHaveText(p.items.map((l) => STAGE_LABEL[l.stage]));
  for (const raw of RAW) await expect(stageCells(page).filter({ hasText: new RegExp(`^${raw}$`) })).toHaveCount(0);
  // Value: lakh grouping, exact to the paisa (₹x,xx,xxx.xx)
  await expect(rows(page).locator('td.num')).toHaveText(p.items.map((l) => rupees(l.estimatedValue)));
  // and one figure read off the seed itself, not through the formatter: the largest lead,
  // Sankhyamani at 76,600,000 paise, and seven open leads (two New, two Qualified, two
  // Proposal sent, one Negotiating)
  await expect(rows(page).first().locator('td[data-p="1"] a[href^="/crm/"]')).toHaveText('Sankhyamani Analytics Private Limited');
  await expect(rows(page).first().locator('td.num')).toHaveText('₹7,66,000.00');
  expect(p.totals.openCount).toBe(7);
});

test('T-CRM-006 · E5/L7 page: the dead-API instance shows unreachable, never "No leads yet"', async ({ asUser }) => {
  const page = await asUser(BHITARANG_ADMIN, 'web', { dead: true });
  await page.goto('/crm');
  await expectUnreachable(page);
  await expect(page.locator('main table[aria-label="Leads"]')).toHaveCount(0);
});

test('T-CRM-067 · Pipeline board renders the seeded open stages', async ({ asUser }) => {
  const p = await seededPipeline();
  const page = await asUser(BHITARANG_ADMIN);
  await open(page, '/crm/board');
  await expect(h1(page)).toHaveText('Pipeline');
  await expect(page.locator('main .kanban .kcol .kh > span:first-child')).toHaveText(['New', 'Qualified', 'Proposal sent', 'Negotiating']);
  const open4: Stage[] = ['lead', 'qualified', 'proposal_shared', 'negotiation'];
  const heads = open4.map((stage) => {
    const s = p.totals.byStage.find((b) => b.stage === stage);
    if (s === undefined) throw new Error(`totals.byStage has no ${stage}`);
    return s.count === 0 ? '—' : rupees(s.value);
  });
  await expect(page.locator('main .kanban .kcol .kh > span.num')).toHaveText(heads);
  // the closed leads sit on no column
  await expect(cardOf(page, 'Krayashala Stores Private Limited')).toHaveCount(0);
  await expect(cardOf(page, 'Nilgiri Crest Bank Limited')).toHaveCount(0);
  // one card per open lead
  await expect(page.locator('main a.kcard')).toHaveCount(p.items.filter((l) => open4.includes(l.stage)).length);
  // a card: client, scope, value, owner and next step
  const card = cardOf(page, 'Sankhyamani Analytics Private Limited');
  await expect(card).toHaveCount(1);
  await expect(card.locator('small')).toHaveText('Workplace refresh · Mumbai');
  await expect(card.locator('> span.num')).toHaveText('₹7,66,000.00');
  await expect(card.locator('span.who')).toHaveText('No owner · no next step');
  await expect(card.locator('.avatar')).toHaveCount(0);
});

test('T-CRM-078 · Board with the API down', async ({ asUser }) => {
  const page = await asUser(BHITARANG_ADMIN, 'web', { dead: true });
  await page.goto('/crm/board');
  await expectUnreachable(page);
  await expect(page.locator('main .kanban')).toHaveCount(0);
});

test('T-CRM-080 · Lead page: a seeded Lost lead', async ({ asUser }) => {
  const id = await seededLead('Nilgiri Crest Bank Limited');
  const page = await asUser(BHITARANG_ADMIN);
  await open(page, '/crm');
  await page.getByRole('link', { name: 'Nilgiri Crest Bank Limited', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/crm/${id}$`));
  await expect(h1(page)).toHaveText('Nilgiri Crest Bank Limited');
  await expect(headerPill(page)).toHaveText('Lost');
  const reason = page.locator('main .notice[role="note"]').filter({ has: page.locator('strong.t', { hasText: /^Lost$/ }) });
  await expect(reason).toHaveCount(1);
  await expect(reason.locator('p')).toHaveText('Client deferred the fitout to the next financial year.');
  await expect(fact(page, 'Value')).toHaveText('₹1,68,000.00');
  await expect(fact(page, 'Scope')).toHaveText('Retail rollout, Bengaluru');
  await expect(fact(page, 'Owner')).toHaveText('No owner');
  await expect(fact(page, 'Next step')).toHaveText('None scheduled');
  await expect(section(page, 'Close as lost')).toHaveCount(0);
  await expect(section(page, 'Edit lead').locator('form [name="clientName"]')).toHaveValue('Nilgiri Crest Bank Limited');
  await expect(section(page, 'Edit lead').getByRole('button', { name: 'Save lead' })).toBeVisible();
  await expect(section(page, 'Edit lead').getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  // a lost lead cannot be handed over, so it is not offered (CF-CRM-03: drawn, it was refused)
  await expect(page.locator('main header.pgh').getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
});

// The seed hands its Won lead over now (RPT-D-23), so a Won lead with no project is a legacy row: planted in a tenant of this
// test's own, beside the one project it can be attached to, and never in the shared seeded tenant the other rows here read.
const legacyWon = ownTenant('legacy won', ['admin'], async (tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  const lead = await openLead(admin, { clientName: 'Krayashala Stores Private Limited', stage: 'negotiation', estimatedValue: '118000000' });
  await wonLead(admin, lead);
  const project = await makeProject(admin, 'T-CRM-082', 'KRA');
  return { leadId: lead.id, project };
});

test('T-CRM-082 · Lead page: a legacy Won lead that was never converted (planted)', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await legacyWon();
  const id = data.leadId;
  expect(await db.one(`SELECT stage, converted_project_id::text AS converted FROM projects.leads WHERE id = $1`, [id])).toEqual({ stage: 'won', converted: null });
  const projects = expectStatus(
    await api(userOf(tenant, 'admin')).get<{ items: Array<{ code: string; name: string }> }>('/api/v1/projects?limit=200'),
    200,
    'list the tenant projects',
  );
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/crm/${id}`);
  await expect(h1(page)).toHaveText('Krayashala Stores Private Limited');
  await expect(headerPill(page)).toHaveText('Won');
  // the server hands over a lead still open, not one already marked Won (CF-CRM-03: drawn, it was refused)
  await expect(page.locator('main header.pgh').getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
  const edit = section(page, 'Edit lead');
  await expect(edit.locator('h3')).toHaveText('Attach to the project it became');
  const attach = edit.locator('form').filter({ has: page.locator('[name="projectId"]') });
  await expect(attach).toHaveCount(1);
  expect(await optionsOf(attach.locator('select[name="projectId"]'))).toEqual([
    ['', 'Choose…'],
    ...projects.items.map((p) => [expect.any(String), `${p.code} — ${p.name}`]),
  ]);
  // the one project the test made, as "CODE — name"
  expect(projects.items.map((p) => p.code)).toEqual([data.project.code]);
});

test('T-CRM-085 · Lead page with the API down', async ({ asUser }) => {
  const id = await seededLead('Sankhyamani Analytics Private Limited');
  const page = await asUser(BHITARANG_ADMIN, 'web', { dead: true });
  await page.goto(`/crm/${id}`);
  await expectUnreachable(page);
  await expect(page.locator('main header.pgh')).toHaveCount(0);
});
