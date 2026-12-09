import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db, sqlFixture } from '../support/db';
import { isoDate } from '../support/ids';
import {
  CO01,
  CO03,
  CO02,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  approveButton,
  asClient,
  card,
  clientLogin,
  CP,
  coCount,
  decidedRow,
  declineButton,
  expectDecidedDay,
  makeProject,
  open,
  pagerText,
  projectUrl,
  raiseCO,
  staff,
  staffDecide,
  waitingCO,
  type PortalVariation,
} from './_helpers';

/** T-CP-010 to 016: Variations (`/projects/[id]/variations`, SCR-007, CTL-336, CTL-337 as drawn). */

const ELIZABETH = 'elizabeth.kuriakose@anuvanshik-lifesciences.example';
/** The portal prints `decidedAt.slice(0, 10)`, the UTC day, where India's day is meant: CF-RG-77. */
const UTC_DAY_BUG = 'CF-RG-77';

test('T-CP-010 · Variations renders both lists and hides drafts', { tag: ['@bug'] }, async ({ asUser }) => {
  // the seeded tenant is named, so another tenant's ANU-01 can never be read
  const anu = await db.one(
    `SELECT p.id::text AS id, p.tenant_id::text AS tenant_id FROM projects.projects p JOIN tenancy.tenants t ON t.id = p.tenant_id
      WHERE t.slug = 'bhitarang-interiors' AND p.code = 'ANU-01'`,
  );
  const id = String(anu['id']);
  const cos = await db.many(
    `SELECT id::text AS id, number, title, state, cost_impact::text AS cost, version
       FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 ORDER BY number`,
    [anu['tenant_id'], id],
  );
  expect(cos.map((r) => [r['number'], r['state'], r['cost']])).toEqual([
    ['CO-01', 'client_approved', '-1850000'],
    ['CO-02', 'draft', '0'],
    ['CO-03', 'pending_client', '4720000'],
  ]);
  const co01 = cos[0];
  if (co01 === undefined) throw new Error('ANU-01 has no CO-01');
  const co03 = cos[2];
  const page = await asUser(ELIZABETH, 'client-portal');
  await open(page, projectUrl(id, 'variations'));
  await expect(page.getByRole('heading', { level: 1, name: 'Variations' })).toBeVisible();
  await expect(page.locator('.pgh .ps')).toHaveText('1 awaiting your signature · 2 in total');
  const c = card(page, 'CO-03');
  await expect(c).toHaveCount(1);
  await expect(c.locator('.vh b')).toHaveText(`CO-03 — ${String(co03?.['title'])}`);
  await expect(c.locator('.pill')).toHaveText('Waiting for you');
  await expect(c.locator('div.num span.num')).toHaveText('₹47,200.00');
  await expect(c.locator('div.num small')).toHaveText('added to your contract value');
  await expect(c.getByText('Your name, as on the agreement')).toBeVisible();
  await expect(approveButton(c, 'CO-03')).toBeVisible();
  await expect(declineButton(c)).toBeVisible();
  await expect(c.getByText('A decision is final — it goes straight into the contract value.')).toBeVisible();
  const row = decidedRow(page, 'CO-01');
  await expect(row).toHaveCount(1);
  await expect(row.locator('td.num')).toHaveText('-₹18,500.00');
  await expect(row.locator('.pill')).toHaveText('You signed off');
  // the UTC day while CF-RG-77 is open, India's once it is fixed; equal for a seed decided between 05:30 and 24:00 IST
  await expectDecidedDay(page, String(anu['tenant_id']), String(co01['id']), 'CO-01');
  await expect(page.getByText('A variation is decided once', { exact: true })).toBeVisible();
  // no CO-02 anywhere
  expect(await page.locator('body').innerText()).not.toContain('CO-02');
  expect(await page.locator('body').innerText()).not.toContain(String(cos[1]?.['title']));
  // three rows in the database, two over the API
  const items = (await asClient(ELIZABETH).get<{ items: PortalVariation[] }>(`${CP}/projects/${id}/variations`)).body.items;
  expect(items.map((i) => i.number).sort()).toEqual(['CO-01', 'CO-03']);
});

test('T-CP-012 · A credit variation reads as a credit', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const co = await waitingCO(staff(tenant, 'admin'), pa.id, { number: 'CO-05', title: 'Omit carpet tiles, pantry', costImpact: '-2500000' });
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'variations'));
  const c = card(page, 'CO-05');
  await expect(c).toHaveCount(1);
  // the product prints an ASCII hyphen for a credit; the plan writes U+2212
  await expect(c.locator('div.num span.num')).toHaveText('-₹25,000.00');
  await expect(c.locator('div.num small')).toHaveText('a credit — your contract value goes down by this');
  const items = (await asClient(ca.email).get<{ items: PortalVariation[] }>(`${CP}/projects/${pa.id}/variations`)).body.items;
  expect(items.find((i) => i.id === co.id)?.costImpact).toBe('-2500000');
});

