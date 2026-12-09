import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { rerouteActionsToDead } from '../support/dead-api';
import { expectNotThrottled } from '../support/throttle';
import {
  UNREACHABLE_BODY,
  acceptButton,
  acceptanceRows,
  answer,
  card,
  cards,
  countPosts,
  issued,
  linkVendor,
  makeVendor,
  openPortal,
  orderIn,
  sub,
  TWO_LINES,
  vendorSide,
  PROVISION,
  workerTenant,
} from './_helpers';
import type { Locator, Page } from '@playwright/test';

/**
 * T-VP-022 to 026: answering an order on the Orders screen (CTL-316): Accept, Decline, a second answer, a
 * double click and an unreachable API.
 *
 * T-VP-022's two-vendor case is `bug('CF-RG-44')`: the ID was fixed on 2026-10-21 and left `OPEN_BUGS`, so
 * only its `fixed` branch runs; the symptom is written from the entry's Actual and cannot be observed here.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

/** Click a button on a card and wait for the server action's answer. */
async function press(page: Page, button: Locator): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/');
  await button.click();
  await answered;
}

test('T-VP-022 · Accept an approved order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const first = await issued(va);
  const second = await issued(va);
  expect(first.gross).toBe('21476000');
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(sub(page)).toHaveText('2 need your answer');
  const one = card(page, first.number);
  await expect(one.locator('.amt small')).toContainText('total ₹2,14,760.00');
  await press(page, await acceptButton(one));

  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(one.locator('.row .pill'), pass).toHaveText('Accepted');
    await expect(one.locator('.row .pill.ok'), pass).toHaveCount(1);
    await expect(one.getByRole('link', { name: 'See lines' }), pass).toHaveCount(1);
    await expect(one.getByRole('button', { name: 'Accept' }), pass).toHaveCount(0);
    await expect(one.getByRole('button', { name: 'Decline' }), pass).toHaveCount(0);
    // the other order is still waiting, and the header counted only it
    await expect(sub(page), pass).toHaveText('1 needs your answer');
    await expect(card(page, second.number).getByRole('button', { name: 'Accept' }), pass).toHaveCount(1);
  }
  const rows = await acceptanceRows(tenant, first.id);
  expect(rows).toEqual([{ decision: 'accepted', vendorId: va.vendor.id, decidedBy: va.principalId, remarks: '' }]);
  expect(await acceptanceRows(tenant, second.id)).toEqual([]);

  // a login linked to two vendors accepts an approved order of each (CF-RG-44)
  const vb = await makeVendor(tenant, testId, 'Sthambhan Steel Fabricators', { state: '29', key: 'b' });
  await linkVendor(va, vb);
  const theirs = await orderIn(tenant, 'approved', { vendorId: vb.id, lines: TWO_LINES });
  await page.reload();
  await bug('CF-RG-44', {
    symptom: async () => {
      // Unobserved: fixed on 2026-10-21, so this cannot run on this stack. From the entry's Actual: the login's
      // accept for the order of the linked vendor with the higher id is refused 409 "that order was not issued to you".
      const higher = [va.vendor.id, vb.id].sort()[1] === va.vendor.id ? second : theirs;
      const res = await answer(va.api, higher.id, 'accepted');
      expect({ status: res.status, message: (res.body as unknown as { message: string }).message }).toEqual({ status: 409, message: 'that order was not issued to you' });
    },
    fixed: async () => {
      for (const [po, vendorId] of [
        [second, va.vendor.id],
        [theirs, vb.id],
      ] as const) {
        const c = card(page, po.number);
        await press(page, await acceptButton(c));
        await expect(c.locator('.row .pill'), po.number).toHaveText('Accepted');
        expect(await acceptanceRows(tenant, po.id), po.number).toEqual([{ decision: 'accepted', vendorId, decidedBy: va.principalId, remarks: '' }]);
      }
    },
  });
  await expectNotThrottled(page);
});

