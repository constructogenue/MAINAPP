import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { formHydrated, pageHydrated } from '../support/hydration';
import { expectStatus } from '../support/api';
import { isoDate } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { field, forms, leadRow, openLead, openLeadPage, refusal } from '../crm/_helpers-b';
import { LA, LA_TYPED, LB, LB_TYPED, addForm, boqPath, boqRows, fillLine, success } from '../boq/_helpers';
import { fillReport, formHaving, manpowerOf, reportsOf, siteOf, submit, successOf, typedReport, expectServerRefusal } from '../site/_helpers';
import { fillPay, openPayPane, payViaUi, paymentsOfOrder, RS } from '../money/_helpers';
import { makeProject } from '../orders/_helpers';
import {
  PROVISION,
  billOf,
  decisionsOf,
  deciderOf,
  expectDeciderRefused,
  orderStateOf,
  asApi,
  billFormReady,
  billsOfOrder,
  fillBill,
  leadTenant,
  open,
  openPortal,
  userOf,
  vendorSide,
  waitingOrder,
  worldOf,
} from './_helpers-a';

/**
 * T-NFR-055 to -060: two tabs on one record. Each test opens the same record in two browser contexts signed in as the same
 * person (two tabs of one browser share a session, and so do these), writes from the first, then writes from the second,
 * which still carries what it read first.
 *
 * Plan deviation (T-NFR-060): the plan's status is `bug:CF-PO-02,RPT-D-3`, and the row has no `bug()` call. CF-PO-02 is fixed
 * (approve and decline read the order `FOR UPDATE` and refuse one that is not waiting for a decision), so the planned symptom
 * ("order Approved") cannot be observed. RPT-D-3 stays open for the missing `expectedVersion` on a decision, which is
 * not what a decline that landed first shows, so there is no symptom of it to pin either: the row asserts the refusal as it is
 * (the notice's two sentences only while RPT-D-3 is open, since a fix of it may word the refusal differently; the stale approve
 * through the API as 409 CONFLICT only while RPT-D-3 is open, otherwise "refused, nothing written", since a required
 * `expectedVersion` would answer a stale one with a 400 or 409). It decides as the role the chain names through `deciderOf`
 * (CF-RG-101, see `_helpers-a.ts`).
 */

// the hook may provision a tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the invites)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await leadTenant();
});

// ------------------------------------------------------------------- 055 --

test('T-NFR-055 · Two tabs save one lead: the stale tab is refused and keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await leadTenant();
  const lead = await openLead(asApi(userOf(t, 'admin')), testId, 'lead');
  const tabA = await asUser(userOf(t, 'admin'));
  const tabB = await asUser(userOf(t, 'admin'));
  await openLeadPage(tabA, lead.id);
  await openLeadPage(tabB, lead.id);
  const formA = forms.edit(tabA);
  const formB = forms.edit(tabB);
  await field(formA, 'city').fill('Pune');
  await formA.getByRole('button', { name: 'Save lead' }).click();
  await expect(formA.locator('.notice[role="note"]')).toHaveText('Saved.');
  // tab B was not reloaded: it still carries version 1
  await field(formB, 'notes').fill('Client asked for the cabins on the north side');
  await formB.getByRole('button', { name: 'Save lead' }).click();
  await expect(refusal(formB).locator('strong.t')).toHaveText(/^this lead was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
  await expect(refusal(formB).locator('p')).toHaveText('Nothing was saved.');
  await expectNotThrottled(tabB);
  // the lead holds A's edit and none of B's
  expect(await leadRow(lead.id)).toMatchObject({ city: 'Pune', notes: '', version: 2 });
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(formB, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(formB, 'notes')).toHaveValue('Client asked for the cabins on the north side');
    },
  });
  await tabB.reload();
  await expect(field(forms.edit(tabB), 'city')).toHaveValue('Pune');
});

// ------------------------------------------------------------------- 056 --

