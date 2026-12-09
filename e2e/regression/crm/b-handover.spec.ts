import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { uniqueCode } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  NOT_REACHABLE,
  PROVISION,
  apiOf,
  expectCrashPage,
  expectNoCrash,
  field,
  forms,
  gotoLead,
  handovers,
  holdActions,
  leadRow,
  lostLead,
  makeProject,
  okNotice,
  openHandover,
  openLead,
  openLeadPage,
  ownTenant,
  padTo,
  postCounter,
  principalId,
  projectCount,
  projectsCoded,
  refusal,
  stagePill,
  submit,
  submitForm,
  userOf,
  waitAnswered,
  wonLead,
} from './_helpers-b';

/**
 * T-CRM-174…193: Hand over to delivery (`[leadId]/handover-drawer.tsx`,
 * `forms.tsx` HandoverForm, `actions.ts` handOverLead → `POST /leads/:id/handover`,
 * `lead-handover.ts`).
 *
 * Every test runs in this worker's own tenant (`ownTenant`). A worker runs one
 * test at a time, so the tenant's project count is stable inside a test and
 * "project count unchanged" is exact.
 *
 * Plan deviation: the plan's literal project codes are made unique per run
 * (`uniqueCode`), because the database is reused across runs and a code is unique
 * per tenant.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

const HANDED_OVER = 'Handed over. The project exists, this opportunity is marked won against it, and what was confirmed is recorded.';

async function salesPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, leadId);
  return page;
}

interface Handover {
  readonly code: string;
  readonly name?: string;
  readonly value?: string;
  readonly scope?: boolean;
  readonly commercials?: boolean;
  readonly loi?: boolean;
  readonly loiDate?: string;
  readonly notes?: string;
}

async function fillHandover(drawer: Locator, h: Handover): Promise<void> {
  await field(drawer, 'code').fill(h.code);
  if (h.name !== undefined) await field(drawer, 'name').fill(h.name);
  if (h.value !== undefined) await field(drawer, 'originalValue').fill(h.value);
  if (h.scope !== false) await field(drawer, 'scopeConfirmed').check();
  if (h.commercials !== false) await field(drawer, 'commercialsConfirmed').check();
  if (h.loi === true) await field(drawer, 'loiReceived').check();
  if (h.loiDate !== undefined) await field(drawer, 'loiDate').fill(h.loiDate);
  if (h.notes !== undefined) await field(drawer, 'notes').fill(h.notes);
}

/** Open the drawer, fill it and press Hand it over. */
async function handOver(page: Page, h: Handover): Promise<Locator> {
  const drawer = await openHandover(page);
  await fillHandover(drawer, h);
  await submitForm(forms.handover(page));
  return forms.handover(page);
}

const CRASH = /This page couldn.t load|^Something went wrong on our side$/i;

