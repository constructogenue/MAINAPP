import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { isoDate } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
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
  holdActions,
  leadRow,
  okNotice,
  openLead,
  openLeadPage,
  ownTenant,
  padTo,
  postCounter,
  refusal,
  setNextStep,
  stripRequired,
  submit,
  submitForm,
  timeline,
  userOf,
  utcToday,
  waitAnswered,
} from './_helpers-b';

/**
 * T-CRM-156…173: the Follow-up quick form and Log activity (`[leadId]/forms.tsx`
 * FollowupForm and LogActivityForm, both `actions.ts` logActivity →
 * `POST /leads/:id/activities`).
 *
 * Every test runs in this worker's own tenant (`ownTenant`).
 *
 * Plan deviation: the plan's fixed next-step dates turn "Overdue" once the suite
 * runs after them, so they are five and nine days from today (IST).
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

function entry(page: Page, summary: string): Locator {
  return timeline(page).filter({ has: page.locator('strong', { hasText: new RegExp(`^${summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

type FollowupKind = 'call' | 'note' | 'meeting' | 'site_visit';

/** The Follow-up form's "How it went" options, as the person reads them (`[leadId]/forms.tsx` FollowupForm). */
const FOLLOWUP_LABEL: Record<FollowupKind, string> = {
  call: 'Spoke to them',
  note: 'Could not reach them',
  meeting: 'Met them',
  site_visit: 'Visited the site',
};

async function followup(page: Page, kind: FollowupKind, summary: string, next: string): Promise<void> {
  const form = forms.followup(page);
  // by the visible label, so the label-to-kind mapping is what the test exercises
  await field(form, 'kind').selectOption({ label: FOLLOWUP_LABEL[kind] });
  await field(form, 'summary').fill(summary);
  await field(form, 'nextFollowupOn').fill(next);
  await submitForm(form);
}

// ------------------------------------------------------------ Follow-up --

test('T-CRM-156 · Follow-up quick form: log the call and set the next step', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const next = isoDate(5);
  const page = await salesPage(asUser, lead.id);
  await followup(page, 'call', 'Chasing the layout sign-off', next);
  const form = forms.followup(page);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText(`Logged, and the next step is set for ${next}.`);
  const check = async (): Promise<void> => {
    await expect(entry(page, 'Chasing the layout sign-off')).toHaveCount(1);
    await expect(entry(page, 'Chasing the layout sign-off').locator('.timeline-kind')).toHaveText('Call');
    await expect(fact(page, 'Next step')).toHaveText(next);
  };
  await check();
  const rows = await activities(lead.id);
  expect(rows.map((r) => [r['kind'], r['summary']])).toEqual([['call', 'Chasing the layout sign-off']]);
  expect((await leadRow(lead.id))['next_followup_on']).toBe(next);
  await page.reload();
  await check();
});

test('T-CRM-157 · Follow-up choices map to activity kinds', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const logged: Array<[FollowupKind, string, string]> = [
    ['note', 'Rang twice, no answer from the FM', 'Note'],
    ['meeting', 'Met the CFO about the phasing', 'Meeting'],
    ['site_visit', 'Walked the 4th floor with the FM', 'Site visit'],
  ];
  for (const [kind, summary] of logged) {
    await followup(page, kind, summary, isoDate(5));
    await expect(entry(page, summary)).toHaveCount(1);
  }
  const check = async (): Promise<void> => {
    for (const [, summary, label] of logged) await expect(entry(page, summary).locator('.timeline-kind')).toHaveText(label);
  };
  await check();
  expect((await activities(lead.id)).map((r) => [r['kind'], r['summary']])).toEqual(logged.map(([k, s]) => [k, s]));
  await page.reload();
  await check();
});

test('T-CRM-158 · E1 Follow-up with no summary or no next date', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.followup(page);
  const posts = postCounter(page);
  // 1. Next step on empty: the browser blocks it
  await field(form, 'summary').fill('Chasing the layout sign-off');
  await submitForm(form);
  expect(await field(form, 'nextFollowupOn').evaluate((el) => el.matches(':invalid'))).toBe(true);
  // proving that nothing was sent: no answer can arrive for a submit the browser blocked
  await page.waitForTimeout(1_000);
  expect(posts()).toBe(0);
  await expect(refusal(form)).toHaveCount(0);
  await expect(okNotice(form)).toHaveCount(0);
  // 2. Summary blank with `required` stripped: the action refuses it
  await field(form, 'nextFollowupOn').fill(isoDate(5));
  await field(form, 'summary').fill('');
  await stripRequired(field(form, 'summary'));
  await submit(form).click();
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A short summary is required.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await activities(lead.id)).toEqual([]);
  expect((await leadRow(lead.id))['next_followup_on']).toBeNull();
});

