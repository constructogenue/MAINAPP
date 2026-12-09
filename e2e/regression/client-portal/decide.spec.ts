import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { blockedBehind, whileHolding } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import {
  UNREACHABLE_BODY,
  approveButton,
  asClient,
  card,
  clientLogin,
  coRow,
  countPosts,
  decidePath,
  decidedRow,
  declineButton,
  expectApiNotThrottled,
  expectCrashPage,
  expectDecidedDay,
  expectSuccessNotice,
  expectNoCrash,
  makeProject,
  noticesOf,
  open,
  padTo,
  pressDecision,
  projectUrl,
  readyCard,
  setProjectState,
  signatory,
  staff,
  staffDecide,
  waitingCO,
  type ChangeOrderWire,
  type Proj,
  principalId,
  userOf,
} from './_helpers';
import type { Locator, Page } from '@playwright/test';
import type { Tenant } from '../support/tenants';

/**
 * T-CP-038, 039, 041 to 049: deciding a variation in the client portal (CTL-337), the form `DecideVariationForm`.
 *
 * Plan deviations written once:
 * - **The success notice is CF-RG-23's.** "Approved and recorded." and "Rejected and recorded." live in the decision form's
 *   own state, and the form unmounts when the card leaves "Needs your sign-off" (`actions.ts:52-53`). It is latent behind
 *   CF-PTL-01 (no decision is ever saved), so each CF-PTL-01 fixed branch asserts it through `expectSuccessNotice`, whose
 *   symptom (no such text once the row is Decided) is written from the source and cannot be observed today.
 * - **CO-12, CO-13 and CO-14 of T-CP-048.** One change order for each thing the row tests, so none sees another's decision:
 *   CO-12 for the disabled-while-pending buttons (one gated click), CO-13 for the double click, CO-14 for the API race.
 * - **The form carries no idempotency key**, so `formHydrated` cannot be used; the Approve button's own hydration is the signal
 *   (`readyCard`).
 */

const INTERNAL_NOTICE = /^Something went wrong on our side\. \(INTERNAL, request [0-9a-f-]{36}\)$/;
// CF-PTL-10's Actual. The portal's 409 body carries `requestId: "unknown"` while CF-RG-48 is open (`portal.ts` reads the
// request-id header the request does not have); once it is fixed the notice carries the real id.
const STALE_NOTICE = (): RegExp =>
  isOpen('CF-RG-48')
    ? /^this change order was modified by someone else \(expected version 2, found 3\) \(CONFLICT, request unknown\)$/
    : /^this change order was modified by someone else \(expected version 2, found 3\) \(CONFLICT, request [0-9a-f-]{36}\)$/;

interface Setup {
  readonly tenant: Tenant;
  readonly pa: Proj;
  readonly email: string;
  readonly co: ChangeOrderWire;
  readonly coId: string;
  readonly version: number;
}

async function setup(tenant: Tenant, testId: string, co: { number: string; title: string; costImpact: string }): Promise<Setup> {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const made = await waitingCO(staff(tenant, 'admin'), pa.id, co);
  return { tenant, pa, email: ca.email, co: made, coId: made.id, version: made.version };
}

/** No decision is stored: state, version, signatory and time are as `waitingCO` left them. */
const unchanged = async (s: Setup): Promise<void> => {
  const row = await coRow(s.tenant.id, s.coId);
  expect([row.state, row.version, row.decidedBy, row.decidedAt]).toEqual(['pending_client', s.version, null, null]);
};

async function openCard(page: Page, s: Setup, number: string): Promise<Locator> {
  await open(page, projectUrl(s.pa.id, 'variations'));
  return readyCard(page, number);
}