test('T-CRM-174 · Hand over from Negotiating: drawer, project, handover record', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'negotiation', { estimatedValue: '385000000' });
  const page = await salesPage(asUser, lead.id);
  const drawer = await openHandover(page);
  // the drawer: the client's name, the lead as it stands, the name defaulted from the client
  await expect(drawer.locator('h5.ct')).toHaveText(lead.clientName);
  await expect(drawer.locator('dl.kv dt')).toHaveText(['Stage', 'Value', 'Scope', 'Owner']);
  await expect(drawer.locator('dl.kv dd')).toHaveText(['Negotiating', '₹38,50,000.00', 'Office fit-out, Bengaluru', 'No owner']);
  await expect(field(drawer, 'name')).toHaveValue(lead.clientName);

  const code = uniqueCode('JAL', testId, 32);
  await fillHandover(drawer, {
    code,
    name: 'Jalatarang corporate office, Hinjewadi',
    value: '38,50,000',
    loi: true,
    loiDate: '2026-09-25',
    notes: 'Client wants handover before Diwali.',
  });
  await submitForm(forms.handover(page));
  // the answer has landed: the re-rendered header reads Won
  await expect(stagePill(page)).toHaveText('Won');
  await expectNotThrottled(page);
  // the success sentence, where the person who pressed the button would read it
  await bug('CF-RG-23', {
    symptom: async () => {
      // never drawn: the drawer, and the form holding `succeeded(...)`, unmount once the lead is
      // converted (`[leadId]/page.tsx:121` renders the drawer only while `convertedProjectId === null`)
      await expect(page.getByText(HANDED_OVER, { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(HANDED_OVER, { exact: true })).toHaveCount(1);
    },
  });

  const projects = await projectsCoded(own, code);
  expect(projects).toHaveLength(1);
  const project = projects[0] ?? {};
  expect(project['state']).toBe('won');
  expect(project['client_name']).toBe(lead.clientName);
  expect(project['original_value']).toBe('385000000');
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('won');
  expect(row['converted_project_id']).toBe(project['id']);
  expect(row['version']).toBe(lead.version + 1);
  expect(await handovers(lead.id)).toEqual([
    {
      project_id: project['id'],
      scope_confirmed: true,
      commercials_confirmed: true,
      loi_received: true,
      loi_date: '2026-09-25',
      notes: 'Client wants handover before Diwali.',
      handed_by: await principalId(own, userOf(own, 'sales')),
    },
  ]);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Won');
  await expect(page.getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
});

test('T-CRM-175 · The handover drawer closes and writes nothing', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const projectsBefore = await projectCount(own);
  const page = await salesPage(asUser, lead.id);
  const drawer = await openHandover(page);
  const code = uniqueCode('HO', testId, 32);
  await field(drawer, 'code').fill(code);
  await drawer.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(stagePill(page)).toHaveText('Negotiating');
  expect(await projectsCoded(own, code)).toEqual([]);
  expect(await projectCount(own)).toBe(projectsBefore);
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
});

test('T-CRM-176 · The drawer does not carry the lead\'s value into Contract value', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation', { estimatedValue: '385000000' });
  const page = await salesPage(asUser, lead.id);
  const drawer = await openHandover(page);
  await expectNotThrottled(page);
  await bug('J-15', {
    symptom: async () => {
      await expect(field(drawer, 'originalValue')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(drawer, 'originalValue')).toHaveValue('38,50,000.00');
    },
  });
});

test('T-CRM-177 · E1 handover with a confirmation unticked', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const code = uniqueCode('HO', testId, 32);
  const page = await salesPage(asUser, lead.id);
  const form = await handOver(page, { code, commercials: false });
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A job cannot be handed over until the scope and the commercials are both confirmed.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await projectsCoded(own, code)).toEqual([]);
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
});

test('T-CRM-178 · E1 handover with an empty code crashes (RC3)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const projectsBefore = await projectCount(own);
  const page = await salesPage(asUser, lead.id);
  const drawer = await openHandover(page);
  const code = field(drawer, 'code');
  await formHydrated(code);
  await code.evaluate((el) => el.removeAttribute('required'));
  await fillHandover(drawer, { code: '' });
  await submitForm(forms.handover(page));
  await expect(refusal(forms.handover(page)).or(page.getByText(CRASH)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(forms.handover(page)).locator('strong.t')).toContainText('Project code is required');
    },
  });
  expect(await projectCount(own)).toBe(projectsBefore);
  expect(await leadRow(lead.id)).toEqual(before);
});

test('T-CRM-179 · E2 LOI ticked with no date is refused before anything is written', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const projectsBefore = await projectCount(own);
  const page = await salesPage(asUser, lead.id);
  const form = await handOver(page, { code: uniqueCode('HO', testId, 32), loi: true });
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText(/^Say what date the letter of intent is dated\. \(VALIDATION_FAILED, request [^)]+\)$/);
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  // no orphan project: the refusal comes before the INSERT
  expect(await projectCount(own)).toBe(projectsBefore);
  expect(await leadRow(lead.id)).toEqual(before);
});

