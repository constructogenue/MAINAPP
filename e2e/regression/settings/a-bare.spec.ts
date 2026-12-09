import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, alerts, card, formWith, ownTenantOnce, userOf } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET rows whose fixture is `bare`: a tenant of its own holding only the
 * provisioned administrator, with no invitation made or accepted. One tenant
 * per worker; the file runs in order, so the read-only first-run checks
 * (066, 105, 133) see it before the tax values are loaded (106, 107).
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('bare', ['admin']);
let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
});

test('T-SET-066 · L1 people: no outstanding invitations', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/people');
  const people = card(page, /^People — /);
  await expect(people.locator('h2.ct')).toHaveText('People — 1 active of 1');
  await expect(people.locator('tbody tr')).toHaveCount(1);
  await expect(people.locator('tbody tr')).toContainText(userOf(tenant, 'admin'));
  await expect(card(page, 'Outstanding invitations').locator('.empty b.es-h')).toHaveText('No outstanding invitations');
});

test('T-SET-105 · Tax: the review cannot be completed unanswered', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  await expect(page.getByRole('button', { name: 'Record the answers' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
  const res = await api(userOf(tenant, 'admin')).post('/api/v1/settings/tax-setup/complete', {});
  expect(res.status, res.text).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Answer both questions before completing the review.' });
  const done = await db.maybe(`SELECT review_completed_at FROM tenancy.tax_setup WHERE tenant_id = $1`, [tenant.id]);
  expect(done?.['review_completed_at'] ?? null).toBeNull();
});

test('T-SET-133 · L1 activity log: nothing recorded', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/audit');
  const log = card(page, /^Audit — /);
  const heading = (await log.locator('h2.ct').innerText()).trim();
  const m = /^Audit — (\d+) events?$/.exec(heading);
  expect(m, heading).not.toBeNull();
  const count = Number(await db.value(`SELECT count(*)::int FROM workflow.audit_events WHERE tenant_id = $1`, [tenant.id]));
  // Since RPT-E-3 setting a firm up is on its trail, as the plan row allows ("events from provisioning only"): its
  // administrator invited and joined, its modules switched, and that administrator's own sign-in, so the log is never
  // empty to the person who opens it. Nothing else has been done in it.
  const actions = (await db.many(`SELECT DISTINCT action FROM workflow.audit_events WHERE tenant_id = $1 ORDER BY 1`, [tenant.id])).map((r) => String(r['action']));
  expect(actions.filter((a) => !['invite.sent', 'invite.first_holder', 'invite.redeemed', 'module.switched', 'principal.signed_in'].includes(a)), 'events beyond setting the firm up').toEqual([]);
  expect(actions).toContain('principal.signed_in');
  expect(Number(m?.[1])).toBe(count);
  await expect(log.locator('.empty b.es-h')).toHaveCount(0);
  await expect(log.locator('ul.list.day li').first()).toContainText('principal signed in');
  await expect(alerts(page)).toHaveCount(0);
});

test('T-SET-106 · Tax: load the provisional values', { tag: ['@bug'] }, async ({ asUser }) => {
  const before = Number(await db.value(`SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1`, [tenant.id]));
  expect(before, 'the bare tenant starts with no rates').toBe(0);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  const form = formWith(card(page, 'Rates that apply to everyone'), 'Load the provisional values');
  await formHydrated(form);
  await form.getByRole('button', { name: 'Load the provisional values' }).click();
  // the rates table fills with Provisional pills, straight away and after a reload
  const pills = card(page, 'Rates that apply to everyone').locator('.taxrow .pill');
  await expect(pills.first()).toBeVisible();
  const rates = await db.one(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'provisional')::int AS provisional FROM finance.tax_rates WHERE tenant_id = $1`,
    [tenant.id],
  );
  const thresholds = Number(await db.value(`SELECT count(*)::int FROM finance.tds_thresholds WHERE tenant_id = $1`, [tenant.id]));
  expect(rates['provisional']).toBe(rates['n']);
  await expect(pills).toHaveCount(Number(rates['n']));
  expect(new Set(await pills.allInnerTexts())).toEqual(new Set(['Provisional']));
  const message = page.getByText(`Added ${String(rates['n'])} rates and ${String(thresholds)} thresholds, all provisional.`, { exact: true });
  await expectNotThrottled(page);
  await bug('CF-RG-06', {
    // the same revalidation that fills the table unmounts both Load forms (tax/page.tsx:116-123,
    // :247-253), and the message with them: the values are written once and nothing confirms it
    symptom: async () => {
      await expect(message).toHaveCount(0);
    },
    fixed: async () => {
      await expect(message).toHaveCount(1);
    },
  });
  await page.reload();
  await expect(pills).toHaveCount(Number(rates['n']));
  expect(new Set(await pills.allInnerTexts())).toEqual(new Set(['Provisional']));
  // written once: a second read of the counts after the reload is unchanged
  expect(Number(await db.value(`SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1`, [tenant.id]))).toBe(rates['n']);
});

test('T-SET-107 · Tax: loading again adds nothing', async ({ asUser }) => {
  const admin = api(userOf(tenant, 'admin'));
  // loaded once already (by T-SET-106, or here), so the next load is the "again"
  const first = await admin.post<{ ratesAdded: number; thresholdsAdded: number }>('/api/v1/settings/tax/statutory-values', {});
  expect([200, 201]).toContain(first.status);
  const counts = async () =>
    db.one(
      `SELECT (SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1) AS rates, (SELECT count(*)::int FROM finance.tds_thresholds WHERE tenant_id = $1) AS thresholds`,
      [tenant.id],
    );
  const before = await counts();
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  // once both lists hold rows, neither Load form is drawn: the plan's "otherwise through the API"
  await expect(page.getByRole('button', { name: 'Load the provisional values' })).toHaveCount(0);
  const again = await admin.post<{ ratesAdded: number; thresholdsAdded: number }>('/api/v1/settings/tax/statutory-values', {});
  expect([200, 201]).toContain(again.status);
  expect(again.body).toMatchObject({ ratesAdded: 0, thresholdsAdded: 0 });
  expect(await counts()).toEqual(before);
});