test('T-CP-038 · Approve a variation', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  expect(s.version).toBe(2);
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  await signatory(c).fill('Rukmini Menon');
  const first = await pressDecision(page, approveButton(c, 'CO-03'));
  expect(first.status).toBe(200);
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(c.locator('.notice.bad')).toHaveText(INTERNAL_NOTICE);
      // React resets the form after the action (CF-PTL-12): the signatory is gone
      await expect(signatory(c)).toHaveValue(isOpen('CF-PTL-12') ? '' : 'Rukmini Menon');
      await expect(card(page, 'CO-03')).toHaveCount(1);
      await unchanged(s);
      // the field is `required` and was wiped, so it is retyped; the retry is refused the same way
      await signatory(c).fill('Rukmini Menon');
      await pressDecision(page, approveButton(c, 'CO-03'));
      await expect(c.locator('.notice.bad')).toHaveText(INTERNAL_NOTICE);
      await unchanged(s);
      await page.reload();
      await expect(card(page, 'CO-03')).toHaveCount(1);
    },
    fixed: async () => {
      await expect.poll(async () => (await coRow(tenant.id, s.coId)).state).toBe('client_approved');
      const row = await coRow(tenant.id, s.coId);
      // the signatory as typed is `signedBy`; `decidedBy` is who recorded it, here the client's own login (RPT-C-28)
      expect([row.signedBy, row.version]).toEqual(['Rukmini Menon', 3]);
      expect(row.decidedBy).toBe(await principalId(tenant, s.email));
      expect(row.decidedAt).not.toBeNull();
      await expect(card(page, 'CO-03')).toHaveCount(0);
      await expect(decidedRow(page, 'CO-03').locator('.pill')).toHaveText('You signed off');
      await expectDecidedDay(page, tenant.id, s.coId, 'CO-03');
      await expectSuccessNotice(page, 'Approved and recorded.');
      await page.reload();
      await expect(decidedRow(page, 'CO-03').locator('.pill')).toHaveText('You signed off');
      await expectDecidedDay(page, tenant.id, s.coId, 'CO-03');
      await expect(card(page, 'CO-03')).toHaveCount(0);
    },
  });

  // on a closed project a variation still waiting stays listed, and offers nothing that would only be refused
  await waitingCO(staff(tenant, 'admin'), s.pa.id, { number: 'CO-04', title: 'Joinery revision', costImpact: '100000' });
  await setProjectState(tenant, s.pa, 'closed');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'straight away') await open(page, projectUrl(s.pa.id, 'variations'));
    else await page.reload();
    const late = card(page, 'CO-04');
    await expect(late, pass).toContainText('This project has closed, so this variation can no longer be decided.');
    await expect(late.getByRole('button'), pass).toHaveCount(0);
  }
});

test('T-CP-039 · Decline a variation', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-09', title: 'Extra pass box', costImpact: '6250000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-09');
  await expect(c.locator('div.num span.num')).toHaveText('₹62,500.00');
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(page, declineButton(c));
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(c.locator('.notice.bad')).toHaveText(INTERNAL_NOTICE);
      await expect(signatory(c)).toHaveValue(isOpen('CF-PTL-12') ? '' : 'Rukmini Menon');
      await unchanged(s);
    },
    fixed: async () => {
      await expect.poll(async () => (await coRow(tenant.id, s.coId)).state).toBe('client_rejected');
      const stored = await coRow(tenant.id, s.coId);
      // the signatory as typed is `signedBy`, recorded by the client's own login (RPT-C-28)
      expect([stored.version, stored.signedBy]).toEqual([3, 'Rukmini Menon']);
      expect(stored.decidedBy).toBe(await principalId(tenant, s.email));
      const row = decidedRow(page, 'CO-09');
      await expect(row.locator('.pill')).toHaveText('You declined');
      await expect(row.locator('.pill')).toHaveAttribute('class', 'pill');
      await expectDecidedDay(page, tenant.id, s.coId, 'CO-09');
      await expectSuccessNotice(page, 'Rejected and recorded.');
      await page.reload();
      await expect(decidedRow(page, 'CO-09').locator('.pill')).toHaveText('You declined');
      await expectDecidedDay(page, tenant.id, s.coId, 'CO-09');
      await expect(card(page, 'CO-09')).toHaveCount(0);
    },
  });
});

test('T-CP-041 · E1: an empty signatory is stopped by the browser', async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  // A 2 s `waitForRequest` proves an ABSENCE: it can only time out if no POST is sent. The window is a bounded wait, not a
  // measured one, so a POST that took longer than 2 s would pass unseen; the browser's own validation stops the submit at once.
  const sent = page.waitForRequest((r) => r.method() === 'POST', { timeout: 2_000 }).then(() => true, () => false);
  await approveButton(c, 'CO-03').click();
  expect(await signatory(c).evaluate((el) => el.matches(':invalid'))).toBe(true);
  expect(await sent, 'a POST was sent').toBe(false);
  await expectApiNotThrottled();
  await unchanged(s);
});

