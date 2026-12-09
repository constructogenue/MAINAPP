import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { rerouteActionsToDead } from '../support/dead-api';
import { blockedBehind, whileHolding } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { randomUUID } from 'node:crypto';
import {
  ERROR_PAGE,
  PROVISION,
  UNREACHABLE_BODY,
  accepted,
  asApi,
  billBody,
  billFormReady,
  billsOf,
  billsOfOrder,
  cards,
  countPosts,
  fillBill,
  formConfirmation,
  formRefusal,
  openPortal,
  requestTail,
  sendBillApi,
  sendBillClick,
  sentBill,
  vendorSide,
  workerTenant,
  type Side,
} from './_helpers';
import type { Locator, Page } from '@playwright/test';

/**
 * T-VP-058 to 061, 063 to 068 and 085 (062 is in `guards.spec.ts`): Send a bill when it is refused, repeated or raced (CTL-323, CTL-324).
 *
 * The refusal text a form draws is the server's message then "(CODE, request <id>)". The id reads "unknown"
 * while CF-RG-48 is open and the real one after, so the tail is matched as a shape (`requestTail`), never pinned
 * to either value.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

interface Ready {
  readonly va: Side;
  readonly order: { id: string; number: string };
  readonly page: Page;
  readonly form: Locator;
}

async function ready(asUser: (c: string, app: 'vendor-portal') => Promise<Page>, testId: string): Promise<Ready> {
  const va = await vendorSide(testId);
  const order = await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  return { va, order, page, form: await billFormReady(page) };
}

const crashHeading = (page: Page): Locator => page.getByRole('heading', { level: 1, name: ERROR_PAGE });

test('T-VP-058 · A bill number over 64 characters crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000); // conventions §5: a bug that crashes or hangs gets 30 s
  const { va, order, page, form } = await ready(asUser, testId);
  const long = 'PDE/RA/2026-27/'.padEnd(70, '0');
  await fillBill(form, { order: order.number, number: long, amount: '1000' });
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await answered;
  await expectNotThrottled(page);
  const rows = await billsOf(va.tenant, va.vendor.id);
  await bug('CF-PTL-09', {
    symptom: async () => {
      await expect(crashHeading(page)).toBeVisible();
      expect(rows).toEqual([]);
    },
    fixed: async () => {
      await expect(crashHeading(page)).toHaveCount(0);
      const refusal = formRefusal(form);
      await expect(refusal).toContainText('Your bill number');
      await expect(refusal).toContainText('64');
      // the typed values are kept once CF-PTL-12 (a refusal wipes the form) is fixed too
      if (!isOpen('CF-PTL-12')) await expect(form.getByLabel('Your bill number', { exact: true })).toHaveValue(long);
      expect(rows).toEqual([]);
    },
  });
});

test('T-VP-059 · A narrative over 4,000 characters crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000); // conventions §5: a bug that crashes or hangs gets 30 s
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/59', amount: '1000', narrative: 'x'.repeat(4001) });
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await answered;
  await expectNotThrottled(page);
  const rows = await billsOf(va.tenant, va.vendor.id);
  await bug('CF-PTL-09', {
    symptom: async () => {
      await expect(crashHeading(page)).toBeVisible();
      expect(rows).toEqual([]);
    },
    fixed: async () => {
      await expect(crashHeading(page)).toHaveCount(0);
      await expect(formRefusal(form)).toContainText('What this bill covers');
      expect(rows).toEqual([]);
    },
  });
});

test('T-VP-060 · E2: half a period', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/60', amount: '1000', from: '2026-09-01' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).locator('.t')).toHaveText('Give both ends of the period, or neither.');
  await expect(formRefusal(form)).toContainText('Nothing was saved.');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-061 · E2: a period that ends before it starts', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/05', amount: '1000', from: '2026-09-30', to: '2026-09-01' });
  // no wait for a POST: a fix that checks the period in the browser sends none
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  const invalid = (): Promise<boolean> =>
    form.locator('input[name="periodFrom"], input[name="periodTo"]').evaluateAll((els) => els.some((el) => (el as HTMLInputElement).matches(':invalid')));
  await expect.poll(async () => (await formRefusal(form).count()) > 0 || (await invalid())).toBe(true);
  const refused = (await formRefusal(form).count()) > 0;
  const controlInvalid = await invalid();
  const title = refused ? (await formRefusal(form).locator('.t').innerText()).trim() : '';
  const kept = { from: await form.getByLabel('From', { exact: true }).inputValue(), to: await form.getByLabel('To', { exact: true }).inputValue() };
  const rows = await billsOf(va.tenant, va.vendor.id);
  // the same body straight to the API: the refusal the form relays
  const direct = await sendBillApi(asApi(va.email), billBody(order.id, 'PDE/RA/05', '100000', { periodFrom: '2026-09-30', periodTo: '2026-09-01' }));
  await expectNotThrottled(page);
  await bug('CF-PTL-15', {
    symptom: async () => {
      // N1 (plan 60): the form sends it and the database CHECK refuses it
      expect(refused).toBe(true);
      expect(direct.status).toBe(400);
      // the generic wording is CF-RG-56's (a value only a CHECK refuses): asserted while that is open too
      if (isOpen('CF-RG-56')) {
        expect(title).toMatch(new RegExp(`^Some of the submitted values are not valid\. ${requestTail('VALIDATION_FAILED').source}$`));
        expect(direct.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
      }
      await expect(formRefusal(form)).toContainText('Nothing was saved.');
      expect(rows).toEqual([]);
    },
    fixed: async () => {
      // refused in the form naming the period (wording is the fix's), or stopped by the From/To control itself
      expect(refused || controlInvalid).toBe(true);
      if (refused) {
        expect(title).toMatch(/period/i);
        await expect(formRefusal(form)).toContainText('Nothing was saved.');
        // what was typed survives a refusal once CF-PTL-12 is fixed too
        if (!isOpen('CF-PTL-12')) expect(kept).toEqual({ from: '2026-09-30', to: '2026-09-01' });
      }
      expect(rows).toEqual([]);
    },
  });
});

test('T-VP-063 · E5: Send bill with the API unreachable', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/63', amount: '1000' });
  await rerouteActionsToDead(page, 'vendor-portal');
  await sendBillClick(page, form);
  await expect(formRefusal(form).locator('.t')).toHaveText(UNREACHABLE_BODY);
  await expect(formRefusal(form)).toContainText('Nothing was saved.');
  await expect(page.getByRole('heading', { level: 1, name: 'Your bills' })).toBeVisible();
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-064 · E6: the same bill sent from two tabs', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const order = await accepted(va);
  const a = await asUser(va.email, 'vendor-portal');
  const b = await asUser(va.email, 'vendor-portal');
  await openPortal(a, '/bills');
  await openPortal(b, '/bills');
  const formA = await billFormReady(a);
  const formB = await billFormReady(b);
  for (const form of [formA, formB]) await fillBill(form, { order: order.number, number: 'PDE/RA/06', amount: '25,000' });
  await sendBillClick(a, formA);
  await expect(formConfirmation(formA)).toHaveText('PDE/RA/06 submitted.');
  await sendBillClick(b, formB);
  const title = (await formRefusal(formB).locator('.t').innerText()).trim();
  expect(title).toMatch(new RegExp(`^you have already submitted bill PDE/RA/06 ${requestTail('CONFLICT').source}$`));
  await expect(formRefusal(formB)).toContainText('Nothing was saved.');
  expect((await billsOf(va.tenant, va.vendor.id)).map((x) => x.billNumber)).toEqual(['PDE/RA/06']);
  await expectNotThrottled(a);
  await expectNotThrottled(b);
});

test('T-VP-065 · E7: a double click on Send bill makes one bill', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/07', amount: '1000' });
  const posts = countPosts(page);
  const send = form.getByRole('button', { name: /Send bill|Sending…/ });
  // hold the first action POST until the test releases it; hold a second until the first has answered
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let firstAnswered: () => void = () => undefined;
  const firstDone = new Promise<void>((r) => {
    firstAnswered = r;
  });
  let n = 0;
  await page.route(
    (url) => url.origin === 'http://localhost:3002' && url.pathname === '/bills',
    async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      n += 1;
      if (n === 1) {
        await gate;
        const response = await route.fetch();
        firstAnswered();
        return route.fulfill({ response });
      }
      await firstDone;
      return route.continue();
    },
  );
  await send.dblclick();
  const pending = form.getByRole('button', { name: 'Sending…', exact: true });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  release();
  await expect(formConfirmation(form)).toHaveText('PDE/RA/07 submitted.');
  const sentPosts = await posts.settled();
  // One POST: a plain success. Two POSTs carry the form's one idempotency key, so the second is answered after the
  // first and replays its 201: the form ends on the same confirmation, with still one row. A second row is a
  // duplicate bill and fails here, naming it.
  expect(sentPosts, `${String(sentPosts)} POSTs were sent`).toBeLessThanOrEqual(2);
  await expect(formConfirmation(form)).toHaveText('PDE/RA/07 submitted.');
  const rows = await billsOf(va.tenant, va.vendor.id);
  expect(rows.map((r) => r.billNumber), `one click, one bill (${String(sentPosts)} POSTs sent): a second row is a duplicate bill`).toEqual(['PDE/RA/07']);
  await expect(form.getByRole('button', { name: 'Send bill', exact: true })).toBeEnabled();
  await page.reload();
  await expect(cards(page)).toHaveCount(1);

  // the API half, deterministically: hold the order row, so the first request is queued behind it while the
  // second arrives, then release and repeat
  const key = randomUUID();
  const body = billBody(order.id, 'PDE/RA/07B', '100000');
  const api = asApi(va.email);
  const held = await whileHolding(
    'race two POSTs sharing one Idempotency-Key: the bill insert queues behind the order row it references',
    va.tenant.id,
    `SELECT id FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [order.id],
    async (holderPid) => {
      const inFlight = sendBillApi(api, body, key);
      await expect.poll(() => blockedBehind(holderPid), { message: 'the first POST is queued behind the held order row' }).toBeGreaterThanOrEqual(1);
      const second = await sendBillApi(api, body, key);
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'CONFLICT', message: 'A request with this Idempotency-Key is still being processed. Try again shortly.' });
      // wrapped: an async function would otherwise wait for the request the held lock is blocking
      return { inFlight };
    },
  );
  const first = await held.inFlight;
  expect(first.status, first.body === undefined ? '' : JSON.stringify(first.body)).toBe(201);
  const replay = await sendBillApi(api, body, key);
  expect(replay.status).toBe(201);
  expect(replay.headers.get('idempotent-replayed')).toBe('true');
  expect(replay.body).toEqual(first.body);
  const different = await sendBillApi(api, billBody(order.id, 'PDE/RA/07C', '100000'), key);
  expect(different.status).toBe(422);
  expect(different.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'This Idempotency-Key was used for a different request. Use a new key for a new request.' });
  expect((await billsOfOrder(va.tenant, order.id)).map((r) => r.billNumber).sort()).toEqual(['PDE/RA/07', 'PDE/RA/07B']);
  await expectNotThrottled(page);
});

test('T-VP-066 · E8: a refused bill wipes the form', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await sentBill(va, order.id, 'PDE/RA/06', '2500000');
  await fillBill(form, { order: order.number, number: 'PDE/RA/06', amount: '25,000', from: '2026-09-01', to: '2026-09-30', narrative: 'Second running bill' });
  await sendBillClick(page, form);
  const refusedTitle = (await formRefusal(form).locator('.t').innerText()).trim();
  expect(refusedTitle).toMatch(new RegExp(`^you have already submitted bill PDE/RA/06 ${requestTail('CONFLICT').source}$`));
  const values = {
    order: await form.getByLabel('For order', { exact: true }).inputValue(),
    number: await form.getByLabel('Your bill number', { exact: true }).inputValue(),
    amount: await form.getByLabel('Amount', { exact: true }).inputValue(),
    from: await form.getByLabel('From', { exact: true }).inputValue(),
    to: await form.getByLabel('To', { exact: true }).inputValue(),
    narrative: await form.getByLabel('What this bill covers', { exact: true }).inputValue(),
  };
  await expectNotThrottled(page);
  await bug('CF-PTL-12', {
    symptom: async () => expect(values).toEqual({ order: '', number: '', amount: '', from: '', to: '', narrative: '' }),
    fixed: async () =>
      expect(values).toEqual({ order: order.id, number: 'PDE/RA/06', amount: '25,000', from: '2026-09-01', to: '2026-09-30', narrative: 'Second running bill' }),
  });
  expect((await billsOf(va.tenant, va.vendor.id)).map((r) => r.billNumber)).toEqual(['PDE/RA/06']);
});

test('T-VP-067 · The same bill number in a different letter case is accepted twice', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/INV/2026-27/045', amount: '1,18,000' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText('PDE/INV/2026-27/045 submitted.');
  await fillBill(form, { order: order.number, number: 'pde/inv/2026-27/045', amount: '1,18,000' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).or(formConfirmation(form))).toBeVisible();
  const refused = await formRefusal(form).count();
  const title = refused === 1 ? (await formRefusal(form).locator('.t').innerText()).trim() : '';
  const rows = await billsOf(va.tenant, va.vendor.id);
  await expectNotThrottled(page);
  await bug('D-03', {
    symptom: async () => {
      expect(refused).toBe(0);
      await expect(formConfirmation(form)).toHaveText('pde/inv/2026-27/045 submitted.');
      expect(rows.map((r) => r.billNumber)).toEqual(['PDE/INV/2026-27/045', 'pde/inv/2026-27/045']);
      await page.reload();
      await expect(cards(page)).toHaveCount(2);
    },
    fixed: async () => {
      expect(title).toMatch(/^you have already submitted bill pde\/inv\/2026-27\/045/i);
      expect(rows).toHaveLength(1);
    },
  });
});

test('T-VP-068 · A trailing space does not make a second bill', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await sentBill(va, order.id, 'PDE/INV/2026-27/046', '11800000');
  await fillBill(form, { order: order.number, number: 'PDE/INV/2026-27/046 ', amount: '1,18,000' });
  await sendBillClick(page, form);
  const title = (await formRefusal(form).locator('.t').innerText()).trim();
  expect(title).toMatch(new RegExp(`^you have already submitted bill PDE/INV/2026-27/046 ${requestTail('CONFLICT').source}$`));
  expect(await billsOf(va.tenant, va.vendor.id)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-VP-085 · A form submitted after the session ended', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/85', amount: '1000' });
  await page.context().clearCookies();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await answered;
  // the form's refusal, a crash, or (a fix that sends the person to sign in) the sign-in page
  await expect
    .poll(async () => (await formRefusal(form).count()) + (await crashHeading(page).count()) + (page.url().includes('/sign-in') ? 1 : 0))
    .toBeGreaterThan(0);
  // N-12 (a crash, lost input) does not reach the portal: the action answers in the form
  expect(await crashHeading(page).count()).toBe(0);
  const redirected = page.url().includes('/sign-in');
  const shown = redirected ? '' : (await formRefusal(form).innerText()).replace(/\s+/g, ' ');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
  // The plan expects "a message that the session has ended or needs signing in". Two defects bear on it (rule 24).
  // CF-RG-47: the request carries no credential (`apps/vendor-portal/lib/api.ts:48-51` sends no Authorization
  // header) and the API answers as it does to anybody unidentified, 403 TENANT_NOT_RESOLVED; the contract's answer
  // for no credential is 401 AUTH_REQUIRED (AUTH_INVALID is for a bad one). CF-RG-74: the portal relays the API's
  // message and never tells the person to sign in.
  // Both open: today's exact text. Once either closes, only what every fix shares: no crash, no row (above), and
  // the part that fix owns. The one-open branches are not observed.
  const signInWording = (): boolean => redirected || /sign in|signed in|session/i.test(shown);
  const bearsTail = (): void => {
    if (!redirected) expect(shown).toMatch(/\(AUTH_REQUIRED, request [^)]+\)/);
  };
  await bug(['CF-RG-47', 'CF-RG-74'], {
    symptom: async () => {
      if (isOpen('CF-RG-47') && isOpen('CF-RG-74')) {
        expect(redirected).toBe(false);
        expect(shown).toMatch(new RegExp(`^No organisation could be determined for this request\. ${requestTail('TENANT_NOT_RESOLVED').source} Nothing was saved\.$`));
        return;
      }
      // unobserved: only one of the two is open
      if (!isOpen('CF-RG-74')) expect(signInWording()).toBe(true);
      if (!isOpen('CF-RG-47')) bearsTail();
    },
    fixed: async () => {
      expect(signInWording()).toBe(true);
      bearsTail();
    },
  });
});