test('T-CRM-181 · E2 a typo in Contract value crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const projectsBefore = await projectCount(own);
  for (const typo of ['10.005', 'ten lakh']) {
    const page = await salesPage(asUser, lead.id);
    const form = await handOver(page, { code: uniqueCode(`HO${typo === '10.005' ? 'A' : 'B'}`, testId, 32), value: typo });
    await expect(refusal(form).or(page.getByText(CRASH)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expectNoCrash(page);
        await expect(refusal(form).locator('strong.t')).toContainText('Contract value');
        await expect(field(form, 'originalValue')).toHaveValue(typo);
      },
    });
    expect(await projectCount(own)).toBe(projectsBefore);
    expect(await leadRow(lead.id)).toEqual(before);
  }
});

test('T-CRM-182 · E3 project code at 32 and 33 characters (RC3)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const a = await openLead(sales, testId, 'negotiation', {}, 'A');
  const b = await openLead(sales, testId, 'negotiation', {}, 'B');
  const at32 = padTo(uniqueCode('JALA', testId, 32), 32, '0');
  const at33 = padTo(uniqueCode('JALB', testId, 32), 33, '0');
  // A: 32 characters, the contract's maximum
  const pa = await salesPage(asUser, a.id);
  await handOver(pa, { code: at32 });
  await expect(stagePill(pa)).toHaveText('Won');
  expect(await projectsCoded(own, at32)).toHaveLength(1);
  await pa.reload();
  await expect(stagePill(pa)).toHaveText('Won');
  // B: 33 characters
  const before = await leadRow(b.id);
  const pb = await salesPage(asUser, b.id);
  const form = await handOver(pb, { code: at33 });
  await expect(refusal(form).or(pb.getByText(CRASH)).first()).toBeVisible();
  await expectNotThrottled(pb);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(pb);
    },
    fixed: async () => {
      await expectNoCrash(pb);
      await expect(refusal(form).locator('strong.t')).toContainText('Project code');
      await expect(field(form, 'code')).toHaveValue(at33);
    },
  });
  expect(await projectsCoded(own, at33)).toEqual([]);
  expect(await leadRow(b.id)).toEqual(before);
});

test('T-CRM-183 · E3 contract value empty is not zero', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const a = await openLead(sales, testId, 'negotiation', {}, 'A');
  const b = await openLead(sales, testId, 'negotiation', {}, 'B');
  const codeA = uniqueCode('EMPA', testId, 32);
  const codeB = uniqueCode('ZERB', testId, 32);
  const pa = await salesPage(asUser, a.id);
  // the drawer prefills the lead's own value (J-15 b): this row leaves Contract value empty, so it clears the field first
  await handOver(pa, { code: codeA, value: '' });
  await expect(stagePill(pa)).toHaveText('Won');
  const pb = await salesPage(asUser, b.id);
  await handOver(pb, { code: codeB, value: '0' });
  await expect(stagePill(pb)).toHaveText('Won');
  expect((await projectsCoded(own, codeA))[0]?.['original_value']).toBeNull();
  expect((await projectsCoded(own, codeB))[0]?.['original_value']).toBe('0');
  // project A's contract reads "—" on /projects; B's reads ₹0.00. Read by the administrator: All projects needs the
  // Projects module, which sales does not hold (N-01); the handover above is sales'
  const pm = await asUser(userOf(own, 'admin'));
  await pm.goto(`/projects?q=${encodeURIComponent(codeA)}`);
  const rowA = pm.locator('table tbody tr').filter({ has: pm.getByRole('link', { name: codeA, exact: true }) });
  await expect(rowA).toHaveCount(1);
  await expect(rowA.locator('span[title="No contract value yet"]')).toHaveText('—');
  await pm.goto(`/projects?q=${encodeURIComponent(codeB)}`);
  const rowB = pm.locator('table tbody tr').filter({ has: pm.getByRole('link', { name: codeB, exact: true }) });
  await expect(rowB).toHaveCount(1);
  await expect(rowB.locator('span[title="No contract value yet"]')).toHaveCount(0);
  await expect(rowB.locator('td span.num').first()).toHaveText('₹0.00');
});

