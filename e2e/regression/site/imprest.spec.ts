import type { Locator, Page } from '@playwright/test';
import { API_ROUTES } from '../../../packages/contracts/src/api/routes';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { captureDownload, csvRecords } from '../support/files';
import { formHydrated } from '../support/hydration';
import { exportNameToken, idemKey, todayIST } from '../support/ids';
import { L2, approvedOrder, makeVendor } from '../orders/_helpers';
import { isOpen } from '../support/known-bugs';
import { card } from '../projects/_helpers';
import {
  PROVISION,
  PURPOSE,
  SITEOPS,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  controlsOf,
  expectApiNotThrottled,
  expectCrashPage,
  expectDecimalPointRefusal,
  expectFieldRefused,
  zeroRolePage,
  zeroWritesToday,
  expectForbidden,
  expectFormForbidden,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  formHaving,
  settled,
  goesTo,
  holdActions,
  imp,
  imprestRow,
  imprestsOf,
  ledgerCell,
  ledgerRow,
  makeProject,
  measure,
  open,
  padTo,
  press,
  principalId,
  refusalOf,
  section,
  siteTenant,
  simplePager,
  submit,
  successOf,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-051…078 (less 059's money half and 075's measurements, noted below): site cash on `/site-controls`.
 *
 * Plan deviations written once:
 * - A cell with no figure prints the dash "—" (`Money` of a null), not a blank: Sanctioned and Reconciled read "—" until set.
 * - The Sanction form's answer ("Sanctioned.") is the answer of a form that the row replaces with the Reconcile form, and
 *   the Reconcile form's ("Reconciled.") likewise by "closed". Each is asserted straight after the answer where the plan
 *   asks for it; what the run shows is reported.
 * - T-SITE-059: the chains' other two subjects (a bill payment, a variation) need the whole money module or a BOQ to be
 *   driven; this module drives the imprest and one approved purchase order (so the history holds a row of another kind to be
 *   told apart from), and reads the chain list.
 * - T-SITE-077: the ledger and the sheet page at the fixed 50, so the test makes 51 of each.
 * - T-SITE-072: the replay's status is whatever the first call answered, read from it.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('imprest', ['admin', 'site', 'engineer', 'finance', 'sales', 'manager', 'proc', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

interface Prj {
  id: string;
  code: string;
  name: string;
}

const REQUEST = 'Request';
const SANCTION = 'Sanction';
const RECONCILE = 'Reconcile';
const REFUSED_OVER = 'a reconciliation cannot exceed the sanctioned amount';

async function openControls(page: Page, p: Prj): Promise<void> {
  await open(page, controlsOf(p.id));
  await formHydrated(requestForm(page).getByRole('button', { name: REQUEST, exact: true }));
}

const requestForm = (page: Page): Locator => formHaving(page, '#amountRequested');

async function request(page: Page, amount: string, purpose: string, opts: { crashes?: boolean } = {}): Promise<Locator> {
  const form = requestForm(page);
  await form.locator('#amountRequested').fill(amount);
  await form.locator('#purpose').fill(purpose);
  await submit(page, form, REQUEST, opts);
  return form;
}

const money = (n: string): string => `₹${n}`;

/**
 * "Sanctioned." and "Reconciled." are the answers of a form the row then replaces (Sanction by Reconcile, Reconcile by
 * "closed"), so the message unmounts with it: the CF-RG-23 mechanism, on a screen that entry does not list. The ledger is
 * waited on first, so the message is not looked for before the page has moved on.
 */
async function expectConfirmation(page: Page, moved: Locator, pill: string, message: string): Promise<void> {
  await expect(moved).toHaveText(pill);
  await bugOnPage(page, 'CF-RG-23', {
    symptom: async () => {
      await expect(page.getByText(message, { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(message, { exact: true })).toBeVisible();
    },
  });
}

const statusPill = (page: Page, purpose: string): Locator => ledgerCell(ledgerRow(page, purpose), 'Status').locator('.pill');

test('T-SITE-051 · Request imprest', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const form = await request(page, '40000', PURPOSE);
  await expect(successOf(form)).toHaveText('Requested.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const row = ledgerRow(page, PURPOSE);
    await expect(row).toHaveCount(1);
    await expect(ledgerCell(row, 'Status').locator('.pill')).toHaveText('Waiting for approval');
    await expect(ledgerCell(row, 'Requested')).toHaveText(money('40,000.00'));
    await expect(ledgerCell(row, 'Sanctioned')).toHaveText('—');
    await expect(ledgerCell(row, 'Reconciled')).toHaveText('—');
    // site holds no `approve_payment` (RPT-B-1's grant) and may not sanction its own request (RPT-C-6): no Sanction form
    await expect(row.getByRole('button', { name: SANCTION, exact: true })).toHaveCount(0);
    await expect(ledgerCell(row, 'Action')).toHaveText('waiting for sanction');
  }
  const stored = await imprestsOf(t, prj.id);
  expect(stored.map((i) => [i.purpose, i.requested, i.status, i.version, i.sanctioned, i.reconciled])).toEqual([[PURPOSE, '4000000', 'requested', 1, null, null]]);
  expect(stored[0]?.requestedBy).toBe(await principalId(t, userOf(t, 'site')));
  await expectNotThrottled(page);
});

test('T-SITE-052 · Sanction less than was asked', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  const row = ledgerRow(page, PURPOSE);
  const form = row.locator('form');
  await formHydrated(form.getByRole('button', { name: SANCTION, exact: true }));
  await expect(form.locator('input[name="amountSanctioned"]')).toHaveValue('40,000.00');
  await form.locator('input[name="amountSanctioned"]').fill('35000');
  await press(page, form.getByRole('button', { name: SANCTION, exact: true }));
  await expectConfirmation(page, statusPill(page, PURPOSE), 'Sanctioned', 'Sanctioned.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Status').locator('.pill')).toHaveText('Sanctioned');
    await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Sanctioned')).toHaveText(money('35,000.00'));
    await expect(ledgerRow(page, PURPOSE).getByRole('button', { name: RECONCILE, exact: true })).toBeVisible();
  }
  const stored = await imprestRow(t, made.id);
  expect([stored.status, stored.sanctioned, stored.version]).toEqual(['sanctioned', '3500000', 2]);
  expect(stored.sanctionedBy).toBe(await principalId(t, userOf(t, 'finance')));
  await expectNotThrottled(page);
});

