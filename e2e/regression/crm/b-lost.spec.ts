import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { isoDate } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  GENERIC_INVALID,
  LEADS,
  NOT_REACHABLE,
  PROVISION,
  activities,
  apiOf,
  expectCrashPage,
  expectNoCrash,
  fact,
  field,
  forms,
  gotoLead,
  handedOverLead,
  holdActions,
  leadRow,
  openLead,
  openLeadPage,
  ownTenant,
  padTo,
  postCounter,
  reasonNotice,
  refusal,
  section,
  serverTodayIST,
  setNextStep,
  stagePill,
  submit,
  submitForm,
  timeline,
  userOf,
  waitAnswered,
  wonLead,
} from './_helpers-b';

/**
 * T-CRM-136…146: Close as lost (`[leadId]/forms.tsx` MarkLostForm, `actions.ts`
 * markLost → `POST /leads/:id/lost`, `lead-depth.ts` markLeadLost).
 *
 * Every test runs in this worker's own tenant (`ownTenant`), not the pooled one:
 * the lead page reads a 200-row window that a shared tenant can overflow.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

async function salesPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, leadId);
  return page;
}

/** Close as lost › Which › Why › Close as lost. */
async function closeAsLost(page: Page, which: 'rejected' | 'unqualified', why: string): Promise<void> {
  const lost = forms.lost(page);
  await field(lost, 'stage').selectOption(which);
  await field(lost, 'reason').fill(why);
  await submitForm(lost);
}

test('T-CRM-136 · Close as lost: Lost with a reason', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'proposal_shared');
  // Plan deviation: the plan's next step is a fixed date, which turns "Overdue" once the
  // suite runs after it, so it is five days from today (IST).
  await setNextStep(sales, lead.id, isoDate(5), isoDate(0));
  const before = await leadRow(lead.id);
  expect(before['next_followup_on']).toBe(isoDate(5));
  const why = 'Lost on price: Zenith Interiors quoted ₹38 lakh';
  const page = await salesPage(asUser, lead.id);
  await closeAsLost(page, 'rejected', why);

  const check = async (): Promise<void> => {
    await expect(stagePill(page)).toHaveText('Lost');
    await expect(reasonNotice(page, 'Lost').locator('p')).toHaveText(why);
    await expect(section(page, 'Close as lost')).toHaveCount(0);
    const entry = timeline(page).filter({ has: page.locator('.timeline-kind', { hasText: /^Lost$/ }) });
    await expect(entry).toHaveCount(1);
    await expect(entry.locator('p.muted')).toHaveText(why);
    await expect(fact(page, 'Next step')).toHaveText('None scheduled');
  };
  await check();
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('rejected');
  expect(row['lost_reason']).toBe(why);
  expect(row['closed_on']).toBe(await serverTodayIST());
  expect(row['next_followup_on']).toBeNull();
  expect(row['version']).toBe(Number(before['version']) + 1);
  expect((await activities(lead.id)).filter((a) => a['kind'] === 'lost')).toHaveLength(1);
  await page.reload();
  await check();
});

test('T-CRM-137 · Close as lost: Unqualified', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'qualified');
  const why = 'Head office decided to stay in the current building';
  const page = await salesPage(asUser, lead.id);
  await closeAsLost(page, 'unqualified', why);
  await expect(stagePill(page)).toHaveText('Not a fit');
  await expect(reasonNotice(page, 'Not a fit').locator('p')).toHaveText(why);
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('unqualified');
  expect(row['lost_reason']).toBe(why);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Not a fit');
  await expect(reasonNotice(page, 'Not a fit').locator('p')).toHaveText(why);
});

test('T-CRM-138 · E1 Close as lost with no reason', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const page = await salesPage(asUser, lead.id);
  const lost = forms.lost(page);
  await field(lost, 'stage').selectOption('rejected');
  await submitForm(lost);
  await waitAnswered(page, lost);
  await expect(refusal(lost).locator('strong.t')).toHaveText('A reason is required. A lost lead with no reason teaches nothing.');
  await expect(refusal(lost).locator('p')).toHaveText('Nothing was saved.');
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
});