test('T-CRM-184 · E4 a zero-role login hands a lead over', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const viaUi = await openLead(sales, testId, 'negotiation', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'negotiation', {}, 'API');
  const codeUi = uniqueCode('ZUI', testId, 32);
  const codeApi = uniqueCode('ZAPI', testId, 32);
  const page = await asUser(userOf(own, 'zero'));
  await gotoLead(page, viaUi.id);
  const offered = await page.getByRole('button', { name: 'Hand over to delivery' }).count();
  if (offered === 1) {
    await handOver(page, { code: codeUi });
    await expect(stagePill(page).filter({ hasText: /^Won$/ }).or(refusal(forms.handover(page))).first()).toBeVisible();
  }
  const res = await apiOf(own, 'zero').post(`/api/v1/projects/leads/${viaApi.id}/handover`, {
    code: codeApi,
    name: viaApi.clientName,
    scopeConfirmed: true,
    commercialsConfirmed: true,
    loiReceived: false,
    expectedVersion: viaApi.version,
  });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      // handed over: the lead reads Won (the success sentence itself is never drawn — T-CRM-174)
      await expect(stagePill(page)).toHaveText('Won');
      expect(await projectsCoded(own, codeUi)).toHaveLength(1);
      expect(res.status).toBe(201);
      expect(await projectsCoded(own, codeApi)).toHaveLength(1);
      // and the page still reads Won after a reload
      await gotoLead(page, viaUi.id);
      await expect(stagePill(page)).toHaveText('Won');
    },
    fixed: async () => {
      expect(offered).toBe(0);
      expect(await projectsCoded(own, codeUi)).toEqual([]);
      expect(res.status).toBe(403);
      expect(await projectsCoded(own, codeApi)).toEqual([]);
      await gotoLead(page, viaUi.id);
      await expect(stagePill(page).filter({ hasText: /^Won$/ })).toHaveCount(0);
    },
  });
});

test('T-CRM-185 · E5 handover with the API down', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const code = uniqueCode('HO', testId, 32);
  const page = await salesPage(asUser, lead.id);
  await rerouteActionsToDead(page, 'web');
  const form = await handOver(page, { code });
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expect(refusal(form).locator('strong.t')).toHaveText(NOT_REACHABLE);
  expect(await projectsCoded(own, code)).toEqual([]);
  expect(await leadRow(lead.id)).toEqual(before);
  await page.unrouteAll({ behavior: 'wait' });
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
});

test('T-CRM-186 · E6 handover from a stale page leaves an orphan project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const tabB = await salesPage(asUser, lead.id);
  const tabA = await salesPage(asUser, lead.id);
  const edit = forms.edit(tabA);
  await field(edit, 'city').fill('Pune');
  await submitForm(edit);
  await waitAnswered(tabA, edit);
  await expect.poll(async () => (await leadRow(lead.id))['city']).toBe('Pune');

  const code = uniqueCode('STALE', testId, 32);
  const form = await handOver(tabB, { code });
  await waitAnswered(tabB, form);
  // the stale refusal (409), whichever way the bug goes
  await expect(refusal(form).locator('strong.t')).toHaveText(/^this lead was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
  const row = await leadRow(lead.id);
  expect(row['converted_project_id']).toBeNull();
  expect(row['stage']).toBe('negotiation');
  await expectNotThrottled(tabB);
  await bug(['CF-CRM-03', 'RPT-D-2'], {
    symptom: async () => {
      // a 409 commits: the project the refused handover INSERTed stays
      const projects = await projectsCoded(own, code);
      expect(projects.map((p) => p['state'])).toEqual(['won']);
    },
    fixed: async () => {
      expect(await projectsCoded(own, code)).toEqual([]);
    },
  });
});