test('T-VP-023 · Decline an approved order', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const po = await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  const decline = one.getByRole('button', { name: 'Decline', exact: true });
  await expect(decline).toBeVisible();
  const accept = await acceptButton(one); // the form is React's once Accept is
  await expect(accept).toBeEnabled();
  await press(page, decline);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(one.locator('.row .pill'), pass).toHaveText('Declined');
    await expect(one.locator('.row .pill.bad'), pass).toHaveCount(1);
    await expect(one.getByRole('link', { name: 'See lines' }), pass).toHaveCount(1);
    await expect(one.getByRole('button', { name: 'Decline' }), pass).toHaveCount(0);
    await expect(one.getByRole('button', { name: 'Accept' }), pass).toHaveCount(0);
  }
  expect(await acceptanceRows(tenant, po.id)).toEqual([{ decision: 'rejected', vendorId: va.vendor.id, decidedBy: va.principalId, remarks: '' }]);
  await expectNotThrottled(page);
});

test('T-VP-024 · E6: a second answer is a second fact, and the latest shows', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const po = await issued(va);
  expectStatus(await answer(va.api, po.id, 'accepted'), 201, 'first answer');
  const second = await answer(va.api, po.id, 'rejected');
  expect(second.status).toBe(201);
  const rows = await acceptanceRows(tenant, po.id);
  expect(rows.map((r) => r.decision)).toEqual(['accepted', 'rejected']);
  // append-only by privilege, not by convention: the runtime role can read and insert, and nothing else
  const grants = await db.one(
    `SELECT has_table_privilege('app_runtime', 'procurement.purchase_order_acceptances', 'SELECT') AS s,
            has_table_privilege('app_runtime', 'procurement.purchase_order_acceptances', 'INSERT') AS i,
            has_table_privilege('app_runtime', 'procurement.purchase_order_acceptances', 'UPDATE') AS u,
            has_table_privilege('app_runtime', 'procurement.purchase_order_acceptances', 'DELETE') AS d`,
  );
  expect(grants).toEqual({ s: true, i: true, u: false, d: false });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(card(page, po.number).locator('.row .pill')).toHaveText('Declined');
  await expectNotThrottled(page);
});

test('T-VP-025 · E7: a double click on Accept writes one answer', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const po = await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  const accept = await acceptButton(one);
  const posts = countPosts(page);
  // hold the action's POST, so the pending state can be seen and not guessed at
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route(
    (url) => url.origin === 'http://localhost:3002' && url.pathname === '/',
    async (route) => {
      if (route.request().method() === 'POST') await gate;
      await route.continue();
    },
  );
  await accept.dblclick();
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled();
  await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeDisabled();
  expect(await acceptanceRows(tenant, po.id)).toEqual([]);
  release();
  await expect(one.locator('.row .pill')).toHaveText('Accepted');
  const sent = await posts.settled();
  const rows = await acceptanceRows(tenant, po.id);
  // one click reached the server, or two did and the second is the settled outcome; the plan's row is one answer
  // a double click that writes twice is a duplicate answer and fails here, never passes in a two-POST branch
  expect({ posts: sent, answers: rows.map((r) => r.decision) }, 'one click, one answer: a second row is a duplicate answer').toEqual({ posts: 1, answers: ['accepted'] });
  await page.reload();
  await expect(one.locator('.row .pill')).toHaveText('Accepted');
  await expectNotThrottled(page);
});

test('T-VP-026 · E5: Accept with the API unreachable', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const po = await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  const accept = await acceptButton(one);
  await rerouteActionsToDead(page, 'vendor-portal');
  await press(page, accept);
  await expect(one.locator('form.row span.muted')).toHaveText(UNREACHABLE_BODY);
  // the page is still there and the card still offers the answer
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeEnabled();
  await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeEnabled();
  await expect(cards(page)).toHaveCount(1);
  expect(await acceptanceRows(tenant, po.id)).toEqual([]);
  await expectNotThrottled(page);
});