test('T-SITE-053 · The prefilled amount goes back exactly', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: SANCTION, exact: true }));
  await press(page, form.getByRole('button', { name: SANCTION, exact: true }));
  await expectConfirmation(page, statusPill(page, PURPOSE), 'Sanctioned', 'Sanctioned.');
  expect((await imprestRow(t, made.id)).sanctioned).toBe('4000000');
  await page.reload();
  await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Sanctioned')).toHaveText(money('40,000.00'));
  await expectNotThrottled(page);
});

test('T-SITE-054 · Reconcile against what was spent', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'sanctioned');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: RECONCILE, exact: true }));
  await form.locator('input[name="amountReconciled"]').fill('34450.50');
  await press(page, form.getByRole('button', { name: RECONCILE, exact: true }));
  await expectConfirmation(page, statusPill(page, PURPOSE), 'Reconciled', 'Reconciled.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const row = ledgerRow(page, PURPOSE);
    await expect(ledgerCell(row, 'Status').locator('.pill')).toHaveText('Reconciled');
    await expect(ledgerCell(row, 'Action')).toHaveText('closed');
    await expect(ledgerCell(row, 'Reconciled')).toHaveText(money('34,450.50'));
  }
  const stored = await imprestRow(t, made.id);
  expect([stored.status, stored.reconciled, stored.version]).toEqual(['reconciled', '3445050', 3]);
  expect(stored.reconciledBy).toBe(await principalId(t, userOf(t, 'site')));
  await expectNotThrottled(page);
});

test('T-SITE-055 · E3: a reconciliation above the sanction is refused; exactly the sanction is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const first = await imp(t, prj.id, 'sanctioned', { purpose: 'First advance' });
  const second = await imp(t, prj.id, 'sanctioned', { purpose: 'Second advance' });
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const formOne = ledgerRow(page, 'First advance').locator('form');
  await formHydrated(formOne.getByRole('button', { name: RECONCILE, exact: true }));
  await formOne.locator('input[name="amountReconciled"]').fill('35000.01');
  await submit(page, formOne, RECONCILE);
  await expectServerRefusal(formOne, REFUSED_OVER, 'CONFLICT');
  const formTwo = ledgerRow(page, 'Second advance').locator('form');
  await formTwo.locator('input[name="amountReconciled"]').fill('35000.00');
  await press(page, formTwo.getByRole('button', { name: RECONCILE, exact: true }));
  await expectConfirmation(page, statusPill(page, 'Second advance'), 'Reconciled', 'Reconciled.');
  expect((await imprestRow(t, first.id)).status).toBe('sanctioned');
  expect((await imprestRow(t, first.id)).reconciled).toBeNull();
  const done = await imprestRow(t, second.id);
  expect([done.status, done.reconciled]).toEqual(['reconciled', '3500000']);
  await expectNotThrottled(page);
});