test('T-CRM-159 · E3 follow-up summary over 200 characters (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const summary = padTo('Chasing the layout sign-off with the facilities manager and the architect. ', 201);
  await followup(page, 'call', summary, isoDate(5));
  const form = forms.followup(page);
  await expect(refusal(form).or(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await activities(lead.id)).toEqual([]);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form).locator('strong.t')).toContainText('In one line');
      await expect(field(form, 'summary')).toHaveValue(summary);
      expect(await activities(lead.id)).toEqual([]);
    },
  });
});

test('T-CRM-160 · A past next step is shown overdue, on the lead and the list', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await followup(page, 'call', 'Asked for the revised BOQ by early January', '2026-01-05');
  const form = forms.followup(page);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText('Logged, and the next step is set for 2026-01-05.');
  const overdue = fact(page, 'Next step').locator('.pill.bad');
  await expect(overdue).toHaveText('Overdue 2026-01-05');
  await page.reload();
  await expect(overdue).toHaveText('Overdue 2026-01-05');
  // the list, narrowed to this lead by its unique name
  await page.goto(`/crm?q=${encodeURIComponent(lead.clientName)}`);
  const row = page.getByRole('table', { name: 'Leads' }).locator('tbody tr').filter({ has: page.getByRole('link', { name: lead.clientName, exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.pill.bad')).toHaveText('Overdue 2026-01-05');
});

test('T-CRM-161 · The follow-up date is hidden, taken in UTC, and cannot be corrected', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.followup(page);
  const occurred = field(form, 'occurredOn');
  await expect(occurred).toHaveCount(1);
  const type = await occurred.getAttribute('type');
  const value = await occurred.inputValue();
  // the server's render date, in both calendars: they differ only between 00:00 and 05:30 IST
  const utc = utcToday();
  const ist = isoDate(0);
  await expectNotThrottled(page);
  await bug('CF-CRM-14', {
    symptom: async () => {
      expect(type).toBe('hidden');
      expect(value).toBe(utc);
      await expect(form.locator('input[type="date"]:not([name="nextFollowupOn"])')).toHaveCount(0);
    },
    fixed: async () => {
      expect(type).toBe('date');
      await expect(occurred).toBeVisible();
      expect(value).toBe(ist);
    },
  });
});

test('T-CRM-162 · E4 a zero-role login logs a follow-up', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const viaUi = await openLead(sales, testId, 'lead', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'lead', {}, 'API');
  const next = isoDate(5);
  const page = await asUser(userOf(own, 'zero'));
  await gotoLead(page, viaUi.id);
  const offered = await forms.followup(page).count();
  if (offered === 1) {
    await formHydrated(field(forms.followup(page), 'summary'));
    await followup(page, 'call', 'Chasing the layout sign-off', next);
    await waitAnswered(page, forms.followup(page));
  }
  const res = await apiOf(own, 'zero').post(`${LEADS}/${viaApi.id}/activities`, {
    kind: 'call',
    summary: 'Chasing the layout sign-off',
    occurredOn: isoDate(0),
    nextFollowupOn: next,
  });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(okNotice(forms.followup(page))).toHaveText(`Logged, and the next step is set for ${next}.`);
      expect(await activities(viaUi.id)).toHaveLength(1);
      expect(res.status).toBe(201);
      expect(await activities(viaApi.id)).toHaveLength(1);
      // and the page shows it after a reload
      await gotoLead(page, viaUi.id);
      await expect(entry(page, 'Chasing the layout sign-off')).toHaveCount(1);
    },
    fixed: async () => {
      if (offered === 1) await expect(refusal(forms.followup(page))).toHaveCount(1);
      expect(await activities(viaUi.id)).toEqual([]);
      expect(res.status).toBe(403);
      expect(await activities(viaApi.id)).toEqual([]);
      await gotoLead(page, viaUi.id);
      await expect(timeline(page)).toHaveCount(0);
    },
  });
});

test('T-CRM-163 · E5 follow-up with the API down', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  await followup(page, 'call', 'Chasing the layout sign-off', isoDate(5));
  const form = forms.followup(page);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  expect(await activities(lead.id)).toEqual([]);
  expect((await leadRow(lead.id))['next_followup_on']).toBeNull();
  await page.unrouteAll({ behavior: 'wait' });
  await page.reload();
  await expect(timeline(page)).toHaveCount(0);
});

