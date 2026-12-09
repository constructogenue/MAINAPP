import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  API_DOWN,
  LEADS,
  PROVISION,
  STANDARD,
  editForm,
  expectNoCrash,
  fact,
  field,
  fillLead,
  h1,
  holdActions,
  trackActions,
  leadRow,
  notThrottled,
  notice,
  open,
  openLead,
  ownLeadsTenant,
  principalId,
  refusal,
  updateBody,
  userOf,
  waitAnswered,
  type LeadInput,
  type LeadWire,
  type TypedLead,
} from './_helpers-a';
import { leadHeader } from './_helpers-b';

/**
 * T-CRM-089…099: Edit lead on the lead page (`crm/forms.tsx` EditLeadForm,
 * `crm/actions.ts` updateLead), every field other than the stage. The stage
 * rows are `a-stage.spec.ts`.
 *
 * Tenant: `ownLeadsTenant` (`_helpers-a.ts`), one tenant per worker shared by
 * a-detail, a-edit, a-stage and a-board-work, whose rows assert only on the
 * leads they create (or on a before/after figure read in the same test). It is
 * not the module's pool tenant because the lead page finds its lead inside
 * `listLeads?limit=200`, a window a shared tenant reused across runs would outgrow.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownLeadsTenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function setup(asUser: (c: string) => Promise<Page>, testId: string, over: Partial<LeadInput> = {}, role: 'sales' | 'zero' = 'sales'): Promise<{ tenant: Tenant; page: Page; lead: LeadWire; form: Locator }> {
  const { tenant } = await tenantOf();
  const lead = await openLead(api(userOf(tenant, 'sales')), { clientName: uniqueName('Tarangini Biotech Private Limited', testId), ...STANDARD, ...over });
  const page = await asUser(userOf(tenant, role));
  await open(page, `/crm/${lead.id}`);
  // `open` waits for the shell to hydrate, not for the lead to stream in: settle on the lead's own header, a refusal or
  // a not-found state first, or a count of the edit form can read 0 for a form still on its way (T-CRM-095, full run
  // of 2026-11-04). The same settle as `gotoLead`.
  // (the app's own not-found page is one of the refusals N-01's fix may draw)
  await expect(leadHeader(page).or(page.locator('main .notice.bad')).or(page.locator('main .empty')).or(page.getByText('This page could not be found')).first()).toBeVisible();
  return { tenant, page, lead, form: editForm(page) };
}

async function save(form: Locator): Promise<void> {
  await form.getByRole('button', { name: 'Save lead' }).click();
}

/** The values a form's named fields hold now. */
async function valuesOf(form: Locator, names: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of names) out[name] = await field(form, name).inputValue();
  return out;
}

test('T-CRM-089 · Edit lead: every field other than Stage saves and shows back', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  const renamed = uniqueName('Tarangini Biotech Pvt Ltd', testId);
  const typed: TypedLead = {
    clientName: renamed,
    contactName: 'Arjun Rao',
    phone: '+91 99001 22334',
    email: 'arjun.rao@tarangini-biotech.example',
    estimatedValue: '52,50,000',
    probabilityPct: '45',
    expectedClose: '2027-01-20',
    projectType: 'Lab fit-out',
    source: 'Repeat client',
    city: 'Pune',
    consultant: 'Kaarigar LLP',
    notes: 'Second floor added',
  };
  await fillLead(form, typed);
  await save(form);
  await expect(notice(form)).toHaveText('Saved.');
  // each text field shows its new value, the money as the form prefills it
  const shown = { ...typed, estimatedValue: '52,50,000.00' };
  const check = async (): Promise<void> => {
    await expect(h1(page)).toHaveText(renamed);
    await expect(fact(page, 'Value')).toHaveText('₹52,50,000.00');
    await expect(fact(page, 'Scope')).toHaveText('Lab fit-out, Pune');
    expect(await valuesOf(form, Object.keys(shown))).toEqual(shown);
  };
  await check();
  await page.reload();
  await check();

  const row = await leadRow(lead.id);
  expect(row).toMatchObject({
    client_name: renamed,
    contact_name: 'Arjun Rao',
    phone: '+91 99001 22334',
    email: 'arjun.rao@tarangini-biotech.example',
    estimated_value: '525000000',
    probability_pct: 45,
    expected_close: '2027-01-20',
    project_type: 'Lab fit-out',
    source: 'Repeat client',
    city: 'Pune',
    consultant: 'Kaarigar LLP',
    notes: 'Second floor added',
    stage: 'lead',
    version: 2,
  });
});