test('T-CRM-187 · E7 double click on Hand it over', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const code = uniqueCode('HO', testId, 32);
  const page = await salesPage(asUser, lead.id);
  const drawer = await openHandover(page);
  await fillHandover(drawer, { code });
  const form = forms.handover(page);
  await formHydrated(submit(form));
  // held, so the pending state can be seen before the answer
  await holdActions(page);
  const actionPosts = postCounter(page, 'actions');
  await submit(form).dblclick();
  await expect(submit(form)).toHaveText('Handing over…');
  await expect(submit(form)).toBeDisabled();
  await expect(stagePill(page)).toHaveText('Won');
  // the page sent one server action, not two: a second handover would be refused by the
  // lead's own guard, so the DB alone cannot tell
  expect(actionPosts()).toBe(1);
  expect(await projectsCoded(own, code)).toHaveLength(1);
  expect(await handovers(lead.id)).toHaveLength(1);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Won');
});

test('T-CRM-188 · E8 a refused handover wipes the form', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const code = uniqueCode('HO', testId, 32);
  const page = await salesPage(asUser, lead.id);
  const form = await handOver(page, {
    code,
    name: 'Jalatarang corporate office, Hinjewadi',
    notes: 'Client wants handover before Diwali.',
    commercials: false,
  });
  await waitAnswered(page, form);
  await expect(refusal(form)).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(field(form, 'code')).toHaveValue('');
      await expect(field(form, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'code')).toHaveValue(code);
      await expect(field(form, 'name')).toHaveValue('Jalatarang corporate office, Hinjewadi');
      await expect(field(form, 'notes')).toHaveValue('Client wants handover before Diwali.');
    },
  });
});

test('T-CRM-189 · A handover code already used by a project', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const taken = await makeProject(apiOf(own, 'admin'), testId, 'SKY');
  const lead = await openLead(sales, testId, 'negotiation');
  const before = await leadRow(lead.id);
  const page = await salesPage(asUser, lead.id);
  const form = await handOver(page, { code: taken.code });
  await waitAnswered(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText(/^A project already uses that code\. \(VALIDATION_FAILED, request [^)]+\)$/);
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await projectsCoded(own, taken.code)).toHaveLength(1);
  expect(await leadRow(lead.id)).toEqual(before);
});