test('T-CRM-164 · E7 double click on the follow-up', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.followup(page);
  await field(form, 'summary').fill('Chasing the layout sign-off');
  await field(form, 'nextFollowupOn').fill(isoDate(5));
  await formHydrated(submit(form));
  // held, so the pending state can be seen before the answer
  await holdActions(page);
  const actionPosts = postCounter(page, 'actions');
  await submit(form).dblclick();
  await expect(submit(form)).toHaveText('Saving…');
  await expect(submit(form)).toBeDisabled();
  await expect(okNotice(form)).toHaveText(`Logged, and the next step is set for ${isoDate(5)}.`);
  // the page sent one server action: the DB alone could not tell, as a second POST
  // may still be held when the first one's answer lands
  expect(actionPosts()).toBe(1);
  await expect.poll(async () => (await activities(lead.id)).length).toBe(1);
  await page.reload();
  await expect(timeline(page)).toHaveCount(1);
});

test('T-CRM-165 · E8 a refused follow-up wipes the summary', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  const next = isoDate(5);
  await followup(page, 'meeting', 'Chasing the layout sign-off', next);
  const form = forms.followup(page);
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  await expectNotThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(form, 'summary')).toHaveValue('');
      await expect(field(form, 'nextFollowupOn')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'summary')).toHaveValue('Chasing the layout sign-off');
      await expect(field(form, 'nextFollowupOn')).toHaveValue(next);
    },
  });
  expect(await activities(lead.id)).toEqual([]);
});

// ------------------------------------------------------------ Log activity --

interface Logged {
  readonly kind?: 'call' | 'meeting' | 'email' | 'site_visit' | 'note';
  readonly summary: string;
  readonly detail?: string;
  readonly occurredOn?: string;
  readonly next?: string;
  readonly nextKind?: 'call' | 'meeting' | 'email' | 'site_visit' | 'note';
}

async function logIt(page: Page, a: Logged): Promise<void> {
  const form = forms.log(page);
  if (a.kind !== undefined) await field(form, 'kind').selectOption(a.kind);
  await field(form, 'summary').fill(a.summary);
  if (a.detail !== undefined) await field(form, 'detail').fill(a.detail);
  if (a.occurredOn !== undefined) await field(form, 'occurredOn').fill(a.occurredOn);
  if (a.next !== undefined) await field(form, 'nextFollowupOn').fill(a.next);
  if (a.nextKind !== undefined) await field(form, 'nextFollowupKind').selectOption(a.nextKind);
  await submitForm(form);
}

const SITE_VISIT: Logged = {
  kind: 'site_visit',
  summary: 'Measured the 4th floor with the FM',
  detail: 'Two columns not on the drawing',
  occurredOn: '2026-09-24',
  next: isoDate(9),
  nextKind: 'meeting',
};

test('T-CRM-166 · Log activity: a site visit recorded days later, with the next step', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await logIt(page, SITE_VISIT);
  const form = forms.log(page);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText(`Logged, and the next step is set for ${String(SITE_VISIT.next)}.`);
  const check = async (): Promise<void> => {
    const e = entry(page, SITE_VISIT.summary);
    await expect(e).toHaveCount(1);
    await expect(e.locator('.timeline-date')).toHaveText('2026-09-24');
    await expect(e.locator('.timeline-kind')).toHaveText('Site visit');
    await expect(e.locator('p.muted')).toHaveText('Two columns not on the drawing');
  };
  await check();
  const rows = await activities(lead.id);
  expect(rows).toEqual([{ kind: 'site_visit', summary: SITE_VISIT.summary, detail: 'Two columns not on the drawing', occurred_on: '2026-09-24' }]);
  const row = await leadRow(lead.id);
  expect(row['next_followup_on']).toBe(SITE_VISIT.next);
  expect(row['next_followup_kind']).toBe('meeting');
  await page.reload();
  await check();
});

test('T-CRM-167 · Log activity with no next step leaves the existing one alone', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId);
  const next = isoDate(5);
  await setNextStep(sales, lead.id, next, isoDate(0));
  const page = await salesPage(asUser, lead.id);
  await logIt(page, { kind: 'note', summary: 'Sent the revised layout' });
  const form = forms.log(page);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText('Logged.');
  await expect(fact(page, 'Next step')).toHaveText(next);
  expect((await leadRow(lead.id))['next_followup_on']).toBe(next);
  await page.reload();
  await expect(fact(page, 'Next step')).toHaveText(next);
  await expect(entry(page, 'Sent the revised layout').locator('.timeline-kind')).toHaveText('Note');
});

