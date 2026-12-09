import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  LEADS,
  NOT_REACHABLE,
  PROVISION,
  apiOf,
  contacts,
  expectCrashPage,
  expectNoCrash,
  field,
  forms,
  gotoLead,
  holdActions,
  okNotice,
  openLead,
  openLeadPage,
  ownTenant,
  padTo,
  postCounter,
  refusal,
  section,
  stripRequired,
  submit,
  submitForm,
  userOf,
  waitAnswered,
} from './_helpers-b';

/**
 * T-CRM-147…155: Contacts › Add contact (`[leadId]/forms.tsx` AddContactForm,
 * `actions.ts` addContact → `POST /leads/:id/contacts`).
 *
 * Every test runs in this worker's own tenant (`ownTenant`). The section counts
 * ("1 person", "2 people") are per lead, and each test has a lead of its own, so
 * no test depends on another; T-CRM-148 builds T-CRM-147's state (Meera as main
 * contact) through the API.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

const MEERA = {
  name: 'Meera Joshi',
  designation: 'Facilities manager',
  phone: '+91 98450 12345',
  email: 'meera.joshi@tarangini-biotech.example',
} as const;

async function salesPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, leadId);
  return page;
}

function rows(page: Page): Locator {
  return section(page, 'Contacts').locator('table.tbl tbody tr');
}

function rowOf(page: Page, name: string): Locator {
  return rows(page).filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name}$`) }) });
}

async function fill(form: Locator, c: { name: string; designation?: string; phone?: string; email?: string; primary?: boolean }): Promise<void> {
  await field(form, 'name').fill(c.name);
  if (c.designation !== undefined) await field(form, 'designation').fill(c.designation);
  if (c.phone !== undefined) await field(form, 'phone').fill(c.phone);
  if (c.email !== undefined) await field(form, 'email').fill(c.email);
  if (c.primary === true) await field(form, 'isPrimary').check();
}

test('T-CRM-147 · Add a contact as the main contact', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.contact(page);
  await fill(form, { ...MEERA, primary: true });
  await submitForm(form);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText('Added Meera Joshi.');
  const check = async (): Promise<void> => {
    await expect(rows(page)).toHaveCount(1);
    const row = rowOf(page, 'Meera Joshi');
    await expect(row.locator('td')).toHaveText(['Meera Joshi', 'Facilities manager', '+91 98450 12345', 'meera.joshi@tarangini-biotech.example', 'Primary']);
    await expect(section(page, 'Contacts').locator('h2.ct .sub')).toHaveText('1 person');
  };
  await check();
  expect(await contacts(lead.id)).toEqual([{ ...MEERA, is_primary: true }]);
  await page.reload();
  await check();
});

test('T-CRM-148 · A second main contact demotes the first; a blank designation shows "—"', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId);
  // T-CRM-147's state, built through the API: Meera Joshi, main contact
  expectStatus(await sales.post(`${LEADS}/${lead.id}/contacts`, { ...MEERA, isPrimary: true }), 201, 'add Meera');
  const page = await salesPage(asUser, lead.id);
  const form = forms.contact(page);
  await fill(form, { name: 'Arjun Rao', primary: true });
  await submitForm(form);
  await waitAnswered(page, form);
  await expect(okNotice(form)).toHaveText('Added Arjun Rao.');
  const check = async (): Promise<void> => {
    await expect(rows(page)).toHaveCount(2);
    await expect(rowOf(page, 'Arjun Rao').locator('td').nth(4)).toHaveText('Primary');
    await expect(rowOf(page, 'Meera Joshi').locator('td').nth(4)).toHaveText('');
    await expect(rowOf(page, 'Arjun Rao').locator('td').nth(1)).toHaveText('—');
    await expect(section(page, 'Contacts').locator('h2.ct .sub')).toHaveText('2 people');
  };
  await check();
  const primaries = (await contacts(lead.id)).filter((c) => c['is_primary'] === true);
  expect(primaries.map((c) => c['name'])).toEqual(['Arjun Rao']);
  await page.reload();
  await check();
});

test('T-CRM-149 · E1 Add contact with no name', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.contact(page);
  const posts = postCounter(page);
  await field(form, 'designation').fill('Procurement head');
  // 1. the browser blocks it: Name is `required`
  await submitForm(form);
  expect(await field(form, 'name').evaluate((el) => el.matches(':invalid'))).toBe(true);
  // proving that nothing was sent: no answer can arrive for a submit the browser blocked
  await page.waitForTimeout(1_000);
  expect(posts()).toBe(0);
  await expect(refusal(form)).toHaveCount(0);
  await expect(okNotice(form)).toHaveCount(0);
  // 2. with `required` stripped, the action refuses it
  await stripRequired(field(form, 'name'));
  await submit(form).click();
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A name is required.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await contacts(lead.id)).toEqual([]);
  await page.reload();
  await expect(rows(page)).toHaveCount(0);
});

test('T-CRM-150 · E2 contact email in a wrong format', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  let posts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') posts += 1;
  });
  const form = forms.contact(page);
  await fill(form, { name: 'Meera Joshi', email: 'meera at tarangini' });
  await submitForm(form);
  expect(await field(form, 'email').evaluate((el) => el.matches(':invalid'))).toBe(true);
  // proving that nothing was sent: no answer can arrive for a submit the browser blocked
  await page.waitForTimeout(1_000);
  expect(posts).toBe(0);
  await expect(refusal(form)).toHaveCount(0);
  await expect(okNotice(form)).toHaveCount(0);
  expect(await contacts(lead.id)).toEqual([]);
});

test('T-CRM-151 · E3 contact name over 120 characters (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.contact(page);
  const name = padTo('Meera Joshi, Facilities and Workplace Services, ', 121);
  await fill(form, { name });
  await submitForm(form);
  await expect(refusal(form).or(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await contacts(lead.id)).toEqual([]);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form).locator('strong.t')).toContainText('Name');
      await expect(field(form, 'name')).toHaveValue(name);
      expect(await contacts(lead.id)).toEqual([]);
    },
  });
});

test('T-CRM-152 · E4 a zero-role login adds a contact', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const viaUi = await openLead(sales, testId, 'lead', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'lead', {}, 'API');
  const page = await asUser(userOf(own, 'zero'));
  await gotoLead(page, viaUi.id);
  const offered = await forms.contact(page).count();
  if (offered === 1) {
    const form = forms.contact(page);
    await formHydrated(field(form, 'name'));
    await fill(form, { name: 'Arjun Rao', designation: 'Procurement head' });
    await submitForm(form);
    await waitAnswered(page, form);
  }
  const res = await apiOf(own, 'zero').post(`${LEADS}/${viaApi.id}/contacts`, { name: 'Arjun Rao', designation: 'Procurement head' });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(okNotice(forms.contact(page))).toHaveText('Added Arjun Rao.');
      expect((await contacts(viaUi.id)).map((c) => c['name'])).toEqual(['Arjun Rao']);
      expect(res.status).toBe(201);
      expect((await contacts(viaApi.id)).map((c) => c['name'])).toEqual(['Arjun Rao']);
      // and the page shows it after a reload
      await gotoLead(page, viaUi.id);
      await expect(rowOf(page, 'Arjun Rao')).toHaveCount(1);
    },
    fixed: async () => {
      expect(offered).toBe(0);
      expect(await contacts(viaUi.id)).toEqual([]);
      expect(res.status).toBe(403);
      expect(await contacts(viaApi.id)).toEqual([]);
      await gotoLead(page, viaUi.id);
      await expect(rows(page)).toHaveCount(0);
    },
  });
});

test('T-CRM-153 · E5 Add contact with the API down', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  const form = forms.contact(page);
  await fill(form, { ...MEERA, primary: true });
  await submitForm(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await contacts(lead.id)).toEqual([]);
  await page.unrouteAll({ behavior: 'wait' });
  await page.reload();
  await expect(rows(page)).toHaveCount(0);
});

test('T-CRM-154 · E7 double click on Add contact', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const form = forms.contact(page);
  await fill(form, MEERA);
  await formHydrated(submit(form));
  // held, so the pending state can be seen before the answer
  await holdActions(page);
  const actionPosts = postCounter(page, 'actions');
  await submit(form).dblclick();
  await expect(submit(form)).toHaveText('Adding…');
  await expect(submit(form)).toBeDisabled();
  await expect(okNotice(form)).toHaveText('Added Meera Joshi.');
  // the page sent one server action: the DB alone could not tell, as a second POST
  // may still be held when the first one's answer lands
  expect(actionPosts()).toBe(1);
  await expect.poll(async () => (await contacts(lead.id)).length).toBe(1);
  await page.reload();
  await expect(rows(page)).toHaveCount(1);
});

test('T-CRM-155 · E8 a refused Add contact wipes the fields', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  const form = forms.contact(page);
  await fill(form, { ...MEERA, primary: true });
  await submitForm(form);
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  await expectNotThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(form, 'name')).toHaveValue('');
      await expect(field(form, 'designation')).toHaveValue('');
      await expect(field(form, 'phone')).toHaveValue('');
      await expect(field(form, 'email')).toHaveValue('');
      await expect(field(form, 'isPrimary')).not.toBeChecked();
    },
    fixed: async () => {
      await expect(field(form, 'name')).toHaveValue(MEERA.name);
      await expect(field(form, 'designation')).toHaveValue(MEERA.designation);
      await expect(field(form, 'phone')).toHaveValue(MEERA.phone);
      await expect(field(form, 'email')).toHaveValue(MEERA.email);
      await expect(field(form, 'isPrimary')).toBeChecked();
    },
  });
  expect(await contacts(lead.id)).toEqual([]);
});
