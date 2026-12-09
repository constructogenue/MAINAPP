import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';

// "Record the decision" is drawn for `record_client_decision`, a director's by default (RPT-C-28), so the staff
// screens these rows read run as the director rather than the administrator.
import {
  VO1,
  card,
  coPath,
  coRow,
  expectConfirmation,
  handOver,
  makeProject,
  pagePath,
  raiseCO,
  sendForm,
  statDelta,
  statValue,
  submitAndWait,
} from './_helpers';
import { settleChain } from '../support/decisions';

/** T-CO: Send to the client (`forms.tsx` SubmitChangeOrderForm, `actions.ts` submitChangeOrder). */

const STALE_1_2 = 'this change order was modified by someone else (expected version 1, found 2)';

test('T-CO-026 · Send VO-01 to the client', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await sendForm(page, 'VO-01');
  await submitAndWait(page, form.getByRole('button', { name: 'Send for review' }));

  // J-12: the firm's review first. Nothing has gone to the client, so nothing is waiting on them
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('In review');
  await expect(card(page, 'VO-01').getByRole('button', { name: 'Record the decision' })).toHaveCount(0);
  const sent = await coRow(vo1.id);
  expect([sent['state'], sent['submitted_at'], sent['version']]).toEqual(['pending_review', null, 2]);
  // the confirmation: never drawn, because the send form unmounts (CF-RG-23)
  await expectConfirmation(page, 'Sent for review. It goes to the client once it is approved.');
  await page.reload();
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('In review');

  const check = async (): Promise<void> => {
    await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Waiting for client');
    await expect(card(page, 'VO-01').getByRole('button', { name: 'Record the decision' })).toHaveCount(1);
    await expect(statValue(page, 'Waiting for the client')).toHaveText('1');
    await expect(statDelta(page, 'Waiting for the client')).toHaveText('1 variation VO-01');
  };
  // and approved, through the route: with the client, dated, one version on
  await settleChain(tenant, 'change_order', vo1.id);
  await page.reload();
  await check();
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('pending_client');
  expect(row['submitted_at']).not.toBeNull();
  expect(row['version']).toBe(3);
});

test('T-CO-027 · Sending a zero-value draft is refused', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo5 = await raiseCO(apiAs('admin'), p1.id, { number: 'VO-05', title: 'Record: client-supplied door handles', costImpact: '0' });
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await sendForm(page, 'VO-05');
  await submitAndWait(page, form.getByRole('button', { name: 'Send for review' }));
  const alert = form.getByRole('alert');
  await expect(alert.locator('.t')).toHaveText(/^a change order with no cost impact cannot be sent for approval \(CONFLICT, request [^)]+\)$/);
  await expect(alert.locator('p')).toHaveText('Nothing was saved.');
  const row = await coRow(vo5.id);
  expect(row['state']).toBe('draft');
  expect(row['version']).toBe(1);
  await page.reload();
  await expect(card(page, 'VO-05').locator('.pill')).toHaveText('Draft');
});

test('T-CO-029 · E6 Send from a stale tab', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await raiseCO(apiAs('admin'), p1.id, VO1);
  const a = await as('director');
  const b = await as('director');
  await a.goto(pagePath(p1.id));
  await b.goto(pagePath(p1.id));
  const formA = await sendForm(a, 'VO-01');
  const formB = await sendForm(b, 'VO-01');

  await submitAndWait(a, formA.getByRole('button', { name: 'Send for review' }));
  await expect(card(a, 'VO-01').locator('.pill')).toHaveText('In review');
  await a.reload();
  await expect(card(a, 'VO-01').locator('.pill')).toHaveText('In review');
  const afterA = await coRow(vo1.id);

  await submitAndWait(b, formB.getByRole('button', { name: 'Send for review' }));
  const alert = formB.getByRole('alert');
  await expect(alert.locator('.t')).toContainText(STALE_1_2);
  await expect(alert.locator('p')).toHaveText('Nothing was saved.');

  const row = await coRow(vo1.id);
  expect(row['version']).toBe(2);
  expect(row['state']).toBe('pending_review');
  // one send: B's refusal did not stamp it again
  expect(row['review_sent_at']).toBe(afterA['review_sent_at']);
});

test('T-CO-030 · E6 A retry of Send after the stale refusal keeps failing', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(apiAs('admin'), p1.id, VO1);
  const a = await as('director');
  const b = await as('director');
  await a.goto(pagePath(p1.id));
  await b.goto(pagePath(p1.id));
  const formA = await sendForm(a, 'VO-01');
  const formB = await sendForm(b, 'VO-01');
  await submitAndWait(a, formA.getByRole('button', { name: 'Send for review' }));
  await submitAndWait(b, formB.getByRole('button', { name: 'Send for review' }));
  await expect(formB.getByRole('alert').locator('.t')).toContainText(STALE_1_2);

  // the retry, still without a reload
  await submitAndWait(b, formB.getByRole('button', { name: 'Send for review' }));
  await expectNotThrottled(b);
  await bug('CF-PRJ-26', {
    symptom: async () => {
      await expect(formB.getByRole('alert').locator('.t')).toContainText(STALE_1_2);
      await expect(card(b, 'VO-01').locator('.pill')).toHaveText('Draft');
    },
    fixed: async () => {
      // the page shows VO-01 as it is: in review, since J-12 puts a sent variation through its review chain before the client
      // (T-CO-029 asserts the same), and with nothing left to send (fix-plan, "Fixed branches changed with their fix, phase D")
      await expect(card(b, 'VO-01').locator('.pill')).toHaveText('In review');
      await expect(card(b, 'VO-01').getByRole('button', { name: 'Send for review' })).toHaveCount(0);
    },
  });
});

test('T-CO-031 · E7 Send: a double click moves the draft once', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await sendForm(page, 'VO-01');
  await submitAndWait(page, form.getByRole('button', { name: 'Send for review' }), 'dblclick');
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('In review');
  await expect(card(page, 'VO-01').getByRole('alert')).toHaveCount(0);
  const row = await coRow(vo1.id);
  expect(row['version']).toBe(2);
  expect(row['state']).toBe('pending_review');
  // one confirmation, not two (CF-RG-23: none is drawn today)
  await expectConfirmation(page, 'Sent for review. It goes to the client once it is approved.');
  await page.reload();
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('In review');
});

test('T-CO-032 · Sending on a handed-over project is refused', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  // the draft is made before the move (RPT-D-22 path)
  const vo1 = await raiseCO(apiAs('admin'), p.id, VO1);
  const ph = await handOver(tenant, p);
  const page = await as('director');
  await page.goto(pagePath(ph.id));
  const form = await sendForm(page, 'VO-01');
  await submitAndWait(page, form.getByRole('button', { name: 'Send for review' }));
  const alert = form.getByRole('alert');
  await expect(alert.locator('.t')).toContainText(
    `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
  );
  await expect(alert.locator('p')).toHaveText('Nothing was saved.');
  const res = await apiAs('admin').post<{ code: string }>(`${coPath(ph.id)}/${vo1.id}/submit`, { expectedVersion: 1 });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('CONFLICT');
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('draft');
  expect(row['version']).toBe(1);
});