test('T-CP-042 · E1: a signatory of spaces gets the action\'s refusal', async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  await signatory(c).fill('   ');
  await pressDecision(page, approveButton(c, 'CO-03'));
  await expect(c.locator('.notice.bad')).toHaveText('Please record who is signing.');
  await expectNoCrash(page);
  // no decision is stored. While CF-PTL-01 is open no decision persists whatever the action does, so the exact notice above
  // (a message only the action's own check writes, never the API's 500) is what proves it refused before calling the API.
  await unchanged(s);
});

test('T-CP-043 · E2: a tampered version field', async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  await c.locator('input[name="expectedVersion"]').evaluate((el) => {
    (el as HTMLInputElement).value = 'abc';
  });
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(page, approveButton(c, 'CO-03'));
  await expect(c.locator('.notice.bad')).toHaveText('Version: "abc" is not a number');
  await expectNoCrash(page);
  await unchanged(s);
});

test('T-CP-044 · E3: a 200-character signatory', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  const name = padTo('Rukmini Menon ', 200, 'M');
  expect(name).toHaveLength(200);
  await signatory(c).fill(name);
  await pressDecision(page, approveButton(c, 'CO-03'));
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(c.locator('.notice.bad')).toHaveText(INTERNAL_NOTICE);
      await unchanged(s);
    },
    fixed: async () => {
      await expect.poll(async () => (await coRow(tenant.id, s.coId)).state).toBe('client_approved');
      const row = await coRow(tenant.id, s.coId);
      // the signatory as typed is `signedBy` (RPT-C-28)
      expect(row.signedBy).toBe(name);
      expect(row.signedBy?.length).toBe(200);
      await expect(decidedRow(page, 'CO-03').locator('.pill')).toHaveText('You signed off');
      await expectSuccessNotice(page, 'Approved and recorded.');
      await page.reload();
      await expect(decidedRow(page, 'CO-03').locator('.pill')).toHaveText('You signed off');
      await expect(card(page, 'CO-03')).toHaveCount(0);
    },
  });
});

test('T-CP-045 · E3: a signatory over 200 characters crashes the page', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  const name = padTo('Rukmini Menon ', 210, 'M');
  await signatory(c).fill(name);
  await approveButton(c, 'CO-03').click();
  await bug('CF-PTL-09', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      // the plan row: one refusal notice, no crash page, the variation unchanged (its wording belongs to the fix)
      await expectNoCrash(page);
      await expect(c.locator('.notice.bad')).toHaveCount(1);
      // the typed name is kept, once CF-PTL-12 (the wipe) is fixed too
      if (!isOpen('CF-PTL-12')) await expect(signatory(c)).toHaveValue(name);
    },
  });
  await unchanged(s);
});

test('T-CP-046 · E5: deciding with the API unreachable', async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-03');
  await rerouteActionsToDead(page, 'client-portal');
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(page, approveButton(c, 'CO-03'));
  await expect(c.locator('.notice.bad')).toHaveText(UNREACHABLE_BODY);
  await expectNoCrash(page);
  await expect(card(page, 'CO-03')).toHaveCount(1);
  await unchanged(s);
});

/** The stale page of T-CP-047 and 049: CA has the card open at version 2 while staff record the decision (version 3). */
async function stale(tenant: Tenant, testId: string, asUser: (c: string, app: 'client-portal') => Promise<Page>): Promise<{ s: Setup; page: Page; c: Locator }> {
  const s = await setup(tenant, testId, { number: 'CO-11', title: 'Additional scope, MEP', costImpact: '4720000' });
  expect(s.version).toBe(2);
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-11');
  // recording a client's decision needs `record_client_decision`, a director's (RPT-C-28)
  await staffDecide(staff(tenant, 'director'), s.co, 'approve', 'By email, 28/09/2026', staff(tenant, 'site'));
  const after = await coRow(tenant.id, s.coId);
  // the director recorded it, as typed by the signatory (RPT-C-28)
  expect([after.state, after.version, after.signedBy]).toEqual(['client_approved', 3, 'By email, 28/09/2026']);
  expect(after.decidedBy).toBe(await principalId(tenant, userOf(tenant, 'director')));
  return { s, page, c };
}