test('T-CRM-090 · Edit lead prefill round-trips money exactly', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId, { estimatedValue: '25005050' });
  await expect(field(form, 'estimatedValue')).toHaveValue('2,50,050.50');
  await field(form, 'notes').fill('Asked for a revised layout with a larger pantry.');
  await save(form);
  await expect(notice(form)).toHaveText('Saved.');
  await expect(field(form, 'estimatedValue')).toHaveValue('2,50,050.50');
  expect(await leadRow(lead.id)).toMatchObject({ estimated_value: '25005050', version: 2, notes: 'Asked for a revised layout with a larger pantry.' });
  await page.reload();
  await expect(field(editForm(page), 'estimatedValue')).toHaveValue('2,50,050.50');
  await expect(fact(page, 'Value')).toHaveText('₹2,50,050.50');
});

test('T-CRM-091 · Every Save lead clears the owner', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant } = await tenantOf();
  const managerEmail = userOf(tenant, 'manager');
  const managerId = await principalId(tenant, managerEmail);
  // `leadWithOwner(<manager id>)`: the contract takes `ownerId` on create
  const { page, lead, form } = await setup(asUser, testId, { ownerId: managerId });
  await expect(fact(page, 'Owner')).toHaveText(managerEmail);
  await field(form, 'notes').fill('Owner should stay the project manager.');
  await save(form);
  await expect(notice(form)).toHaveText('Saved.');
  await page.reload();
  const row = await leadRow(lead.id);
  expect(row['version']).toBe(2);
  await notThrottled(page);
  await bug('CF-CRM-07', {
    symptom: async () => {
      await expect(fact(page, 'Owner')).toHaveText('No owner');
      expect(row['owner_id']).toBeNull();
    },
    fixed: async () => {
      await expect(fact(page, 'Owner')).toHaveText(managerEmail);
      expect(row['owner_id']).toBe(managerId);
    },
  });
});

test('T-CRM-092 · E1 Edit lead: Client emptied', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'clientName').fill('');
  await save(form);
  // the browser blocks the first: Client is :invalid, nothing is drawn
  expect(await field(form, 'clientName').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(refusal(form)).toHaveCount(0);
  // then without `required`, once React owns the form (rule 16)
  await formHydrated(field(form, 'clientName'));
  await field(form, 'clientName').evaluate((el) => el.removeAttribute('required'));
  await save(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A client name and a stage are both required.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  await expectNoCrash(page);
  expect(await leadRow(lead.id)).toMatchObject({ version: 1, client_name: lead.clientName });
});

test('T-CRM-093 · E2 Edit lead: value in words', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'estimatedValue').fill('ten lakh');
  await save(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  const row = await leadRow(lead.id);
  await notThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('Estimated value: "ten lakh" is not a number');
      expect(row).toMatchObject({ version: 1, estimated_value: '450000000' });
    },
    fixed: async () => {
      // words are not read as a figure: refused, with how to type it, and the lead is as it was
      await expect(refusal(form).locator('strong.t')).toHaveText('Estimated value: "ten lakh" is not a number. Type the amount in figures, for example 2,50,000.00');
      expect(row).toMatchObject({ version: 1, estimated_value: '450000000' });
    },
  });
});

test('T-CRM-094 · E3 Edit lead: probability 0 and 100, value 0', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'probabilityPct').fill('0');
  await save(form);
  await expect(notice(form)).toHaveText('Saved.');
  expect(await leadRow(lead.id)).toMatchObject({ probability_pct: 0, version: 2 });
  await page.reload();
  const again = editForm(page);
  await expect(field(again, 'probabilityPct')).toHaveValue('0');
  await field(again, 'probabilityPct').fill('100');
  await field(again, 'estimatedValue').fill('0');
  await save(again);
  await expect(notice(again)).toHaveText('Saved.');
  expect(await leadRow(lead.id)).toMatchObject({ probability_pct: 100, estimated_value: '0', version: 3 });
  await page.reload();
  await expect(field(editForm(page), 'probabilityPct')).toHaveValue('100');
  await expect(field(editForm(page), 'estimatedValue')).toHaveValue('0.00');
  await expect(fact(page, 'Value')).toHaveText('₹0.00');
});

