import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { isoDate } from '../support/ids';
import {
  LEADS,
  PROVISION,
  field,
  leadRow,
  notice,
  open,
  openLead,
  ownTenant,
  pageSub,
  section,
  stat,
  userOf,
  type LeadWire,
} from './_helpers-a';

/**
 * T-CRM-007, 008: the header totals and the three stats on Leads.
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), holding exactly
 * the four leads the plan names, since every figure here is tenant-wide. Run in
 * order on one worker.
 */

test.describe.configure({ mode: 'default' });

const SEED: ReadonlyArray<readonly [string, LeadWire['stage'], string]> = [
  ['Tarangini Biotech Private Limited', 'lead', '100000000'],
  ['Jalatarang Foods Private Limited', 'qualified', '200000000'],
  ['Kanchanjunga Textiles Private Limited', 'proposal_shared', '100000000'],
  ['Mahasagar Ports Limited', 'negotiation', '100000000'],
];

const tenantOf = ownTenant('totals', ['admin', 'sales'], async (tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  const made: LeadWire[] = [];
  for (const [clientName, stage, estimatedValue] of SEED) made.push(await openLead(sales, { clientName, stage, estimatedValue, probabilityPct: 30 }));
  return made;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

interface Totals {
  readonly openCount: number;
  readonly total: string;
  readonly weightedByStage: string;
  readonly wonThisQuarter: { count: number };
  readonly nextSiteVisit: { leadId: string; clientName: string; on: string } | null;
}

test('T-CRM-007 · Header totals and the weighted stat come from the server', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const totals = expectStatus(await api(userOf(tenant, 'sales')).get<{ totals: Totals }>(`${LEADS}?limit=50`), 200, 'list leads').totals;
  // 10% of ₹10L + 25% of ₹20L + 40% of ₹10L + 70% of ₹10L = ₹17L
  expect([totals.weightedByStage, totals.total, totals.openCount]).toEqual(['170000000', '500000000', 4]);
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  const weighted = stat(page, 'Pipeline, weighted by stage');
  await expect(weighted.locator('.v')).toHaveText('₹17,00,000.00');
  await expect(weighted.locator('.d')).toHaveText('₹50,00,000.00 unweighted · lead 10% to negotiation 70%');
  await expect(pageSub(page)).toHaveText('₹50,00,000.00 in the pipeline · 4 open · 0 won this quarter');
});

test('T-CRM-008 · Stat: Next site visit link', async ({ asUser }) => {
  const { tenant, data } = await tenantOf();
  const lead = data[0];
  if (lead === undefined) throw new Error('the seed made no lead');
  // the stat shows only a visit today or later, so the date is a week ahead of today,
  // never a fixed date that would fall into the past
  const on = isoDate(7);
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  const visit = stat(page, 'Next site visit');
  await expect(visit.locator('.v')).toHaveText('None booked');
  await expect(visit.locator('.n')).toHaveText('no open lead has a site visit scheduled');

  await open(page, `/crm/${lead.id}`);
  // the lead page has two activity forms with the same field names: the one that submits "Log it"
  const form = section(page, 'What has happened').locator('form').filter({ has: page.getByRole('button', { name: 'Log it' }) });
  await expect(form).toHaveCount(1);
  await field(form, 'kind').selectOption('call');
  await field(form, 'summary').fill('Called the facilities manager to fix the walk-through');
  await field(form, 'nextFollowupOn').fill(on);
  await field(form, 'nextFollowupKind').selectOption('site_visit');
  await form.getByRole('button', { name: 'Log it' }).click();
  await expect(notice(form)).toHaveText(`Logged, and the next step is set for ${on}.`);
  const row = await leadRow(lead.id);
  expect([row['next_followup_on'], row['next_followup_kind']]).toEqual([on, 'site_visit']);

  await open(page, '/crm');
  await expect(visit.locator('.v')).toHaveText(on);
  const link = visit.locator('.n').getByRole('link', { name: 'Tarangini Biotech Private Limited', exact: true });
  await expect(link).toHaveAttribute('href', `/crm/${lead.id}`);
  await page.reload();
  await expect(visit.locator('.v')).toHaveText(on);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
});