test('T-CRM-139 · E3 lost reason at 500 and 501 characters (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const a = await openLead(sales, testId, 'negotiation', {}, 'A');
  const b = await openLead(sales, testId, 'negotiation', {}, 'B');
  const at500 = padTo('Lost on price: Zenith Interiors quoted lower on every package. ', 500);
  const at501 = padTo('Lost on price: Zenith Interiors quoted lower on every package. ', 501);

  // A: 500 characters, the contract's maximum, closes the lead
  const pa = await salesPage(asUser, a.id);
  await closeAsLost(pa, 'rejected', at500);
  await expect(stagePill(pa)).toHaveText('Lost');
  const rowA = await leadRow(a.id);
  expect(rowA['stage']).toBe('rejected');
  expect(rowA['lost_reason']).toBe(at500);
  await pa.reload();
  await expect(stagePill(pa)).toHaveText('Lost');

  // B: 501 characters
  const before = await leadRow(b.id);
  const pb = await salesPage(asUser, b.id);
  await closeAsLost(pb, 'rejected', at501);
  await expect(refusal(forms.lost(pb)).or(pb.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).first()).toBeVisible();
  await expectNotThrottled(pb);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(pb);
      expect(await leadRow(b.id)).toEqual(before);
    },
    fixed: async () => {
      await expectNoCrash(pb);
      await expect(refusal(forms.lost(pb)).locator('strong.t')).toContainText('Why: at most 500 characters');
      await expect(field(forms.lost(pb), 'reason')).toHaveValue(at501);
      expect(await leadRow(b.id)).toEqual(before);
    },
  });
});

test('T-CRM-140 · E4 a zero-role login closes a lead as lost', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const zero = apiOf(own, 'zero');
  const viaUi = await openLead(sales, testId, 'negotiation', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'negotiation', {}, 'API');
  const reason = 'Client moved the project to their Chennai office';

  // the UI, as zero-role
  const page = await asUser(userOf(own, 'zero'));
  await gotoLead(page, viaUi.id);
  const offered = await forms.lost(page).count();
  if (offered === 1) {
    await formHydrated(field(forms.lost(page), 'reason'));
    await closeAsLost(page, 'rejected', reason);
    await expect(stagePill(page).or(refusal(forms.lost(page))).first()).toBeVisible();
  }
  // the API, as zero-role
  const res = await zero.post(`${LEADS}/${viaApi.id}/lost`, { stage: 'rejected', reason, expectedVersion: viaApi.version });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(stagePill(page)).toHaveText('Lost');
      expect((await leadRow(viaUi.id))['stage']).toBe('rejected');
      expect(res.status).toBe(204);
      expect((await leadRow(viaApi.id))['stage']).toBe('rejected');
      // and it is still so after a reload
      await gotoLead(page, viaUi.id);
      await expect(stagePill(page)).toHaveText('Lost');
    },
    fixed: async () => {
      expect(offered).toBe(0);
      expect((await leadRow(viaUi.id))['stage']).toBe('negotiation');
      expect(res.status).toBe(403);
      expect((await leadRow(viaApi.id))['stage']).toBe('negotiation');
      await gotoLead(page, viaUi.id);
      await expect(stagePill(page).filter({ hasText: /^Lost$/ })).toHaveCount(0);
    },
  });
});

test('T-CRM-141 · E5 Close as lost with the API down', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  const why = 'Budget frozen till Q1';
  await closeAsLost(page, 'rejected', why);
  const lost = forms.lost(page);
  await waitAnswered(page, lost);
  await expectNoCrash(page);
  await expect(refusal(lost).locator('strong.t')).toHaveText(NOT_REACHABLE);
  await expect(stagePill(page)).toHaveText('Negotiating');
  expect(await leadRow(lead.id)).toEqual(before);
  await page.unrouteAll({ behavior: 'wait' });
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
});

/** Tab B opened first; tab A saves an edit, so tab B's Close as lost carries a stale version. */
async function staleTabB(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const tabB = await salesPage(asUser, leadId);
  const tabA = await salesPage(asUser, leadId);
  const edit = forms.edit(tabA);
  await field(edit, 'city').fill('Pune');
  await submitForm(edit);
  await waitAnswered(tabA, edit);
  await expect.poll(async () => (await leadRow(leadId))['city']).toBe('Pune');
  return tabB;
}