test('T-SITE-056 · A requester can sanction their own cash', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  // finance: it may sanction (`approve_payment`, RPT-B-1's grant), so what is refused is its own request, not the power
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  await request(page, '40000', PURPOSE);
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: SANCTION, exact: true }));
  await press(page, form.getByRole('button', { name: SANCTION, exact: true }));
  const stored = (await imprestsOf(t, prj.id))[0];
  const history = Number(
    await db.value(`SELECT count(*)::int FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = 'site_imprest' AND entity_id = $2`, [t.id, stored?.id ?? '']),
  );
  // RPT-C-6 (no separation of duties) and J-12 (the chain is never asked) both bear on this (rule 12): while both are open the
  // sanction goes through, as today; once either is closed the only thing every fix shares is a refusal (a 403 FORBIDDEN,
  // as a self-approval is refused) with nothing written. The wording waits for the fix.
  const today = isOpen('RPT-C-6') && isOpen('J-12');
  const check = async (): Promise<void> => {
    if (today) {
      await expectConfirmation(page, statusPill(page, PURPOSE), 'Sanctioned', 'Sanctioned.');
      expect(stored?.status).toBe('sanctioned');
      expect(stored?.sanctionedBy).toBe(stored?.requestedBy);
      // the Imprest chain is never consulted, so no decision is recorded for it
      expect(history).toBe(0);
    } else {
      await expectFormForbidden(form);
      await expect(refusalOf(form)).toContainText('You requested this, so someone else needs to sanction it.');
      expect([stored?.status, stored?.sanctioned, stored?.sanctionedBy, history]).toEqual(['requested', null, null, 0]);
    }
  };
  await bugOnPage(page, ['J-12', 'RPT-C-6'], { symptom: check, fixed: check });
});

test('T-SITE-057 · A sanction can exceed the request', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: SANCTION, exact: true }));
  await form.locator('input[name="amountSanctioned"]').fill('400000');
  await press(page, form.getByRole('button', { name: SANCTION, exact: true }));
  await bugOnPage(page, 'RPT-C-6', {
    symptom: async () => {
      await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Sanctioned')).toHaveText(money('4,00,000.00'));
      const stored = await imprestRow(t, made.id);
      expect([stored.status, stored.sanctioned]).toEqual(['sanctioned', '40000000']);
    },
    fixed: async () => {
      // the plan's wording: the domain refuses before the CHECK (migration 0123) is reached, naming the figure, so
      // CF-RG-56's generic answer to a constraint does not apply to it
      await expectServerRefusal(form, 'You cannot sanction more than the ₹40,000.00 requested.', 'VALIDATION_FAILED');
      const stored = await imprestRow(t, made.id);
      expect([stored.status, stored.sanctioned]).toEqual(['requested', null]);
    },
  });
});

test('T-SITE-058 · Any role can sanction; the Imprest chain\'s finance stage is never asked', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made: Array<{ role: 'sales' | 'site' | 'zero'; id: string; version: number }> = [];
  for (const role of ['sales', 'site', 'zero'] as const) {
    const m = await imp(t, prj.id, 'requested', { purpose: `Advance for ${role}`, requester: 'engineer' });
    made.push({ role, id: m.id, version: m.version });
  }
  // the page as site, which reaches Measurements & imprest; sales no longer does (N-06), and its API call is refused 403
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  await settled(page);
  await expect(ledgerRow(page, 'Advance for sales')).toHaveCount(1);
  await expectApiNotThrottled();
  const answers: Array<{ role: string; res: { status: number; body: unknown } }> = [];
  for (const m of made) {
    answers.push({ role: m.role, res: await asApi(userOf(t, m.role)).post(`${SITEOPS}/imprest/${m.id}/sanction`, { amountSanctioned: '4000000', expectedVersion: m.version }) });
  }
  // Rule 12: while ALL the IDs that bear on an answer are open it is today's; as soon as any is closed only what every fix
  // shares is asserted, a 403 FORBIDDEN with the imprest still `requested` (the wording waits for the fix).
  // - sales and site: RPT-C-6 and J-12 (the chain's finance stage is never asked), and RPT-B-1 (neither holds
  //   `approve_payment`, which the route answers to since its fix; sales is refused by the module first since N-06);
  // - zero-role: those, and N-01 (a role without the module can reach the route at all).
  const chainOpen = isOpen('RPT-C-6') && isOpen('J-12');
  const sanctionedToday = (role: string): boolean => (role === 'zero' ? chainOpen && zeroWritesToday() : chainOpen && isOpen('RPT-B-1'));
  for (const a of answers) {
    if (sanctionedToday(a.role)) expect([a.role, a.res.status, (a.res.body as { status?: string }).status]).toEqual([a.role, 200, 'sanctioned']);
    else expect([a.role, ...[a.res.status, (a.res.body as { code?: string }).code]]).toEqual([a.role, 403, 'FORBIDDEN']);
  }
  const written = async (): Promise<void> => {
    const stored = await imprestsOf(t, prj.id);
    expect(stored.map((i) => [i.purpose, i.status]).sort()).toEqual(made.map((m) => [`Advance for ${m.role}`, sanctionedToday(m.role) ? 'sanctioned' : 'requested']).sort());
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01', 'RPT-C-6', 'J-12'], { symptom: written, fixed: written });
});