test('T-CRM-095 · E4 a zero-role login edits a lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page, lead, form } = await setup(asUser, testId, {}, 'zero');
  const drawn = await form.count();
  let saved = '';
  if (drawn === 1) {
    await field(form, 'city').fill('Pune');
    await save(form);
    await waitAnswered(page, form);
    saved = (await notice(form).count()) === 1 ? ((await notice(form).textContent()) ?? '') : '';
  }
  const afterUi = await leadRow(lead.id);
  // and through the API, from the version the row has now
  const current = { ...lead, version: Number(afterUi['version']), city: String(afterUi['city']) };
  const res = await api(userOf(tenant, 'zero')).patch(`${LEADS}/${lead.id}`, updateBody(current, { city: 'Navi Mumbai' }));
  const afterApi = await leadRow(lead.id);
  await notThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(drawn).toBe(1);
      expect(saved).toBe('Saved.');
      expect(afterUi).toMatchObject({ city: 'Pune', version: 2 });
      expect(res.status).toBe(200);
      expect(afterApi).toMatchObject({ city: 'Navi Mumbai', version: 3 });
      await page.reload();
      await expect(field(editForm(page), 'city')).toHaveValue('Navi Mumbai');
    },
    fixed: async () => {
      expect(drawn).toBe(0);
      expect(res.status).toBe(403);
      expect(afterApi).toMatchObject({ city: 'Bengaluru', version: 1 });
    },
  });
});

test('T-CRM-096 · E5 Edit lead with the API down', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'city').fill('Pune');
  // the action is answered by the dead-API copy of the staff app (plan/20 "Action rerouted to dead API")
  await rerouteActionsToDead(page, 'web');
  await save(form);
  await expect(refusal(form).locator('strong.t')).toHaveText(API_DOWN);
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  await expect(h1(page)).toHaveText(lead.clientName);
  await expectNoCrash(page);
  expect(await leadRow(lead.id)).toMatchObject({ city: 'Bengaluru', version: 1 });
});

test('T-CRM-097 · E6 two tabs: the stale save is refused and the first one kept', async ({ asUser, testId }) => {
  const { tenant, page: tabA, lead, form: formA } = await setup(asUser, testId);
  const tabB = await asUser(userOf(tenant, 'sales'));
  await open(tabB, `/crm/${lead.id}`);
  const formB = editForm(tabB);
  await field(formA, 'city').fill('Pune');
  await save(formA);
  await expect(notice(formA)).toHaveText('Saved.');
  // tab B was not reloaded: it still carries version 1
  await field(formB, 'notes').fill('tab B');
  await save(formB);
  await expect(refusal(formB).locator('strong.t')).toHaveText(
    /^this lead was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/,
  );
  await expect(refusal(formB).locator('p')).toHaveText('Nothing was saved.');
  expect(await leadRow(lead.id)).toMatchObject({ city: 'Pune', notes: '', version: 2 });
  await tabB.reload();
  await expect(field(editForm(tabB), 'city')).toHaveValue('Pune');
  await expect(field(editForm(tabB), 'notes')).toHaveValue('');
});

test('T-CRM-098 · E7 double click on Save lead writes once', async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'city').fill('Pune');
  await holdActions(page, `/crm/${lead.id}`);
  const actions = trackActions(page);
  await form.getByRole('button', { name: 'Save lead' }).dblclick();
  const button = form.locator('button[type="submit"]');
  await expect(button).toHaveText('Saving…');
  await expect(button).toBeDisabled();
  await expect(notice(form)).toHaveText('Saved.');
  // every server-action POST the double click sent has its answer, before the database is read
  await actions.settled();
  // the hold was for the double click: lifted, waiting for any answer still being held, so the reload's own server action (the
  // Recent note a record page posts on load) is not held 1.5 s into the end of the test
  await page.unrouteAll({ behavior: 'wait' });
  await expect(refusal(form)).toHaveCount(0);
  expect(await leadRow(lead.id)).toMatchObject({ city: 'Pune', version: 2 });
  await page.reload();
  await expect(field(editForm(page), 'city')).toHaveValue('Pune');
});

test('T-CRM-099 · E8 a refused Save lead wipes the typed edits', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await field(form, 'city').fill('Pune');
  await field(form, 'notes').fill('Client wants the cabins on the north side.');
  await field(form, 'estimatedValue').fill('12.345');
  await save(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Estimated value: "12.345" has more precision than this field holds (2 decimal places)');
  await expectNoCrash(page);
  expect(await leadRow(lead.id)).toMatchObject({ city: 'Bengaluru', notes: '', version: 1 });
  const after = await valuesOf(form, ['city', 'notes', 'estimatedValue']);
  await notThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      // back to what is stored
      expect(after).toEqual({ city: 'Bengaluru', notes: '', estimatedValue: '45,00,000.00' });
    },
    fixed: async () => {
      expect(after).toEqual({ city: 'Pune', notes: 'Client wants the cabins on the north side.', estimatedValue: '12.345' });
    },
  });
});