test('T-CRM-168 · E1 Log activity with no summary or no date', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.log(page);
  // the summary, `required` stripped and blank
  await stripRequired(field(form, 'summary'));
  await submit(form).click();
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A short summary is required.');
  // then When, `required` stripped and blank
  await field(form, 'summary').fill('Sent the revised layout');
  await stripRequired(field(form, 'occurredOn'));
  await field(form, 'occurredOn').fill('');
  await submit(form).click();
  await expect(refusal(form).locator('strong.t')).toHaveText('The date this happened is required.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await activities(lead.id)).toEqual([]);
});

test('T-CRM-169 · E3 activity detail over 4,000 characters (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const detail = padTo('Walked every floor with the FM; notes follow. ', 4_001);
  await logIt(page, { kind: 'site_visit', summary: 'Measured the 4th floor with the FM', detail });
  const form = forms.log(page);
  await expect(refusal(form).or(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await activities(lead.id)).toEqual([]);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form).locator('strong.t')).toContainText('Anything worth remembering');
      await expect(field(form, 'detail')).toHaveValue(detail);
      expect(await activities(lead.id)).toEqual([]);
    },
  });
});

test('T-CRM-170 · E4 a zero-role login logs an activity', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const viaUi = await openLead(sales, testId, 'lead', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'lead', {}, 'API');
  const page = await asUser(userOf(own, 'zero'));
  await gotoLead(page, viaUi.id);
  const offered = await forms.log(page).count();
  if (offered === 1) {
    await formHydrated(field(forms.log(page), 'summary'));
    await logIt(page, { kind: 'note', summary: 'Sent the revised layout' });
    await waitAnswered(page, forms.log(page));
  }
  const res = await apiOf(own, 'zero').post(`${LEADS}/${viaApi.id}/activities`, { kind: 'note', summary: 'Sent the revised layout', occurredOn: isoDate(0) });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(okNotice(forms.log(page))).toHaveText('Logged.');
      expect(await activities(viaUi.id)).toHaveLength(1);
      expect(res.status).toBe(201);
      expect(await activities(viaApi.id)).toHaveLength(1);
      // and the page shows it after a reload
      await gotoLead(page, viaUi.id);
      await expect(entry(page, 'Sent the revised layout')).toHaveCount(1);
    },
    fixed: async () => {
      if (offered === 1) await expect(refusal(forms.log(page))).toHaveCount(1);
      expect(await activities(viaUi.id)).toEqual([]);
      expect(res.status).toBe(403);
      expect(await activities(viaApi.id)).toEqual([]);
      await gotoLead(page, viaUi.id);
      await expect(timeline(page)).toHaveCount(0);
    },
  });
});

test('T-CRM-171 · E5 Log activity with the API down', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  await logIt(page, SITE_VISIT);
  const form = forms.log(page);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  expect(await activities(lead.id)).toEqual([]);
  await page.unrouteAll({ behavior: 'wait' });
  await page.reload();
  await expect(timeline(page)).toHaveCount(0);
});

test('T-CRM-172 · E7 double click on Log it', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.log(page);
  await field(form, 'kind').selectOption('note');
  await field(form, 'summary').fill('Sent the revised layout');
  await formHydrated(submit(form));
  // held, so the pending state can be seen before the answer
  await holdActions(page);
  const actionPosts = postCounter(page, 'actions');
  await submit(form).dblclick();
  await expect(submit(form)).toHaveText('Saving…');
  await expect(submit(form)).toBeDisabled();
  await expect(okNotice(form)).toHaveText('Logged.');
  // the page sent one server action: the DB alone could not tell, as a second POST
  // may still be held when the first one's answer lands
  expect(actionPosts()).toBe(1);
  await expect.poll(async () => (await activities(lead.id)).length).toBe(1);
  await page.reload();
  await expect(timeline(page)).toHaveCount(1);
});

test('T-CRM-173 · E8 a refused Log activity wipes the fields', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  await logIt(page, SITE_VISIT);
  const form = forms.log(page);
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  await expectNotThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(form, 'summary')).toHaveValue('');
      await expect(field(form, 'detail')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'summary')).toHaveValue(SITE_VISIT.summary);
      await expect(field(form, 'detail')).toHaveValue(String(SITE_VISIT.detail));
      await expect(field(form, 'occurredOn')).toHaveValue(String(SITE_VISIT.occurredOn));
      await expect(field(form, 'nextFollowupOn')).toHaveValue(String(SITE_VISIT.next));
    },
  });
  expect(await activities(lead.id)).toEqual([]);
});