test('T-CP-047 · E6: a stale decision is refused, and every retry is refused again', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const { s, page, c } = await stale(tenant, testId, asUser);
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(page, approveButton(c, 'CO-11'));
  await bug('CF-PTL-10', {
    symptom: async () => {
      // the refusal is CF-PTL-10's Actual: the card stays under sign-off with its old hidden version
      await expect(c.locator('.notice.bad')).toHaveText(STALE_NOTICE());
      await expect(card(page, 'CO-11')).toHaveCount(1);
      // the refusal wiped the required field (CF-PTL-12), so it is retyped; the retry is refused again
      if (isOpen('CF-PTL-12')) await expect(signatory(c)).toHaveValue('');
      await signatory(c).fill('Rukmini Menon');
      await pressDecision(page, approveButton(c, 'CO-11'));
      await expect(c.locator('.notice.bad')).toHaveText(STALE_NOTICE());
      await expect(card(page, 'CO-11')).toHaveCount(1);
    },
    fixed: async () => {
      // the list reloads after the refusal: the staff decision is under Decided and the form is gone with its notice
      await expect(card(page, 'CO-11')).toHaveCount(0);
      await expect(decidedRow(page, 'CO-11').locator('.pill')).toHaveText('You signed off');
    },
  });
  // either way the staff decision stands and is not decided twice
  const row = await coRow(tenant.id, s.coId);
  // the director recorded it, as typed by the signatory (RPT-C-28)
  expect([row.state, row.version, row.signedBy]).toEqual(['client_approved', 3, 'By email, 28/09/2026']);
  expect(row.decidedBy).toBe(await principalId(tenant, userOf(tenant, 'director')));
});

test('T-CP-049 · E8: a refused decision wipes the signatory', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const { s, page, c } = await stale(tenant, testId, asUser);

  // Plan deviation: the wipe is read on a refusal that keeps the card mounted (the tampered version of T-CP-043, refused by the
  // action before the API), not only on the stale 409. A fix of CF-PTL-10 reloads the list after the 409 and removes the card
  // and its field, so on the 409 alone CF-PTL-12's branches would go dark; here they stay live whatever CF-PTL-10 does.
  await signatory(c).fill('Rukmini Menon');
  await c.locator('input[name="expectedVersion"]').evaluate((el) => {
    (el as HTMLInputElement).value = 'abc';
  });
  await pressDecision(page, approveButton(c, 'CO-11'));
  await expect(c.locator('.notice.bad')).toHaveText('Version: "abc" is not a number');
  await bug('CF-PTL-12', {
    symptom: async () => {
      await expect(signatory(c)).toHaveValue('');
    },
    fixed: async () => {
      await expect(signatory(c)).toHaveValue('Rukmini Menon');
    },
  });

  // then the stale 409 of the plan row: its notice is CF-PTL-10's, and once the list reloads the card and notice are gone.
  // The hidden version is put back to the page's own (2) in case a fix keeps typed values, tampered version included.
  await c.locator('input[name="expectedVersion"]').evaluate((el, v) => {
    (el as HTMLInputElement).value = v;
  }, String(s.version));
  await signatory(c).fill('Rukmini Menon');
  await pressDecision(page, approveButton(c, 'CO-11'));
  if (isOpen('CF-PTL-10')) await expect(c.locator('.notice.bad')).toHaveText(STALE_NOTICE());
  else await expect(decidedRow(page, 'CO-11').locator('.pill')).toHaveText('You signed off');
  const row = await coRow(tenant.id, s.coId);
  // the director recorded it, as typed by the signatory (RPT-C-28)
  expect([row.state, row.version, row.signedBy]).toEqual(['client_approved', 3, 'By email, 28/09/2026']);
  expect(row.decidedBy).toBe(await principalId(tenant, userOf(tenant, 'director')));
});

