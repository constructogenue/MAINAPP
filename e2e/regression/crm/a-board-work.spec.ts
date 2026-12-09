import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus, type Api } from '../support/api';
import { db } from '../support/db';
import { captureDownload, csvRecords } from '../support/files';
import { isoDate, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import {
  LEADS,
  PROVISION,
  STANDARD_TYPED,
  cardOf,
  cards,
  column,
  drawer,
  editForm,
  field,
  fillLead,
  leadNamed,
  leadRow,
  logActivity,
  lostLead,
  notice,
  open,
  openLead,
  openNewLead,
  ownLeadsTenant,
  roleId,
  rupees,
  userOf,
} from './_helpers-a';

/**
 * T-CRM-073, 075, 076, 077: the board's cards, its New lead, its kebab, and a
 * stage change made on the lead (`crm/board/page.tsx`, `crm/[leadId]`).
 *
 * Tenant: `ownLeadsTenant` (`_helpers-a.ts`), one tenant per worker shared by
 * a-detail, a-edit, a-stage and a-board-work, whose rows assert only on the
 * leads they create (or on a before/after figure read in the same test). It is
 * not the module's pool tenant because the lead page finds its lead inside
 * `listLeads?limit=200`, a window a shared tenant reused across runs would outgrow.
 * These rows add and move leads, so they are kept apart from the read-only board
 * rows (`a-board.spec.ts`, "one card each").
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownLeadsTenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function salesPage(asUser: (c: string) => Promise<Page>): Promise<{ tenant: Tenant; page: Page; sales: Api }> {
  const { tenant } = await tenantOf();
  const email = userOf(tenant, 'sales');
  return { tenant, page: await asUser(email), sales: api(email) };
}

interface ByStage {
  readonly stage: string;
  readonly count: number;
  readonly value: string;
}

async function byStage(sales: Api, stage: string): Promise<ByStage> {
  const list = expectStatus(await sales.get<{ totals: { byStage: ByStage[] } }>(`${LEADS}?limit=1`), 200, 'list leads');
  const s = list.totals.byStage.find((b) => b.stage === stage);
  if (s === undefined) throw new Error(`no byStage row for ${stage}`);
  return s;
}

test('T-CRM-073 · Card content: scope, owner, next step and overdue', async ({ asUser, testId }) => {
  const { tenant, page, sales } = await salesPage(asUser);
  const managerId = await roleId(tenant, 'manager');
  // the name the card should show, from the database: the people directory is `manage_users`'s (RPT-C-12), and the
  // card's name is the owner's display name, or their address where none was given
  const ownerName = String(await db.value(`SELECT coalesce(display_name, email) FROM identity.principals WHERE id = $1`, [managerId]));

  const owned = await openLead(sales, { clientName: uniqueName('Tarangini Biotech Private Limited', testId), ownerId: managerId, projectType: 'Office fit-out', city: 'Bengaluru' });
  // 2026-01-05 is far in the past (overdue); the "next" step is 60 days from today, never a fixed
  // date that would turn overdue (the board compares against the UTC day, so both stay far from today)
  const later = isoDate(60);
  await logActivity(sales, owned.id, { kind: 'call', summary: 'Spoke to the FM about phasing', occurredOn: isoDate(-1), nextFollowupOn: '2026-01-05', nextFollowupKind: 'call' });
  const other = await openLead(sales, { clientName: uniqueName('Jalatarang Foods Private Limited', testId), projectType: 'Factory canteen', city: 'Pune' });
  await logActivity(sales, other.id, { kind: 'meeting', summary: 'Layout review with the architect', occurredOn: isoDate(-1), nextFollowupOn: later, nextFollowupKind: 'meeting' });

  await open(page, '/crm/board');
  const one = cardOf(page, owned.clientName);
  await expect(one.locator('small')).toHaveText('Office fit-out · Bengaluru');
  await expect(one.locator('.who .avatar')).toHaveText(ownerName.slice(0, 1).toUpperCase());
  await expect(one.locator('.who')).toHaveText(`${ownerName.slice(0, 1).toUpperCase()}${ownerName} · overdue 2026-01-05`);
  const two = cardOf(page, other.clientName);
  await expect(two.locator('small')).toHaveText('Factory canteen · Pune');
  await expect(two.locator('.who .avatar')).toHaveCount(0);
  await expect(two.locator('.who')).toHaveText(`No owner · next ${later}`);
});

test('T-CRM-075 · New lead from the board lands in the right column', async ({ asUser, testId }) => {
  const { tenant, page, sales } = await salesPage(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const before = await byStage(sales, 'qualified');
  await open(page, '/crm/board');
  const d = await openNewLead(page);
  await fillLead(d, { clientName: client, ...STANDARD_TYPED, stage: 'qualified' });
  await d.getByRole('button', { name: 'Add to pipeline' }).click();
  await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
  await d.getByRole('button', { name: 'Close' }).click();
  await expect(drawer(page)).toHaveCount(0);

  const after = BigInt(before.value) + 450000000n;
  const qualified = column(page, 'Qualified');
  await expect(cards(qualified).filter({ has: page.locator('b', { hasText: client }) })).toHaveCount(1);
  await expect(qualified.locator('.kh > span.num')).toHaveText(rupees(after.toString()));
  await page.reload();
  await expect(cards(column(page, 'Qualified')).filter({ has: page.locator('b', { hasText: client }) })).toHaveCount(1);
  await expect(column(page, 'Qualified').locator('.kh > span.num')).toHaveText(rupees(after.toString()));

  expect((await leadNamed(tenant, client))['stage']).toBe('qualified');
  expect((await byStage(sales, 'qualified')).value).toBe(after.toString());
});

test('T-CRM-076 · Board kebab: Export and Refresh', async ({ asUser, testId }) => {
  const { tenant, sales } = await salesPage(asUser);
  // a closed lead, so "closed ones included" has something to include
  const closed = await openLead(sales, { clientName: uniqueName('Nilgiri Crest Bank Limited', testId), estimatedValue: '168000000' });
  await lostLead(sales, closed, 'Client deferred the fit-out to the next financial year.');
  await openLead(sales, { clientName: uniqueName('Sugandhi Perfumers Private Limited', testId), stage: 'qualified', estimatedValue: '120000000' });

  // exported by the administrator: exporting needs `export_data` (RPT-C-27), which sales does not hold
  const exporter = await asUser(userOf(tenant, 'admin'));
  await open(exporter, '/crm/board');
  const kebab = exporter.locator('main header.pgh details.kebab-wrap');
  await kebab.locator('> summary').click();
  const file = await captureDownload(exporter, async () => {
    await kebab.getByRole('menuitem', { name: 'Export' }).click();
  });
  expect(file.suggestedName).toMatch(/^leads-\d{4}-\d{2}-\d{2}\.csv$/);
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(['Client', 'Stage', 'Estimated value', 'Probability %', 'Next step on', 'Next step', 'Closed on']);
  const dbNames = (await db.many(`SELECT client_name FROM projects.leads WHERE tenant_id = $1`, [tenant.id])).map((r) => String(r['client_name']));
  expect(records).toHaveLength(dbNames.length);
  expect(records.map((r) => r['Client']).sort()).toEqual([...dbNames].sort());
  expect(records.filter((r) => r['Client'] === closed.clientName)).toHaveLength(1);

  // opened with a stray query, so landing on the bare /crm/board proves Refresh navigated
  await open(exporter, '/crm/board?probe=1');
  await kebab.locator('> summary').click();
  await kebab.getByRole('menuitem', { name: 'Refresh' }).click();
  await expect(exporter).toHaveURL(/\/crm\/board$/);
  await expect(exporter.locator('main .kanban .kcol')).toHaveCount(4);
});

test('T-CRM-077 · A stage changed on the lead moves its card', async ({ asUser, testId }) => {
  const { page, sales } = await salesPage(asUser);
  const lead = await openLead(sales, { clientName: uniqueName('Kanchanjunga Textiles Private Limited', testId), stage: 'lead', estimatedValue: '230000000' });
  await open(page, '/crm/board');
  await expect(cards(column(page, 'New')).filter({ has: page.locator('b', { hasText: lead.clientName }) })).toHaveCount(1);

  await open(page, `/crm/${lead.id}`);
  const form = editForm(page);
  await field(form, 'stage').selectOption('proposal_shared');
  await form.getByRole('button', { name: 'Save lead' }).click();
  await expect(notice(form)).toHaveText('Saved.');
  expect((await leadRow(lead.id))['stage']).toBe('proposal_shared');

  await open(page, '/crm/board');
  await expect(cards(column(page, 'Proposal sent')).filter({ has: page.locator('b', { hasText: lead.clientName }) })).toHaveCount(1);
  await expect(cards(column(page, 'New')).filter({ has: page.locator('b', { hasText: lead.clientName }) })).toHaveCount(0);
  await page.reload();
  await expect(cards(column(page, 'Proposal sent')).filter({ has: page.locator('b', { hasText: lead.clientName }) })).toHaveCount(1);
  await expect(cards(column(page, 'New')).filter({ has: page.locator('b', { hasText: lead.clientName }) })).toHaveCount(0);
});