test('T-CP-013 · Decided labels and tones', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  // recorded by the director, who holds `record_client_decision`; the approval with its signed copy, attached by site (RPT-C-28)
  const director = staff(tenant, 'director');
  const co06 = await staffDecide(director, await waitingCO(admin, pa.id, { number: 'CO-06', title: 'Extra pass box', costImpact: '6250000' }), 'reject', 'By email, 28/09/2026');
  const co01 = await staffDecide(director, await waitingCO(admin, pa.id, CO01), 'approve', 'By email, 29/09/2026', staff(tenant, 'site'));
  expect([co06.state, co01.state]).toEqual(['client_rejected', 'client_approved']);
  // Plant the decision times: CO-06 at 12:00 UTC (the same day in India), CO-01 at 20:00 UTC (01:30 IST the next day), both in the past.
  const sameDay = isoDate(-3);
  const eveningUtc = isoDate(-4);
  const eveningIst = isoDate(-3);
  await sqlFixture('a decision time the staff route cannot backdate (planted so the UTC day and the IST day differ)', tenant.id, `UPDATE projects.change_orders SET decided_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3`, [`${sameDay}T12:00:00Z`, co06.id]);
  await sqlFixture('a decision time the staff route cannot backdate (the second plant)', tenant.id, `UPDATE projects.change_orders SET decided_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3`, [`${eveningUtc}T20:00:00Z`, co01.id]);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'variations'));
  const r6 = decidedRow(page, 'CO-06');
  const r1 = decidedRow(page, 'CO-01');
  await expect(r6.locator('.pill')).toHaveText('You declined');
  await expect(r6.locator('.pill')).toHaveAttribute('class', 'pill');
  await expect(r1.locator('.pill')).toHaveText('You signed off');
  await expect(r1.locator('.pill')).toHaveAttribute('class', 'pill ok');
  await expect(r6.locator('td').last()).toHaveText(sameDay);
  // no red anywhere on this screen
  await expect(page.locator('.pill.bad, .notice.bad')).toHaveCount(0);
  expect(await pagerText(page)).toBe('All 2 decided');
  await bug(UTC_DAY_BUG, {
    symptom: async () => expect(await r1.locator('td').last().innerText()).toBe(eveningUtc),
    fixed: async () => expect(await r1.locator('td').last().innerText()).toBe(eveningIst),
  });
});

test('T-CP-014 · L1: no variations', async ({ tenant, asUser, testId }) => {
  const pc = await makeProject(tenant, testId, { original: null });
  const cm = await clientLogin(tenant, [pc], testId, { local: 'procurement' });
  const page = await asUser(cm.email, 'client-portal');
  await open(page, projectUrl(pc.id, 'variations'));
  await expect(page.locator('.pgh .ps')).toHaveText('0 awaiting your signature · 0 in total');
  await expect(page.getByText('Nothing needs your signature', { exact: true })).toBeVisible();
  await expect(page.getByText('Nothing decided yet', { exact: true })).toBeVisible();
  expect(await coCount(tenant.id, pc.id)).toBe(0);
});

test('T-CP-015 · L6: a variation sent by staff appears under sign-off', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  await waitingCO(admin, pa.id, CO03);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id, 'variations'));
  await expect(page.locator('.pgh .ps')).toHaveText('1 awaiting your signature · 1 in total');
  const co07 = await waitingCO(admin, pa.id, { number: 'CO-07', title: 'Additional scope, cleanroom pass box', costImpact: '38500000' });
  expect((await db.one(`SELECT state FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, co07.id]))['state']).toBe('pending_client');
  await page.reload();
  await expect(page.locator('.pgh .ps')).toHaveText('2 awaiting your signature · 2 in total');
  const c = card(page, 'CO-07');
  await expect(c.locator('.vh b')).toHaveText('CO-07 — Additional scope, cleanroom pass box');
  await expect(c.locator('div.num span.num')).toHaveText('₹3,85,000.00');
  // a draft raised afterwards stays out
  await raiseCO(admin, pa.id, CO02);
  await page.reload();
  await expect(page.locator('.pgh .ps')).toHaveText('2 awaiting your signature · 2 in total');
  // read once the reloaded page has replaced its loading view, or the absence is the skeleton's
  await expect(page.locator('[aria-busy="true"]:visible'), 'the page, not its loading view').toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toContain('CO-02');
});

test('T-CP-016 · L7: variations with the API unreachable', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal', { dead: true });
  await open(page, projectUrl(pa.id, 'variations'));
  await expect(page.getByText(UNREACHABLE_TITLE)).toBeVisible();
  await expect(page.getByText(UNREACHABLE_BODY)).toBeVisible();
  await expect(page.getByText('Nothing needs your signature')).toHaveCount(0);
});