test('T-CRM-142 · E6 Close as lost from a stale page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const tabB = await staleTabB(asUser, lead.id);
  await closeAsLost(tabB, 'rejected', 'Budget frozen till Q1');
  const lost = forms.lost(tabB);
  await waitAnswered(tabB, lost);
  await expectNotThrottled(tabB);
  // the sentence and "nothing written" hold either way; the code the title ends with is CF-RG-32
  await expect(refusal(lost).locator('strong.t')).toHaveText(/^this lead was modified by someone else\. Reload and try again\. \(/);
  await expect(refusal(lost).locator('p')).toHaveText('Nothing was saved.');
  await bug('CF-RG-32', {
    symptom: async () => {
      // a stale write answers 400, which the form prints as VALIDATION_FAILED
      await expect(refusal(lost).locator('strong.t')).toHaveText(/\(VALIDATION_FAILED, request [^)]+\)$/);
    },
    fixed: async () => {
      // a stale write is a 409, which the form prints as CONFLICT
      await expect(refusal(lost).locator('strong.t')).toHaveText(/\(CONFLICT, request [^)]+\)$/);
    },
  });
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('negotiation');
  expect(row['city']).toBe('Pune');
  await tabB.reload();
  await expect(stagePill(tabB)).toHaveText('Negotiating');
});

test('T-CRM-143 · E7 double click on Close as lost', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const page = await salesPage(asUser, lead.id);
  const lost = forms.lost(page);
  await field(lost, 'stage').selectOption('rejected');
  await field(lost, 'reason').fill('Budget frozen till Q1');
  await formHydrated(submit(lost));
  // held, so the pending state can be seen before the answer
  await holdActions(page);
  const actionPosts = postCounter(page, 'actions');
  await submit(lost).dblclick();
  await expect(submit(lost)).toHaveText('Closing…');
  await expect(submit(lost)).toBeDisabled();
  await expect(stagePill(page)).toHaveText('Lost');
  // the page sent one server action, not two: a second submit would be refused by the
  // lead's own version guard, so the DB alone cannot tell
  expect(actionPosts()).toBe(1);
  expect((await activities(lead.id)).filter((a) => a['kind'] === 'lost')).toHaveLength(1);
  expect((await leadRow(lead.id))['version']).toBe(lead.version + 1);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Lost');
});

test('T-CRM-144 · E8 a refused Close as lost wipes the reason', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const tabB = await staleTabB(asUser, lead.id);
  const why = 'Lost on design: the client preferred the Zenith Interiors concept';
  await closeAsLost(tabB, 'rejected', why);
  const lost = forms.lost(tabB);
  await waitAnswered(tabB, lost);
  await expect(refusal(lost)).toHaveCount(1);
  await expectNotThrottled(tabB);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(lost, 'reason')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(lost, 'reason')).toHaveValue(why);
    },
  });
});

test('T-CRM-145 · Close as lost on a handed-over lead is refused generically', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { lead, code } = await handedOverLead(apiOf(own, 'sales'), testId);
  const before = await leadRow(lead.id);
  const page = await salesPage(asUser, lead.id);
  const offered = await forms.lost(page).count();
  if (offered === 1) {
    await closeAsLost(page, 'rejected', 'Client cancelled after the handover');
    await waitAnswered(page, forms.lost(page));
  }
  await expectNotThrottled(page);
  await bug('CF-CRM-04', {
    symptom: async () => {
      await expect(refusal(forms.lost(page)).locator('strong.t')).toHaveText(GENERIC_INVALID);
    },
    fixed: async () => {
      // the section is not offered, or a sentence says the lead became a project
      if (offered === 1) await expect(refusal(forms.lost(page)).locator('strong.t')).toContainText(code);
    },
  });
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Won');
});

test('T-CRM-146 · Close as lost on a Won, unconverted lead', async ({ asUser, testId }) => {
  const lead = await wonLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await closeAsLost(page, 'rejected', 'Client cancelled the LOI');
  await expect(stagePill(page)).toHaveText('Lost');
  await expect(reasonNotice(page, 'Lost').locator('p')).toHaveText('Client cancelled the LOI');
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('rejected');
  expect(row['lost_reason']).toBe('Client cancelled the LOI');
  await page.reload();
  await expect(stagePill(page)).toHaveText('Lost');
  await expect(reasonNotice(page, 'Lost').locator('p')).toHaveText('Client cancelled the LOI');
});