test('T-SITE-059 · Four configured chains shown as Active are never consulted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const sanctioned = await imp(t, prj.id, 'sanctioned');
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const order = await approvedOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, '/approvals');
  const chains = section(page, 'Configured chains');
  await expect(chains).toHaveCount(1);
  for (const name of ['Imprest sanction', 'Payment approval', 'Variation internal review', 'BOQ approval']) {
    const row = chains.locator('tbody tr').filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name}$`) }) });
    await expect(row, name).toHaveCount(1);
    await expect(row.locator('.pill'), name).toHaveText('Active');
  }
  await expect(chains.locator('tbody tr').filter({ hasText: 'Imprest sanction' })).toContainText('finance ×1');
  // the decisions recorded for these two subjects only
  const kinds = (
    await db.many(`SELECT DISTINCT entity_type FROM workflow.approval_history WHERE tenant_id = $1 AND entity_id = ANY($2::text[]) ORDER BY 1`, [t.id, [order.id, sanctioned.id]])
  ).map((r) => String(r['entity_type']));
  await bugOnPage(page, 'J-12', {
    symptom: async () => {
      expect(kinds).toEqual(['purchase_order']);
    },
    fixed: async () => {
      expect(kinds).toEqual(['purchase_order', 'site_imprest']);
    },
  });
});

test('T-SITE-060 · An imprest request cannot be declined', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const row = ledgerRow(page, PURPOSE);
  await expect(row.getByRole('button', { name: SANCTION, exact: true })).toBeVisible();
  const declines = await row.getByRole('button', { name: 'Decline', exact: true }).count();
  const routes = Object.keys(API_ROUTES).filter((k) => /imprest/i.test(k) && /(decline|reject)/i.test(k));
  await bugOnPage(page, 'CF-PO-19', {
    symptom: async () => {
      expect(declines).toBe(0);
      expect(routes).toEqual([]);
    },
    fixed: async () => {
      // the control is inferred: a "Decline" button beside Sanction, with a reason
      expect(declines).toBe(1);
      await row.getByLabel('Reason').fill('Not needed this week');
      // Enter in the reason is not a sanction: it would move cash
      await row.getByLabel('Reason').press('Enter');
      await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Status').locator('.pill')).toHaveText('Waiting for approval');
      expect((await imprestsOf(t, prj.id))[0]?.status).toBe('requested');
      await press(page, row.getByRole('button', { name: 'Decline', exact: true }));
      await page.reload();
      await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Status').locator('.pill')).toHaveText('Declined');
    },
  });
});

test('T-SITE-062 · E6: a stale sanction is refused, and the first stands', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'requested');
  const a = await asUser(userOf(t, 'finance'));
  const b = await asUser(userOf(t, 'finance'));
  await wide(a);
  await wide(b);
  await openControls(a, prj);
  await open(b, controlsOf(prj.id));
  const formA = ledgerRow(a, PURPOSE).locator('form');
  const formB = ledgerRow(b, PURPOSE).locator('form');
  await formHydrated(formA.getByRole('button', { name: SANCTION, exact: true }));
  await formHydrated(formB.getByRole('button', { name: SANCTION, exact: true }));
  await formA.locator('input[name="amountSanctioned"]').fill('35000');
  await press(a, formA.getByRole('button', { name: SANCTION, exact: true }));
  await expect(ledgerCell(ledgerRow(a, PURPOSE), 'Sanctioned')).toHaveText(money('35,000.00'));
  await formB.locator('input[name="amountSanctioned"]').fill('40000');
  await submit(b, formB, SANCTION);
  await expectServerRefusal(formB, 'this imprest was modified by someone else (expected version 1, found 2)', 'CONFLICT');
  const stored = await imprestRow(t, made.id);
  expect([stored.sanctioned, stored.version]).toEqual(['3500000', 2]);
  await expectNotThrottled(b);
});

test('T-SITE-063 · E1: a request with no purpose or no amount', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  await bypassRequired(requestForm(page));
  await request(page, '40000', '');
  await expectOwnRefusal(requestForm(page), 'Say what the cash is for.');
  await request(page, '', PURPOSE);
  await expectOwnRefusal(requestForm(page), 'Amount: nothing was entered');
  expect(await imprestsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-064 · E2: an amount in words is refused, naming the field', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  await request(page, 'forty thousand', PURPOSE);
  await expectOwnRefusal(requestForm(page), 'Amount: "forty thousand" is not a number. Type the amount in figures, for example 2,50,000.00');
  expect(await imprestsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-065 · E2: "Rs. 40,000/-" is refused without saying what is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const form = await request(page, 'Rs. 40,000/-', PURPOSE);
  await bugOnPage(page, 'D-04', {
    symptom: async () => {
      await expectOwnRefusal(form, 'Amount: "Rs. 40,000/-" is not a number');
      expect(await imprestsOf(t, prj.id)).toEqual([]);
    },
    fixed: async () => {
      // either the form takes it as ₹40,000.00, or the message shows an accepted form
      const stored = await imprestsOf(t, prj.id);
      if (stored.length === 1) {
        expect(stored[0]?.requested).toBe('4000000');
      } else {
        expect(stored).toEqual([]);
        await expect(refusalOf(form)).toHaveText(/\d/);
        expect((await refusalOf(form).textContent()) ?? '').toMatch(/for example|like \d/i);
      }
    },
  });
});

test('T-SITE-066 · E2: a decimal comma makes ₹500.50 into ₹50,050.00', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const form = await request(page, '500,50', PURPOSE);
  await bugOnPage(page, 'D-01', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText('Requested.');
      await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Requested')).toHaveText(money('50,050.00'));
      expect((await imprestsOf(t, prj.id)).map((i) => i.requested)).toEqual(['5005000']);
    },
    fixed: async () => {
      // D-01: the comma is refused in words and nothing is stored (T5: the one outcome the fix chose, not "either"); the form's
      // action names the field "Amount"
      expect(await imprestsOf(t, prj.id)).toEqual([]);
      await expectDecimalPointRefusal(form, 'Amount');
    },
  });
});

test('T-SITE-067 · E3: ₹0.00 and a negative amount are refused in words; ₹0.01 is stored exactly', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const direct = await asApi(userOf(t, 'site')).post<{ code?: string; message?: string; details?: unknown }>(`${SITEOPS}/imprest`, { projectId: prj.id, purpose: 'Direct zero', amountRequested: '0' });
  await bugOnPage(page, 'CF-RG-56', {
    symptom: async () => {
      // only the CHECK refuses them: 400 with no details, and the form names no field
      for (const typed of ['0', '-500']) {
        const form = await request(page, typed, `Refused ${typed}`);
        await expectServerRefusal(form, 'Some of the submitted values are not valid.', 'VALIDATION_FAILED');
        expect(await form.locator('.field.invalid').count(), typed).toBe(0);
      }
      expect(direct.status).toBe(400);
      expect(direct.body.details).toBeUndefined();
    },
    fixed: async () => {
      // a contract-side rule: the API names the field, and the form marks it. The web client validates a request before it is
      // sent, so while CF-PRJ-12 is open the same fix crashes the form instead (rule 20).
      expect(direct.status).toBe(400);
      expect(direct.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
      expect((direct.body.details as Array<{ path: string }>).map((d) => d.path)).toEqual(['amountRequested']);
      for (const typed of ['0', '-500']) {
        await openControls(page, prj);
        if (isOpen('CF-PRJ-12')) {
          await request(page, typed, `Refused ${typed}`, { crashes: true });
          await expectCrashPage(page);
        } else {
          const form = await request(page, typed, `Refused ${typed}`);
          await expectFieldRefused(form, 'Amount requested');
        }
      }
    },
  });
  await openControls(page, prj);
  const form = await request(page, '0.01', 'One paisa');
  await expect(successOf(form)).toHaveText('Requested.');
  expect((await imprestsOf(t, prj.id)).map((i) => [i.purpose, i.requested])).toEqual([['One paisa', '1']]);
  await expectNotThrottled(page);
});

test('T-SITE-068 · E3: a ₹0.00 sanction is stored exactly', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: SANCTION, exact: true }));
  await form.locator('input[name="amountSanctioned"]').fill('0');
  await press(page, form.getByRole('button', { name: SANCTION, exact: true }));
  await expectConfirmation(page, statusPill(page, PURPOSE), 'Sanctioned', 'Sanctioned.');
  await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Sanctioned')).toHaveText(money('0.00'));
  expect((await imprestRow(t, made.id)).sanctioned).toBe('0');
  await expectNotThrottled(page);
});

test('T-SITE-069 · E3: a 501-character purpose crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const form = requestForm(page);
  await form.locator('#amountRequested').fill('40000');
  await form.locator('#purpose').fill(padTo('Purpose of 501 ', 501, 'p'));
  await submit(page, form, REQUEST, { crashes: true });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      expect(await page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).count()).toBe(0);
      await expectFieldRefused(form, 'Purpose');
    },
  });
  expect(await imprestsOf(t, prj.id)).toEqual([]);
});

test('T-SITE-070 · E4: a zero-role login can request imprest', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const rendered = await zeroRolePage(page, section(page, 'Request petty cash'));
  const form = requestForm(page);
  const drawn = rendered && (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: REQUEST, exact: true }));
    await request(page, '40000', 'Asked from the page');
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post(`${SITEOPS}/imprest`, { projectId: prj.id, purpose: 'Asked from the API', amountRequested: '4000000' });
  // RPT-B-1 and N-01 both bear on a zero-role write (rule 12): while both are open it is accepted, as today; once either
  // is closed the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written (the wording waits for the fix)
  const refused = async (): Promise<void> => {
    expectForbidden(res);
    if (drawn) await expectFormForbidden(form);
    expect(await imprestsOf(t, prj.id)).toEqual([]);
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01'], {
    symptom: async () => {
      if (!zeroWritesToday()) return refused();
      expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      expect(res.status).toBe(201);
      expect((await imprestsOf(t, prj.id)).map((i) => i.purpose).sort()).toEqual(['Asked from the API', 'Asked from the page']);
    },
    fixed: refused,
  });
});

test('T-SITE-071 · E5: the imprest forms with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await imp(t, prj.id, 'requested', { purpose: 'To sanction' });
  const dead = await asUser(userOf(t, 'finance'), 'web', { dead: true });
  await dead.goto(controlsOf(prj.id));
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await openControls(page, prj);
  await rerouteActionsToDead(page, 'web');
  const form = await request(page, '40000', 'Asked while down');
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  const sanction = ledgerRow(page, 'To sanction').locator('form');
  await submit(page, sanction, SANCTION);
  await expectOwnRefusal(sanction, 'The API is not reachable. Nothing was saved.');
  expect((await imprestsOf(t, prj.id)).map((i) => [i.purpose, i.status])).toEqual([['To sanction', 'requested']]);
});

test('T-SITE-072 · E7: a double click requests once', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openControls(page, prj);
  const form = requestForm(page);
  await form.locator('#amountRequested').fill('40000');
  await form.locator('#purpose').fill('Requested by a double click');
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: REQUEST, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Requesting…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: REQUEST, exact: true })).toBeEnabled();
  // One POST: the success. Two (the second click got through before the button disabled): both carry the form's one
  // idempotency key (ADR-0017), so the second is answered with the first's answer and the form's last word is the same
  // success. Either way there is one row.
  const sent = posts.count();
  if (sent !== 1) expect(sent).toBe(2);
  await expect(successOf(form)).toHaveText('Requested.');
  expect((await imprestsOf(t, prj.id)).map((i) => i.purpose)).toEqual(['Requested by a double click']);
  // and the API: the same Idempotency-Key replays the first answer
  await expectApiNotThrottled();
  const site = asApi(userOf(t, 'site'));
  const key = idemKey(testId);
  const body = { projectId: prj.id, purpose: 'Replayed', amountRequested: '4000000' };
  const first = await site.post<{ id: string }>(`${SITEOPS}/imprest`, body, { idempotencyKey: key });
  const again = await site.post<{ id: string }>(`${SITEOPS}/imprest`, body, { idempotencyKey: key });
  expect(first.status).toBe(201);
  expect(again.status).toBe(first.status);
  expect(again.body.id).toBe(first.body.id);
  expect((await imprestsOf(t, prj.id)).map((i) => i.purpose).sort()).toEqual(['Replayed', 'Requested by a double click']);
});

test('T-SITE-073 · E8: a refused reconcile keeps the typed amount', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await imp(t, prj.id, 'sanctioned');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const form = ledgerRow(page, PURPOSE).locator('form');
  await formHydrated(form.getByRole('button', { name: RECONCILE, exact: true }));
  await form.locator('input[name="amountReconciled"]').fill('35000.01');
  await submit(page, form, RECONCILE);
  await expectServerRefusal(form, REFUSED_OVER, 'CONFLICT');
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      await expect(form.locator('input[name="amountReconciled"]')).toHaveValue('');
    },
    fixed: async () => {
      await expect(form.locator('input[name="amountReconciled"]')).toHaveValue('35000.01');
    },
  });
  expect((await imprestRow(t, made.id)).status).toBe('sanctioned');
});

test('T-SITE-074 · Imprest spent shows nowhere outside its own page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await imp(t, prj.id, 'reconciled', { requested: '1200000', sanctioned: '1200000', reconciled: '1145000' });
  const page = await asUser(userOf(t, 'manager'));
  await wide(page);
  const seen: Record<string, string> = {};
  // its own page shows it: the figure is real
  await open(page, controlsOf(prj.id));
  await expect(ledgerCell(ledgerRow(page, PURPOSE), 'Reconciled')).toHaveText(money('11,450.00'));
  for (const [name, path] of [
    ['reports', '/reports'],
    ['overview', `/projects/${prj.id}`],
    ['site', `/projects/${prj.id}/site`],
  ] as const) {
    await open(page, path);
    // the page itself, not the loading state a project's page streams under first (`[projectId]/loading.tsx`, CF-RG-36):
    // its header reads "Loading…" until the page has rendered
    await expect(page.locator('main header.pgh h1.pt')).toBeVisible();
    await expect(page.locator('main header.pgh h1.pt')).not.toHaveText(/^Loading/);
    await expectNotThrottled(page);
    seen[name] = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
  }
  await bugOnPage(page, 'J-14', {
    symptom: async () => {
      for (const [name, text] of Object.entries(seen)) expect(text, name).not.toContain('11,450');
    },
    fixed: async () => {
      // the Overview's "Site this week" card says the site cash spent this week, from imprest (baf042f0)
      expect(seen['overview']).toContain('₹11,450.00 site cash spent this week, from imprest');
    },
  });

  // J-14-MONEY (split from J-14): "and the project's money". The overview's "Money in and out" sums what clients paid and what
  // vendors were paid; the site cash spent is in neither. Read as the administrator, who holds Payments and Client billing both
  // (the manager above does not, so the card is not drawn for them)
  const admin = await asUser(userOf(t, 'admin'));
  await wide(admin);
  await open(admin, `/projects/${prj.id}`);
  const cash = card(admin, 'Money in and out');
  await expect(cash).toHaveCount(1);
  const cashText = (await cash.innerText()).replace(/\s+/g, ' ');
  await bugOnPage(admin, 'J-14-MONEY', {
    symptom: async () => {
      expect(cashText).not.toContain('11,450.00');
    },
    fixed: async () => {
      // the ₹11,450.00 reconciled is the month's money out: it is the project's only money, so nothing was collected, the
      // site cash is the whole of what was paid out, and the net is its negative
      await expect(cash.locator('dl.cash-figs dt')).toHaveText(['Collected', 'Paid out', 'Net']);
      await expect(cash.locator('dl.cash-figs dd')).toHaveText(['+₹0.00', '₹11,450.00', '-₹11,450.00']);
      await expect(cash.locator('dl.cash-figs dd').nth(1).locator('.money.out')).toHaveCount(1);
      const series = expectStatus(
        await asApi(userOf(t, 'admin')).get<{ collected: string; paidOut: string; siteCash: string; net: string }>(`/api/v1/money/by-month?period=fy&projectId=${prj.id}`),
        200,
        'money by month, this project',
      );
      expect(series).toMatchObject({ collected: '0', paidOut: '1145000', siteCash: '1145000', net: '-1145000' });
    },
  });
});

test('T-SITE-075 · Imprest and measurement exports, scoped to the project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId, { key: 'a' });
  const other = await makeProject(t, testId, { key: 'b' });
  await imp(t, other.id, 'requested', { purpose: 'The other project\'s cash' });
  await imp(t, prj.id, 'reconciled');
  const site = asApi(userOf(t, 'site'));
  await measure(site, prj.id, { description: 'Gypsum false ceiling, grid', measuredOn: '2026-09-26' });
  await measure(site, prj.id, { description: 'Skirting, MDF', whole: 12, millionths: 0, uom: 'rmt', measuredOn: '2026-09-27' });
  await measure(site, other.id, { description: 'Not this project\'s' });
  // exported by the administrator: exporting needs `export_data` (RPT-C-27), which site does not hold
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const header = page.locator('main header.pgh');
  const imprestFile = await captureDownload(page, async () => header.getByRole('link', { name: 'Imprest', exact: true }).click());
  expect(imprestFile.suggestedName).toBe(`imprest-${exportNameToken(prj.code)}-${todayIST()}.csv`);
  const imprest = csvRecords(imprestFile.bytes.toString('utf8'));
  expect(imprest.header).toEqual(['Purpose', 'Requested', 'Sanctioned', 'Reconciled', 'Status']);
  expect(imprest.records.map((r) => [r['Purpose'], r['Requested'], r['Sanctioned'], r['Reconciled']])).toEqual([[PURPOSE, '40,000.00', '35,000.00', '34,450.50']]);
  // O-15: the file writes the status code (`export/lists.ts`, `i.status`), the screen writes its label ("Reconciled")
  await bugOnPage(page, 'O-15', {
    symptom: async () => {
      expect(imprest.records.map((r) => r['Status'])).toEqual(['reconciled']);
    },
    fixed: async () => {
      expect(imprest.records.map((r) => r['Status'])).toEqual(['Reconciled']);
    },
  });
  const measurementFile = await captureDownload(page, async () => header.getByRole('link', { name: 'Measurements', exact: true }).click());
  expect(measurementFile.suggestedName).toBe(`measurements-${exportNameToken(prj.code)}-${todayIST()}.csv`);
  const measurements = csvRecords(measurementFile.bytes.toString('utf8'));
  expect(measurements.header).toEqual(['Measured on', 'Description', 'Location', 'Quantity', 'Unit', 'Signed by client', 'Signed by site']);
  const rows = measurements.records.map((r) => [r['Measured on'], r['Description'], r['Quantity'], r['Unit'], r['Signed by client']]);
  expect(rows.sort()).toEqual(
    [
      ['2026-09-26', 'Gypsum false ceiling, grid', '245.375', 'sqm', 'Mr. R. Deshpande (client PMC)'],
      ['2026-09-27', 'Skirting, MDF', '12', 'rmt', 'Mr. R. Deshpande (client PMC)'],
    ].sort(),
  );
  await expectNotThrottled(page);
});

test('T-SITE-076 · Repeated Sanction forms share element ids', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await imp(t, prj.id, 'requested', { purpose: 'First advance' });
  await imp(t, prj.id, 'requested', { purpose: 'Second advance' });
  const page = await asUser(userOf(t, 'finance'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  // the ledger lists the newest first, so DOM row 0 is "Second advance"
  const rows = page.locator('main table.ledger tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Second advance');
  await formHydrated(rows.nth(1).getByRole('button', { name: SANCTION, exact: true }));
  await rows.nth(1).locator('label', { hasText: 'Amount sanctioned' }).click();
  await bugOnPage(page, 'CF-PRJ-28', {
    symptom: async () => {
      await expect(rows.nth(0).locator('input[name="amountSanctioned"]')).toBeFocused();
    },
    fixed: async () => {
      await expect(rows.nth(1).locator('input[name="amountSanctioned"]')).toBeFocused();
    },
  });
});

test('T-SITE-077 · L5: the ledger and the sheet page independently', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  for (let n = 1; n <= 51; n += 1) {
    expectStatus(await site.post(`${SITEOPS}/imprest`, { projectId: prj.id, purpose: `Advance ${String(n).padStart(2, '0')}`, amountRequested: '100000' }), 201, `request ${String(n)}`);
    const day = new Date(Date.UTC(2026, 5, n)).toISOString().slice(0, 10);
    await measure(site, prj.id, { description: `Measurement ${String(n).padStart(2, '0')}`, measuredOn: day });
  }
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const ledger = section(page, 'Ledger');
  const sheet = section(page, 'Measurement sheet');
  expect(await simplePager(ledger)).toBe('Showing 1–50 of 51 requests');
  expect(await simplePager(sheet)).toBe('Showing 1–50 of 51 measurements');
  await expect(ledger.locator('table.ledger tbody tr')).toHaveCount(50);
  await expect(sheet.locator('table.sheet tbody tr')).toHaveCount(50);
  const sheetBefore = await sheet.locator('table.sheet tbody tr td[data-p="1"]').allTextContents();
  await goesTo(page, () => ledger.locator('.pager a[aria-label="Next page"]').click());
  await expect(page).toHaveURL((u) => u.searchParams.has('icursor') && !u.searchParams.has('mcursor'));
  expect(await simplePager(ledger)).toBe('Showing 51–51 of 51 requests');
  await expect(ledger.locator('table.ledger tbody tr')).toHaveCount(1);
  await expect(ledger.locator('table.ledger tbody tr td[data-p="1"]')).toHaveText('Advance 01');
  expect(await sheet.locator('table.sheet tbody tr td[data-p="1"]').allTextContents()).toEqual(sheetBefore);
  await goesTo(page, () => sheet.locator('.pager a[aria-label="Next page"]').click());
  await expect(page).toHaveURL((u) => u.searchParams.has('icursor') && u.searchParams.has('mcursor'));
  expect(await simplePager(sheet)).toBe('Showing 51–51 of 51 measurements');
  expect(await simplePager(ledger)).toBe('Showing 51–51 of 51 requests');
  await expectNotThrottled(page);
});

test('T-SITE-078 · L1: an empty ledger and an empty sheet', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  await expect(section(page, 'Ledger').locator('.empty .es-h')).toHaveText('No imprest requested');
  await expect(section(page, 'Measurement sheet').locator('.empty .es-h')).toHaveText('Nothing measured yet');
  await expectNotThrottled(page);
});