test('T-CP-048 · E7: a double click on Approve decides once', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const s = await setup(tenant, testId, { number: 'CO-12', title: 'Additional scope, MEP', costImpact: '4720000' });
  const admin = staff(tenant, 'admin');
  const dbl = await waitingCO(admin, s.pa.id, { number: 'CO-13', title: 'Second additional scope', costImpact: '1500000' });
  const race = await waitingCO(admin, s.pa.id, { number: 'CO-14', title: 'Third additional scope', costImpact: '2500000' });
  const page = await asUser(s.email, 'client-portal');
  const c = await openCard(page, s, 'CO-12');

  // Both buttons are disabled while the action is pending: the POST is held in the browser until the test has looked.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route('**/projects/**', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await gate;
    return route.continue();
  });
  await signatory(c).fill('Rukmini Menon');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await approveButton(c, 'CO-12').click();
  await expect(approveButton(c, 'CO-12')).toBeDisabled();
  await expect(declineButton(c)).toBeDisabled();
  release();
  await answered;
  await page.unroute('**/projects/**');

  // then the double click proper, on CO-13: every action POST is counted and every one must have been answered
  const again = card(page, 'CO-13');
  await expect(again).toHaveCount(1);
  const sent = countPosts(page);
  let answeredCount = 0;
  const bodies: Array<Promise<string>> = [];
  // the answers are read inside a route (a response body is gone once the page navigates after the action)
  await page.route('**/projects/**', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    bodies.push(response.text());
    answeredCount += 1;
    return route.fulfill({ response });
  });
  await signatory(again).fill('Rukmini Menon');
  await approveButton(again, 'CO-13').dblclick();
  await expect.poll(sent).toBeGreaterThanOrEqual(1);
  await expect.poll(() => answeredCount, { message: 'every POST the double click sent has been answered' }).toBe(sent());
  const posts = sent();
  expect([1, 2], `the double click sent ${String(posts)} POSTs`).toContain(posts);

  // the API half: two concurrent decides at the same version, made to overlap on the row (not by luck)
  const client = asClient(s.email);
  const results = await whileHolding(
    'fence the two concurrent client decisions on one change order, so both read the same version before either writes (CF-PTL-01)',
    tenant.id,
    `SELECT 1 FROM projects.change_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [race.id],
    async (holder) => {
      const body = { decision: 'approve', signedBy: 'Rukmini Menon', expectedVersion: race.version };
      const a = client.post<{ code?: string; message?: string }>(decidePath(s.pa.id, race.id), body);
      const b = client.post<{ code?: string; message?: string }>(decidePath(s.pa.id, race.id), body);
      await expect.poll(async () => blockedBehind(holder), { timeout: 15_000, message: 'both decisions should be queued behind the held row' }).toBe(2);
      return [a, b] as const;
    },
  );
  const [ra, rb] = await Promise.all(results);
  await expectApiNotThrottled();
  const raceRow = await coRow(tenant.id, race.id);
  await bug('CF-PTL-01', {
    symptom: async () => {
      // every call returns 500 and every row stays at its version
      expect([ra.status, rb.status, ra.body.code, rb.body.code]).toEqual([500, 500, 'INTERNAL', 'INTERNAL']);
      expect([raceRow.state, raceRow.version]).toEqual(['pending_client', race.version]);
      // in the browser, whatever number of POSTs the double click sent, none stored a decision
      await expect.poll(async () => (await noticesOf(again)).some((t) => INTERNAL_NOTICE.test(t))).toBe(true);
      const dblRow = await coRow(tenant.id, dbl.id);
      expect([dblRow.state, dblRow.version]).toEqual(['pending_client', dbl.version]);
      await unchanged(s);
    },
    fixed: async () => {
      // API: one 200, the loser refused 409 CONFLICT with the save-race message
      const [winner, loser] = ra.status === 200 ? [ra, rb] : [rb, ra];
      expect([winner.status, loser.status]).toEqual([200, 409]);
      expect([loser.body.code, loser.body.message]).toEqual(['CONFLICT', 'this change order was changed by someone else while the change was being saved']);
      expect([raceRow.state, raceRow.version]).toEqual(['client_approved', race.version + 1]);
      // browser: exactly one decision whatever the POST count: v+1, never v+2
      await expect.poll(async () => (await coRow(tenant.id, dbl.id)).state).toBe('client_approved');
      expect((await coRow(tenant.id, dbl.id)).version).toBe(dbl.version + 1);
      const answers = await Promise.all(bodies);
      const refusals = answers.filter((t) => /CONFLICT/.test(t));
      if (posts === 1) {
        // one POST: it succeeded
        expect(refusals, 'the only POST was refused').toEqual([]);
      } else {
        // two POSTs: the second was refused as stale or as lost in the save race, with one of the two exact sentences
        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toMatch(
          /this change order was modified by someone else \(expected version 2, found 3\)|this change order was changed by someone else while the change was being saved/,
        );
      }
      // and the gated single click on CO-12
      const first = await coRow(tenant.id, s.coId);
      expect([first.state, first.version]).toEqual(['client_approved', s.version + 1]);
    },
  });
});