test('T-NFR-056 · Two tabs record a daily report for the same site and day', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const day = isoDate(-1);
  const tabA = await asUser(userOf(tenant, 'admin'));
  const tabB = await asUser(userOf(tenant, 'admin'));
  await open(tabA, siteOf(p.id));
  await open(tabB, siteOf(p.id));
  const formA = formHaving(tabA, '#reportDate');
  const formB = formHaving(tabB, '#reportDate');
  await formHydrated(formA.getByRole('button', { name: 'Record report', exact: true }));
  await formHydrated(formB.getByRole('button', { name: 'Record report', exact: true }));
  await fillReport(formA, { date: day, rows: [['Ground', 'Carpenter', '9']], notes: 'Tab A: grid ceiling 60% done' });
  await submit(tabA, formA, 'Record report');
  await expect(successOf(formA)).toHaveText(`Recorded for ${day}.`);
  await fillReport(formB, { date: day, rows: [['First', 'Electrician', '14']], notes: 'Tab B: DB-2 dressing started' });
  await submit(tabB, formB, 'Record report');
  await expectNotThrottled(tabB);
  await bug('N-13', {
    symptom: async () => {
      await expectServerRefusal(formB, 'That change conflicts with the current state of the record.', 'CONFLICT');
    },
    // a fix words its own message; what the log asks of it is that the refusal names the project and links to the report
    fixed: async () => {
      await expect(formB.locator('.notice.bad')).toContainText(p.code);
      await expect(formB.locator('.notice.bad').getByRole('link')).toHaveCount(1);
    },
  });
  // the refusal does not take B's text with it. The form resets when its action settles (CF-PO-12 and CF-PRJ-13 are that one
  // mechanism; N-13's Actual wipes it by the same cause): the wipe is asserted only while both are open, and the text kept as
  // soon as either is fixed
  const now = await typedReport(formB);
  if (isOpen('CF-PO-12') && isOpen('CF-PRJ-13')) {
    expect(now.rows).toEqual([
      ['', '', ''],
      ['', '', ''],
    ]);
    expect(now.notes).toBe('');
  } else {
    // the form draws two rows, as the two wiped ones above show; what was typed is in the first
    expect(now.rows).toEqual([
      ['First', 'Electrician', '14'],
      ['', '', ''],
    ]);
    expect(now.notes).toBe('Tab B: DB-2 dressing started');
  }
  // one report, A's
  const stored = await reportsOf(tenant, p.id);
  expect(stored.map((r) => [r.day, r.notes])).toEqual([[day, 'Tab A: grid ceiling 60% done']]);
  expect(await manpowerOf(tenant, stored[0]?.id ?? '')).toEqual([['Ground', 'Carpenter', 9]]);
});

// ------------------------------------------------------------------- 057 --

test('T-NFR-057 · Two tabs send the same bill number', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  const a = await asUser(side.email, 'vendor-portal');
  const b = await asUser(side.email, 'vendor-portal');
  await openPortal(a, '/bills');
  await openPortal(b, '/bills');
  const formA = await billFormReady(a);
  const formB = await billFormReady(b);
  const number = `NFR/${testId}`;
  for (const form of [formA, formB]) await fillBill(form, { order: side.order.number, number, amount: '25,000' });
  const send = async (page: Page, form: Locator): Promise<void> => {
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
    await form.getByRole('button', { name: 'Send bill', exact: true }).click();
    await answered;
  };
  await send(a, formA);
  await expect(formA.locator('.notice[role="note"]')).toHaveText(`${number} submitted.`);
  await send(b, formB);
  await expect(formB.getByRole('alert').locator('.t')).toHaveText(new RegExp(`^you have already submitted bill ${number.replace('/', '\\/')} \\(CONFLICT, request [^)]+\\)$`));
  await expect(formB.getByRole('alert')).toContainText('Nothing was saved.');
  expect((await billsOfOrder(tenant, side.order.id)).map((x) => [x.billNumber, x.amountClaimed])).toEqual([[number, '2500000']]);
  await expectNotThrottled(a);
  await expectNotThrottled(b);
});

// ------------------------------------------------------------------- 058 --

test('T-NFR-058 · Two tabs add a BOQ line each: both kept (intended)', async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await open(a, `${boqPath(p.id)}?new=1`);
  await open(b, `${boqPath(p.id)}?new=1`);
  const formA = addForm(a);
  const formB = addForm(b);
  await formHydrated(formA.getByRole('button', { name: 'Add line' }));
  await formHydrated(formB.getByRole('button', { name: 'Add line' }));
  await fillLine(formA, LA_TYPED);
  await fillLine(formB, LB_TYPED);
  await formA.getByRole('button', { name: 'Add line' }).click();
  await expect(success(formA)).toHaveText('Line 1 added.');
  await formB.getByRole('button', { name: 'Add line' }).click();
  await expect(success(formB)).toHaveText('Line 1 added.');
  // the lines sit in different sections, so each is the first of its own
  expect((await boqRows(p.id)).map((r) => [r['section'], r['item_no'], r['description']])).toEqual([
    [LA.section, '1', LA.description],
    [LB.section, '1', LB.description],
  ]);
  await a.reload();
  await expect(a.getByRole('table', { name: 'BOQ lines' }).locator('tbody tr.row-link')).toHaveCount(2);
  await expectNotThrottled(a);
});

// ------------------------------------------------------------------- 059 --