test('T-CRM-190 · A handover code differing only in case is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const taken = await makeProject(apiOf(own, 'admin'), testId, 'SKY');
  const lower = taken.code.toLowerCase();
  const lead = await openLead(sales, testId, 'negotiation');
  const page = await salesPage(asUser, lead.id);
  const form = await handOver(page, { code: lower });
  await expect(stagePill(page).filter({ hasText: /^Won$/ }).or(refusal(form)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('D-11', {
    symptom: async () => {
      // both are created
      await expect(stagePill(page)).toHaveText('Won');
      expect(await projectsCoded(own, taken.code)).toHaveLength(1);
      expect(await projectsCoded(own, lower)).toHaveLength(1);
      await page.reload();
      await expect(stagePill(page)).toHaveText('Won');
    },
    fixed: async () => {
      // a refusal naming the code that already exists
      await expect(refusal(form).locator('strong.t')).toContainText(taken.code);
      expect(await projectsCoded(own, lower)).toEqual([]);
      expect((await leadRow(lead.id))['stage']).toBe('negotiation');
      await page.reload();
      await expect(stagePill(page)).toHaveText('Negotiating');
    },
  });
});

test.describe.serial('a Won lead handed over twice', () => {
  let leadId = '';
  let code = '';
  let offeredFirst = 0;

  test('T-CRM-191 · Hand over a Won lead: refused, but the project is created', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    const lead = await wonLead(apiOf(own, 'sales'), testId);
    leadId = lead.id;
    code = uniqueCode('HO-WON', testId, 32);
    const page = await salesPage(asUser, lead.id);
    offeredFirst = await page.getByRole('button', { name: 'Hand over to delivery' }).count();
    let form: Locator | null = null;
    if (offeredFirst === 1) {
      form = await handOver(page, { code });
      await expect(refusal(form).or(stagePill(page).filter({ hasText: /^Won$/ })).first()).toBeVisible();
    }
    await expectNotThrottled(page);
    await bug(['CF-CRM-03', 'RPT-D-2'], {
      symptom: async () => {
        expect(offeredFirst).toBe(1);
        await expect(refusal(form ?? forms.handover(page)).locator('strong.t')).toHaveText(/^a lead at stage won cannot be converted \(CONFLICT, request [^)]+\)$/);
        await expect(refusal(form ?? forms.handover(page)).locator('p')).toHaveText('Nothing was saved.');
        const projects = await projectsCoded(own, code);
        expect(projects.map((p) => p['state'])).toEqual(['won']);
        expect((await leadRow(lead.id))['converted_project_id']).toBeNull();
        // and the Projects list shows it, as Won: read by the administrator, since All projects needs the Projects
        // module and sales holds none (N-01)
        const pm = await asUser(userOf(own, 'admin'));
        await pm.goto(`/projects?q=${encodeURIComponent(code)}`);
        const row = pm.locator('table tbody tr').filter({ has: pm.getByRole('link', { name: code, exact: true }) });
        await expect(row).toHaveCount(1);
        await expect(row.locator('.sub.alt')).toHaveText(/^Won(?: · .+)?$/);
      },
      fixed: async () => {
        // the button is not offered, the handover is refused leaving no project row (and
        // `converted_project_id` NULL), or it succeeds: either way no orphan row
        const projects = await projectsCoded(own, code);
        const converted = (await leadRow(lead.id))['converted_project_id'];
        if (converted === null) expect(projects).toEqual([]);
        else expect(projects.map((p) => p['id'])).toEqual([converted]);
      },
    });
  });

  test('T-CRM-192 · Retrying the Won handover says the code is taken', { tag: ['@bug'] }, async ({ asUser }) => {
    expect(leadId, 'T-CRM-191 must run first: it builds this lead').not.toBe('');
    const page = await salesPage(asUser, leadId);
    const offered = await page.getByRole('button', { name: 'Hand over to delivery' }).count();
    let form: Locator | null = null;
    if (offered === 1) {
      form = await handOver(page, { code });
      await expect(refusal(form).or(stagePill(page).filter({ hasText: /^Won$/ })).first()).toBeVisible();
    }
    await expectNotThrottled(page);
    await bug('CF-CRM-03', {
      symptom: async () => {
        await expect(refusal(form ?? forms.handover(page)).locator('strong.t')).toHaveText(/^A project already uses that code\. \(VALIDATION_FAILED, request [^)]+\)$/);
        // still one orphan row
        expect((await projectsCoded(own, code)).map((p) => p['state'])).toEqual(['won']);
        expect((await leadRow(leadId))['converted_project_id']).toBeNull();
      },
      fixed: async () => {
        // the first attempt left nothing, so this one behaves as the first did
        const converted = (await leadRow(leadId))['converted_project_id'];
        const projects = await projectsCoded(own, code);
        if (converted === null) {
          expect(projects).toEqual([]);
          if (form !== null) await expect(refusal(form).locator('strong.t')).not.toContainText('already uses that code');
        } else {
          expect(projects.map((p) => p['id'])).toEqual([converted]);
        }
      },
    });
  });
});

test('T-CRM-193 · Hand over a Lost lead: refused, but the project is created', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await lostLead(apiOf(own, 'sales'), testId, 'Went with another contractor');
  const code = uniqueCode('HO-LOST', testId, 32);
  const page = await salesPage(asUser, lead.id);
  const offered = await page.getByRole('button', { name: 'Hand over to delivery' }).count();
  let form: Locator | null = null;
  if (offered === 1) {
    form = await handOver(page, { code });
    await waitAnswered(page, form);
  }
  await expectNotThrottled(page);
  await bug('CF-CRM-03', {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(refusal(form ?? forms.handover(page)).locator('strong.t')).toHaveText(/^a lead at stage rejected cannot be converted \(CONFLICT, request [^)]+\)$/);
      expect((await projectsCoded(own, code)).map((p) => p['state'])).toEqual(['won']);
    },
    fixed: async () => {
      // the button is not offered on a Lost lead
      expect(offered).toBe(0);
      expect(await projectsCoded(own, code)).toEqual([]);
    },
  });
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('rejected');
  expect(row['converted_project_id']).toBeNull();
});
