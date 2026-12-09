import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import {
  card as staffCard,
  fillRaise,
  openRaise,
  daysOf,
  pagePath,
  sendForm,
  statValue as staffStatValue,
  submitAndWait,
} from '../variations/_helpers';
import {
  approveButton,
  bugJoint,
  expectSuccessNotice,
  clientLogin,
  coRow,
  declineButton,
  decidedRow,
  makeProject,
  noticesOf,
  open,
  pressDecision,
  projectUrl,
  readyCard,
  signatory,
  statValue,
  card,
} from './_helpers';
import type { Page } from '@playwright/test';
import type { Tenant } from '../support/tenants';
import { settleChain } from '../support/decisions';

/**
 * T-CP-056 and 057: staff raise a variation in the web app, the client decides it in the portal, staff see the outcome.
 *
 * The staff steps are the real screen (`/projects/[id]/change-orders`, `variations/_helpers.ts`), as the plan's manager. The
 * outcome after the client's decision depends on open defects, and each step is gated on its own ID (rule 20): CF-PTL-01
 * (no decision is ever saved), RPT-F-9 (the staff header and the overview read the contract value) and CF-PTL-08 (so does the
 * portal's Progress; joint with RPT-F-9 by rule 24). The "Approved and recorded." and "Rejected and recorded." notices are
 * CF-RG-23's, asserted in each CF-PTL-01 fixed branch through `expectSuccessNotice` (symptom: no such text once the row is
 * Decided; see `decide.spec.ts` for why it cannot be run today).
 */

const INTERNAL_NOTICE = /^Something went wrong on our side\. \(INTERNAL, request [0-9a-f-]{36}\)$/;

async function expectStaffDecidedLine(page: Page, number: string, id: string, signedBy: string): Promise<void> {
  const line = staffCard(page, number).locator('p.muted');
  const days = await daysOf(id, 'decided_at');
  if (days.utc === days.ist) {
    await expect(line).toHaveText(`${signedBy} · ${days.ist}`);
    return;
  }
  await bug('O-14', {
    symptom: async () => {
      await expect(line).toHaveText(`${signedBy} · ${days.utc}`);
    },
    fixed: async () => {
      await expect(line).toHaveText(`${signedBy} · ${days.ist}`);
    },
  });
}