test('T-NFR-059 · Two tabs pay the same bill', async ({ asUser, tenant, testId }) => {
  const w = await worldOf(tenant);
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const a = await asUser(userOf(tenant, 'director'));
  const b = await asUser(userOf(tenant, 'director'));
  const paneB = await openPayPane(b, bill);
  const voucherId = await payViaUi(a, bill, isoDate(-3));
  await fillPay(paneB, isoDate(-3));
  await paneB.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  // the refusal's request id reads "unknown" while CF-RG-48 is open
  const requestId = isOpen('CF-RG-48') ? 'unknown' : '[0-9a-f-]{36}';
  await expect(paneB.getByRole('alert').locator('.t')).toHaveText(new RegExp(`^This bill has already been paid\\. \\(CONFLICT, request ${requestId}\\)$`));
  await expect(paneB.getByRole('alert').locator('p')).toHaveText('Nothing was saved.');
  await expectNotThrottled(b);
  expect((await paymentsOfOrder(w, bill.orderId)).map((r) => r.id)).toEqual([voucherId]);
});

// ------------------------------------------------------------------- 060 --

test('T-NFR-060 · Two tabs: decline in A, approve from stale B', async ({ asUser, tenant, testId }) => {
  const { order } = await waitingOrder(tenant, testId);
  const decider = await deciderOf(tenant);
  const a = await asUser(userOf(tenant, decider.role));
  const b = await asUser(userOf(tenant, decider.role));
  if (!decider.mayDecide) {
    await expectDeciderRefused(tenant, decider, order, a);
    return;
  }
  await open(a, `/approvals?order=${order.id}`);
  await open(b, `/approvals?order=${order.id}`);
  const paneA = a.locator('main aside.pane');
  const paneB = b.locator('main aside.pane');
  await paneA.getByLabel('A note (needed to decline)').fill('Vendor has not applied the agreed transport rate');
  await paneA.getByRole('button', { name: 'Decline' }).click();
  await expect(a).toHaveURL((u) => u.searchParams.get('order') !== order.id);
  expect(await orderStateOf(tenant.id, order.id)).toBe('cancelled');
  await pageHydrated(b);
  await paneB.getByRole('button', { name: 'Approve' }).click();
  await expectNotThrottled(b);
  const notice = paneB.locator('.notice').first();
  await expect(notice).toBeVisible();
  // an order no longer waiting says so, whichever version the tab read
  await expect(notice.locator('strong.t')).toHaveText('That cannot be done in this state');
  await expect(notice.locator('p').first()).toHaveText('This order is not waiting for a decision.');
  const again = await asApi(userOf(tenant, decider.role)).post<{ code: string }>(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: order.version });
  expect([again.status, again.body.code]).toEqual([409, 'CONFLICT']);
  expect(await decisionsOf(tenant.id, order.id)).toEqual(['rejected']);
  expect(await orderStateOf(tenant.id, order.id)).toBe('cancelled');
  await b.reload();
  // the queue is drawn, so the order's absence from it is the decline and not a page that failed
  await expect(b.locator('main h1')).toHaveText('Approvals');
  await expect(b.locator('main table[aria-label="Waiting for you"] tbody tr').filter({ has: b.locator('a.row-id', { hasText: new RegExp(`^${order.number}$`) }) })).toHaveCount(0);

  // RPT-D-3: the order moves under a tab and is still waiting. Renamed, so it stays waiting with a new version: the stale tab
  // is refused with nothing recorded, sees the order as it is now, and its next Approve is about what it can read.
  const { order: moved } = await waitingOrder(tenant, `${testId}m`);
  await open(b, `/approvals?order=${moved.id}`);
  await pageHydrated(b);
  const renamed = `${moved.number}-R`;
  expectStatus(
    await asApi(userOf(tenant, 'proc')).patch(`/api/v1/purchase-orders/${moved.id}/number`, { number: renamed, expectedVersion: moved.version }),
    200,
    'rename the order under the tab',
  );
  await paneB.getByRole('button', { name: 'Approve' }).click();
  await expectNotThrottled(b);
  const stale = paneB.locator('.notice').first();
  await expect(stale.locator('p').first()).toHaveText('This order has changed since you opened it. Read it again before you decide.');
  expect(await decisionsOf(tenant.id, moved.id)).toEqual([]);
  expect(await orderStateOf(tenant.id, moved.id)).toBe('pending_approval');
  await expect(paneB).toContainText(renamed);
  await pageHydrated(b);
  await paneB.getByRole('button', { name: 'Approve' }).click();
  await expect(b).toHaveURL((u) => u.searchParams.get('order') !== moved.id);
  expect(await decisionsOf(tenant.id, moved.id)).toEqual(['approved']);

});