async function coId(tenant: Tenant, projectId: string, number: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 AND number = $3`, [tenant.id, projectId, number]));
}

test('T-CP-056 · Flow: staff raises a variation → the client approves → staff sees the decision and the contract value', { tag: ['@bug'] }, async ({ tenant, as, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const co = { number: 'CO-14', title: 'Additional scope, cleanroom pass box', costImpact: '38500000' };
  // 1. the manager raises and sends it
  const manager = await as('manager');
  const form = await openRaise(manager, pa.id);
  await fillRaise(form, { number: co.number, title: co.title, costImpact: '3,85,000' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${co.number} raised as a draft.`);
  await manager.goto(pagePath(pa.id));
  const send = await sendForm(manager, co.number);
  await submitAndWait(manager, send.getByRole('button', { name: 'Send for review' }));
  await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('In review');
  const id = await coId(tenant, pa.id, co.number);
  expect((await coRow(tenant.id, id)).state).toBe('pending_review');
  // the client has nothing yet (J-12)
  const before = await asUser(ca.email, 'client-portal');
  await open(before, projectUrl(pa.id, 'variations'));
  await expect(before.locator('main').getByText(co.number)).toHaveCount(0);
  await settleChain(tenant, 'change_order', id);
  await manager.reload();
  await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('Waiting for client');
  expect((await coRow(tenant.id, id)).state).toBe('pending_client');

  // 2. the client sees it under sign-off
  const portal = await asUser(ca.email, 'client-portal');
  await open(portal, projectUrl(pa.id, 'variations'));
  const c = await readyCard(portal, co.number);
  await expect(c.locator('div.num span.num')).toHaveText('₹3,85,000.00');
  await expect(c.locator('div.num small')).toHaveText('added to your contract value');

  // 3. the client signs and approves
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(portal, approveButton(c, co.number));
  if (isOpen('CF-PTL-01')) {
    await expect.poll(async () => (await noticesOf(c)).some((t) => INTERNAL_NOTICE.test(t))).toBe(true);
    expect((await coRow(tenant.id, id)).state).toBe('pending_client');
  } else {
    await expect.poll(async () => (await coRow(tenant.id, id)).state).toBe('client_approved');
    const row = await coRow(tenant.id, id);
    // the signatory as typed is `signedBy` (RPT-C-28)
    expect(row.signedBy).toBe('Rukmini Menon');
    await expect(decidedRow(portal, co.number).locator('.pill')).toHaveText('You signed off');
    await expectSuccessNotice(portal, 'Approved and recorded.');
    await portal.reload();
    await expect(decidedRow(portal, co.number).locator('.pill')).toHaveText('You signed off');
    await expect(card(portal, co.number)).toHaveCount(0);
  }

  // 4. the manager reloads Change orders and the project header
  await manager.goto(pagePath(pa.id));
  const header = manager.locator('header.pgh p.ps .nowrap');
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('Waiting for client');
      await expect(staffStatValue(manager, 'Contract, with signed-off variations')).toHaveText('₹6,40,00,000.00');
      await expect(header).toHaveText('contract ₹6,40,00,000.00');
    },
    fixed: async () => {
      await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('Signed off');
      // unobserved until CF-PTL-01 is fixed: the staff card's decided line is the signatory and the decision day (O-14: the day
      // is the UTC day while it is open)
      await expectStaffDecidedLine(manager, co.number, id, 'Rukmini Menon');
      await expect(staffStatValue(manager, 'Contract, with signed-off variations')).toHaveText('₹6,43,85,000.00');
      // the header includes the variation since RPT-F-9; this part of the fix is gated on its own ID
      if (isOpen('RPT-F-9')) await expect(header).toHaveText('contract ₹6,40,00,000.00');
      else await expect(header).toHaveText('contract ₹6,43,85,000.00');
    },
  });

  // 5. the client's Progress
  await open(portal, projectUrl(pa.id));
  if (isOpen('CF-PTL-01')) {
    // no decision was saved, so the figure is the original whatever CF-PTL-08 and RPT-F-9 do
    await expect(statValue(portal, 'Contract value')).toHaveText('₹6,40,00,000.00');
  } else {
    // CF-PTL-08 and RPT-F-9 are one line (`client-view.ts:63`): today's figure only while both are open (rule 24)
    await bugJoint(['CF-PTL-08', 'RPT-F-9'], {
      today: async () => {
        await expect(statValue(portal, 'Contract value')).toHaveText('₹6,40,00,000.00');
      },
      shared: async () => {
        await expect(portal.locator('.stats')).toContainText('₹6,43,85,000.00');
      },
    });
  }
});

test('T-CP-057 · Flow: staff raises a variation → the client declines → staff sees it', { tag: ['@bug'] }, async ({ tenant, as, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const co = { number: 'CO-15', title: 'Additional scope, gas manifold room', costImpact: '12000000' };
  const manager = await as('manager');
  const form = await openRaise(manager, pa.id);
  await fillRaise(form, { number: co.number, title: co.title, costImpact: '1,20,000' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${co.number} raised as a draft.`);
  await manager.goto(pagePath(pa.id));
  const send = await sendForm(manager, co.number);
  await submitAndWait(manager, send.getByRole('button', { name: 'Send for review' }));
  const id = await coId(tenant, pa.id, co.number);
  await settleChain(tenant, 'change_order', id);

  const portal = await asUser(ca.email, 'client-portal');
  await open(portal, projectUrl(pa.id, 'variations'));
  const c = await readyCard(portal, co.number);
  await expect(c.locator('div.num span.num')).toHaveText('₹1,20,000.00');
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(portal, declineButton(c));
  await manager.goto(pagePath(pa.id));
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect.poll(async () => (await noticesOf(c)).some((t) => INTERNAL_NOTICE.test(t))).toBe(true);
      expect((await coRow(tenant.id, id)).state).toBe('pending_client');
      await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('Waiting for client');
      await expect(card(portal, co.number)).toHaveCount(1);
    },
    fixed: async () => {
      await expect.poll(async () => (await coRow(tenant.id, id)).state).toBe('client_rejected');
      await expect(decidedRow(portal, co.number).locator('.pill')).toHaveText('You declined');
      await expectSuccessNotice(portal, 'Rejected and recorded.');
      await portal.reload();
      await expect(decidedRow(portal, co.number).locator('.pill')).toHaveText('You declined');
      await expect(card(portal, co.number)).toHaveCount(0);
      await expect(staffCard(manager, co.number).locator('.pill')).toHaveText('Declined by client');
      // the contract value is unchanged
      await expect(staffStatValue(manager, 'Contract, with signed-off variations')).toHaveText('₹6,40,00,000.00');
    },
  });
});
