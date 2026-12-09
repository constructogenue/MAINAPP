import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectUnreachable } from '../stock/_helpers';
import { expectApiNotThrottled } from '../orders/_helpers';
import {
  AG,
  AG_STAGES,
  AG_STATUS,
  CONTRACT,
  FOUR_STAGES,
  FOUR_STAGES_TEXT,
  agreementRow,
  asApi,
  doubleClick,
  expectApiRefusal,
  expectCrash,
  expectNoCrash,
  expectOwn,
  annotateRole,
  expectRoleAnswer,
  expectStateRefusal,
  expectStateRefusalApi,
  formWith,
  handOverProject,
  h1,
  hydrated,
  input,
  makeAgreement,
  makeProject,
  openTab,
  padTo,
  press,
  readAgreement,
  refusalOf,
  sectionOf,
  signAgreement,
  stageRows,
  successOf,
  tabPath,
  userOf,
  type StageInput,
  type Tenant,
} from './_helpers-b';
import { stagesVersion } from '../support/db';

/** T-DB-144 to T-DB-168: Commercials, the payment stages and the agreement's status (`commercials/forms.tsx`, `actions.ts`). */

const REPLACE = 'Replace the schedule';
const RECORD = 'Record it';
const SAVE = 'Save the agreement';

const stagesForm = (page: Page): Locator => formWith(page.locator('main'), REPLACE);
const statusForm = (page: Page): Locator => formWith(page.locator('main'), RECORD);
const agreementForm = (page: Page): Locator => formWith(page.locator('main'), SAVE);

function kv(page: Page, label: string): Locator {
  return page
    .locator('main dl.kv dt')
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]');
}

/** The payment-stage rows as their cells: `#`, stage, released by, share, amount. */
async function stageCells(page: Page): Promise<string[][]> {
  const rows = sectionOf(page, 'Payment stages').locator('table.tbl tbody tr');
  const out: string[][] = [];
  for (const row of await rows.all()) out.push((await row.locator('td').allTextContents()).map((s) => s.trim()));
  return out;
}

async function open(page: Page, projectId: string): Promise<void> {
  await openTab(page, projectId, 'commercials', 'Commercials');
}

/** The schedule form, typed with `text` and pressed. */
async function replace(page: Page, text: string): Promise<Locator> {
  const form = await hydrated(stagesForm(page), REPLACE);
  await input(form, 'stages').fill(text);
  await press(page, form, REPLACE);
  return form;
}

/** A project with an agreement at ₹29,60,000 (and `stages` when given), as admin. */
async function setup(tenant: Tenant, testId: string, stages?: readonly StageInput[]) {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeAgreement(admin, p.id, stages === undefined ? {} : { stages });
  return { p, admin };
}

/** CF-RG-23's mechanism: a form that unmounts when the agreement is signed takes its message with it. */
async function expectMessage(page: Page, text: string): Promise<void> {
  await expectNotThrottled(page);
  const shown = page.locator('main').getByText(text, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(shown).toHaveCount(0);
    },
    fixed: async () => {
      await expect(shown).toHaveCount(1);
    },
  });
}

test('T-DB-144 · Replace the schedule: four stages come to 100%', async ({ tenant, as, testId }) => {
  const { p, admin } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, FOUR_STAGES_TEXT);
  await expect(successOf(form)).toHaveText('Saved. The stages come to 100%, so the agreement can be signed.');
  const check = async (): Promise<void> => {
    await expect.poll(() => stageCells(page)).toEqual([
      ['1', 'Mobilisation advance', 'On signing', '10%', '₹2,96,000.00'],
      ['2', 'Design sign-off', 'GFC drawings approved', '40%', '₹11,84,000.00'],
      ['3', 'Material on site', '80% material delivered', '40%', '₹11,84,000.00'],
      ['4', 'Handover', 'Handover certificate', '10%', '₹2,96,000.00'],
    ]);
    await expect(kv(page, 'Stages account for')).toHaveText('100% All of it');
  };
  await check();
  const rows = await stageRows(tenant, p.id);
  expect(rows.map((r) => [r['position'], r['name'], r['trigger'], r['share_bp']])).toEqual([
    [0, 'Mobilisation advance', 'On signing', 1000],
    [1, 'Design sign-off', 'GFC drawings approved', 4000],
    [2, 'Material on site', '80% material delivered', 4000],
    [3, 'Handover', 'Handover certificate', 1000],
  ]);
  const wire = await readAgreement(admin, p.id);
  expect(wire.agreement?.stages.map((s) => s.amountPaise)).toEqual(['29600000', '118400000', '118400000', '29600000']);
  expect(wire.agreement?.allocatedBp).toBe(10000);
  await page.reload();
  await check();
});

test('T-DB-145 · Stage amounts round per stage, and the last takes the remainder', async ({ tenant, as, testId }) => {
  const { p, admin } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  await replace(page, ['Advance | 33.33', 'Progress | 33.33', 'Final | 33.34'].join('\n'));
  await expect(sectionOf(page, 'Payment stages').locator('table.tbl tbody tr')).toHaveCount(3);
  await expect.poll(async () => (await stageCells(page)).map((r) => r[4])).toEqual(['₹9,86,568.00', '₹9,86,568.00', '₹9,86,864.00']);
  const wire = await readAgreement(admin, p.id);
  // 296000000 × 3333 / 10000 = 98656800 (twice); the last is 296000000 − 197313600
  expect(wire.agreement?.stages.map((s) => s.amountPaise)).toEqual(['98656800', '98656800', '98686400']);
  expect(wire.agreement?.stages.map((s) => s.shareBp)).toEqual([3333, 3333, 3334]);
  expect(wire.agreement?.stages.reduce((sum, s) => sum + BigInt(s.amountPaise ?? '0'), 0n).toString()).toBe(CONTRACT);
  await page.reload();
  await expect.poll(async () => (await stageCells(page)).map((r) => r[4])).toEqual(['₹9,86,568.00', '₹9,86,568.00', '₹9,86,864.00']);
});

test('T-DB-146 · An under-100% schedule prints the remainder on its last stage', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p, admin } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, ['Advance | 30', 'Final | 30'].join('\n'));
  await expect(successOf(form)).toHaveText('Saved. They come to 60% — signing is refused until they come to 100%.');
  await expect(kv(page, 'Stages account for')).toHaveText('60% 40% of the contract is not in any stage');
  const wire = await readAgreement(admin, p.id);
  const issue = await hydrated(statusForm(page), RECORD);
  await input(issue, 'status').selectOption('issued');
  await press(page, issue, RECORD);
  await expect(issue.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  const row = await agreementRow(tenant, p.id);
  const after = await readAgreement(admin, p.id);
  await expectNotThrottled(page);
  await bug('RPT-D-26', {
    symptom: async () => {
      // the Final row says 30% but prints the 70% remainder, and the agreement could still be issued
      expect(wire.agreement?.stages.map((s) => [s.shareBp, s.amountPaise])).toEqual([[3000, '88800000'], [3000, '207200000']]);
      await expect.poll(async () => (await stageCells(page)).map((r) => [r[3], r[4]])).toEqual([['30%', '₹8,88,000.00'], ['30%', '₹20,72,000.00']]);
      await expect(successOf(issue)).toHaveText('Recorded as issued.');
      expect(row?.['status']).toBe('issued');
    },
    fixed: async () => {
      // each stage as entered: a schedule short of the whole prints each stage at its own share, and may be recorded issued
      // while it is being settled (it is signing that needs 100%)
      await expect(successOf(issue)).toHaveText('Recorded as issued.');
      expect(row?.['status']).toBe('issued');
      expect(after.agreement?.stages.map((s) => [s.shareBp, s.amountPaise])).toEqual([[3000, '88800000'], [3000, '88800000']]);
      await expect.poll(async () => (await stageCells(page)).map((r) => [r[3], r[4]])).toEqual([['30%', '₹8,88,000.00'], ['30%', '₹8,88,000.00']]);
    },
  });
});

test('T-DB-147 · A schedule over 100% is refused', async ({ tenant, as, testId }) => {
  const { p, admin } = await setup(tenant, testId, FOUR_STAGES);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, ['A | 60', 'B | 50'].join('\n'));
  await expectApiRefusal(form, 'Those stages come to 110% of the contract, which is more than all of it.', 'VALIDATION_FAILED');
  expect((await stageRows(tenant, p.id)).map((r) => [r['name'], r['share_bp']])).toEqual(FOUR_STAGES.map((s) => [s.name, s.shareBp]));
  const res = await admin.put(AG_STAGES(p.id), { expectedStagesVersion: await stagesVersion(p.id), stages: [{ name: 'A', shareBp: 6000 }, { name: 'B', shareBp: 5000 }] });
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Those stages come to 110% of the contract, which is more than all of it.' });
  await page.reload();
  await expect.poll(async () => (await stageCells(page)).map((r) => r[1])).toEqual(FOUR_STAGES.map((s) => s.name));
});

test('T-DB-148 · E1 Replace the schedule: a line without a share', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, 'Design fee');
  await expectOwn(form, 'Line 1 needs a name and a share, separated by a bar.');
  expect(await stageRows(tenant, p.id)).toEqual([]);
  await page.reload();
  await expect(sectionOf(page, 'Payment stages').locator('.empty .es-h')).toHaveText('No stages yet');
});

test('T-DB-149 · E2 Replace the schedule: a share that is not a percentage', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, 'Advance | ten');
  await expectOwn(form, 'Line 1: "ten" is not a percentage.');
  await replace(page, 'Advance | 10.005');
  await expectOwn(form, 'Line 1: "10.005" is not a percentage.');
  expect(await stageRows(tenant, p.id)).toEqual([]);
});

test('T-DB-150 · E3 Replace the schedule: a zero share, and a name over 120 characters', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await replace(page, 'Advance | 0');
  await expectOwn(form, 'Line 1: a share is between 0.01% and 100%.');
  expect(await stageRows(tenant, p.id)).toEqual([]);
  const long = padTo('Mobilisation advance on signing ', 121);
  await replace(page, `${long} | 10`);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await stageRows(tenant, p.id)).toEqual([]);
});

test('T-DB-151 · E3 Replace the schedule with nothing', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const page = await as('admin');
  await open(page, p.id);
  expect((await stageRows(tenant, p.id)).length).toBe(4);
  const form = await replace(page, '');
  await expect(successOf(form)).toHaveText('Saved. They come to 0% — signing is refused until they come to 100%.');
  await expect(sectionOf(page, 'Payment stages').locator('.empty .es-h')).toHaveText('No stages yet');
  expect(await stageRows(tenant, p.id)).toEqual([]);
  await page.reload();
  await expect(sectionOf(page, 'Payment stages').locator('.empty .es-h')).toHaveText('No stages yet');
});

test('T-DB-152 · E4 Replace the schedule: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const { p } = await setup(tenant, testId);
  const res = await asApi(userOf(tenant, 'zero')).put(AG_STAGES(p.id), { expectedStagesVersion: await stagesVersion(p.id), stages: [{ name: 'Zero-role stage', trigger: '', shareBp: 1000 }] });
  const landed = expectRoleAnswer(res, 200);
  const rows = await stageRows(tenant, p.id);
  annotateRole(landed);
  if (landed) {
    expect(rows.map((r) => [r['name'], r['share_bp']])).toEqual([['Zero-role stage', 1000]]);
  } else {
    expect(rows).toEqual([]);
  }
});

test('T-DB-153 · E6 Replace the schedule from a stale tab: the last write wins', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  // S-11 / U-7: `setStages` deletes and reinserts the set. With no version it let a stale tab overwrite silently; since
  // CF-RG-81 the replacement names the schedule version its page read (migration 0145), and a stale one is refused.
  const { p } = await setup(tenant, testId);
  const a = await as('admin');
  const b = await as('admin');
  await open(a, p.id);
  await open(b, p.id);
  const bForm = await hydrated(stagesForm(b), REPLACE);
  await input(bForm, 'stages').fill(['Advance | 50', 'Final | 50'].join('\n'));
  const aForm = await replace(a, FOUR_STAGES_TEXT);
  await expect(successOf(aForm)).toHaveText('Saved. The stages come to 100%, so the agreement can be signed.');
  await press(b, bForm, REPLACE);
  await expect(bForm.getByRole('button', { name: REPLACE, exact: true })).toBeEnabled();
  const rows = await stageRows(tenant, p.id);
  await expectNotThrottled(b);
  await bug('CF-RG-81', {
    symptom: async () => {
      // B's two stages replace A's four, and B is told so with a success
      await expect(successOf(bForm)).toHaveText('Saved. The stages come to 100%, so the agreement can be signed.');
      expect(rows.map((r) => r['name'])).toEqual(['Advance', 'Final']);
    },
    fixed: async () => {
      // B is refused as stale and A's four stages stay
      await expect(refusalOf(bForm)).toBeVisible();
      expect(rows.map((r) => r['name'])).toEqual(FOUR_STAGES.map((s) => s.name));
    },
  });
});

test('T-DB-154 · E7 Replace the schedule: a double click writes one schedule', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(stagesForm(page), REPLACE);
  await input(form, 'stages').fill(FOUR_STAGES_TEXT);
  const { sent } = await doubleClick(page, form, REPLACE);
  // one POST, or two that replace the schedule with the same four stages: the notice is the same
  await expect(successOf(form)).toHaveText('Saved. The stages come to 100%, so the agreement can be signed.');
  expect((await stageRows(tenant, p.id)).length, `${String(sent)} POSTs`).toBe(4);
  await expect(successOf(form)).toHaveCount(1);
  await page.reload();
  await expect.poll(async () => (await stageCells(page)).map((r) => r[1])).toEqual(FOUR_STAGES.map((st) => st.name));
});

test('T-DB-155 · E8 Replace the schedule: a refusal wipes the typed stages', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(stagesForm(page), REPLACE);
  const typed = ['Stage 1 | 20', 'Stage 2 | 20', 'Stage 3 | 20', 'Stage 4 | 20', 'Stage 5 | 20', 'Stage 6 | 10'].join('\n');
  await input(form, 'stages').fill(typed);
  await press(page, form, REPLACE);
  await expectApiRefusal(form, 'Those stages come to 110% of the contract, which is more than all of it.', 'VALIDATION_FAILED');
  await expect(form.getByRole('button', { name: REPLACE, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      // the textarea reverts to the saved schedule
      await expect(input(form, 'stages')).toHaveValue(FOUR_STAGES_TEXT);
    },
    fixed: async () => {
      await expect(input(form, 'stages')).toHaveValue(typed);
    },
  });
  expect((await stageRows(tenant, p.id)).length).toBe(4);
});

test('T-DB-156 · Record the agreement as issued', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(statusForm(page), RECORD);
  await expect(input(form, 'status')).toHaveValue('issued');
  await press(page, form, RECORD);
  await expect(successOf(form)).toHaveText('Recorded as issued.');
  await expect(sectionOf(page, /^Agreement$/).locator('.pill').first()).toHaveText('issued');
  const row = await agreementRow(tenant, p.id);
  expect(row?.['status']).toBe('issued');
  expect(row?.['signed_on']).toBeNull();
  await page.reload();
  await expect(sectionOf(page, /^Agreement$/).locator('.pill').first()).toHaveText('issued');
});

test('T-DB-157 · Record it signed: value, date and 100% are required', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p, admin } = await setup(tenant, testId, [{ name: 'Advance', trigger: '', shareBp: 3000 }, { name: 'Final', trigger: '', shareBp: 3000 }]);
  const page = await as('admin');
  const sign = async (date: string): Promise<Locator> => {
    const form = await hydrated(statusForm(page), RECORD);
    await input(form, 'status').selectOption('signed');
    await input(form, 'signedOn').fill(date);
    await press(page, form, RECORD);
    return form;
  };
  const notSigned = async (): Promise<void> => {
    const row = await agreementRow(tenant, p.id);
    expect(row?.['status']).toBe('draft');
    expect(row?.['signed_on']).toBeNull();
  };
  await open(page, p.id);
  // (a) no date
  let form = await sign('');
  await expectApiRefusal(form, 'Say what date it was signed.', 'VALIDATION_FAILED');
  await notSigned();
  // (b) a date, with the stages at 60%
  form = await sign('2026-10-05');
  await expectApiRefusal(
    form,
    'The payment stages come to 60% of the contract. They have to come to 100% before it is signed, or the rest is never billed.',
    // what the agreement holds refuses it, not the request: a refusal of the record's state is 409 (CF-RG-85)
    'CONFLICT',
  );
  await notSigned();
  // (c) stages at 100%, but no contract value
  expect((await admin.put(AG_STAGES(p.id), { expectedStagesVersion: await stagesVersion(p.id), stages: FOUR_STAGES })).status).toBe(200);
  expect((await admin.put(AG(p.id), { engagementType: '', contractValuePaise: null, notes: '' })).status).toBe(200);
  await open(page, p.id);
  form = await sign('2026-10-05');
  // the agreement's own missing value refuses it: the record's state, 409 (CF-RG-85)
  await expectApiRefusal(form, 'An agreement cannot be signed without a contract value.', 'CONFLICT');
  await notSigned();
  // (d) the value set, 100%, a date
  expect((await admin.put(AG(p.id), { engagementType: '', contractValuePaise: CONTRACT, notes: '' })).status).toBe(200);
  await open(page, p.id);
  await sign('2026-10-05');
  const signed = async (): Promise<void> => {
    await expect(sectionOf(page, /^Agreement$/).locator('.pill').first()).toHaveText('signed');
    await expect(sectionOf(page, /^Agreement$/).getByText('Signed 2026-10-05')).toHaveCount(1);
    await expect(sectionOf(page, 'Payment stages').getByText('Signed, so the schedule is fixed.', { exact: false })).toHaveCount(1);
    await expect(sectionOf(page, 'Change it')).toHaveCount(0);
    await expect(stagesForm(page)).toHaveCount(0);
  };
  await signed();
  await expectMessage(page, 'Recorded as signed. The schedule is fixed now.');
  const row = await agreementRow(tenant, p.id);
  expect(row?.['status']).toBe('signed');
  expect(row?.['signed_on']).toBe('2026-10-05');
  await page.reload();
  await signed();
});

test('T-DB-158 · A signed agreement refuses every further write', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const { p, admin } = await setup(tenant, testId, FOUR_STAGES);
  await signAgreement(admin, p.id);
  const before = await agreementRow(tenant, p.id);
  const stagesBefore = await stageRows(tenant, p.id);
  const put = await admin.put(AG(p.id), { engagementType: 'Changed', contractValuePaise: '350000000', notes: 'x' });
  const stages = await admin.put(AG_STAGES(p.id), { expectedStagesVersion: await stagesVersion(p.id), stages: [{ name: 'Only', trigger: '', shareBp: 10000 }] });
  const status = await admin.post(AG_STATUS(p.id), { status: 'issued', signedOn: null });
  await expectStateRefusalApi(put, 'That agreement is signed. Change it with a change order, which goes through approval.');
  await expectStateRefusalApi(stages, 'That agreement is signed. Its stages cannot be rewritten.');
  await expectStateRefusalApi(status, 'That agreement is already signed.');
  expect(await agreementRow(tenant, p.id)).toEqual(before);
  expect(await stageRows(tenant, p.id)).toEqual(stagesBefore);
});

test('T-DB-159 · Flow: agreement stages sum to 100% → sign → frozen', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const save = await hydrated(agreementForm(page), SAVE);
  await input(save, 'contractValue').fill('29,60,000');
  await press(page, save, SAVE);
  await expect(sectionOf(page, /^Agreement$/)).toHaveCount(1);
  await replace(page, FOUR_STAGES_TEXT);
  await expect(kv(page, 'Stages account for')).toHaveText('100% All of it');
  let status = await hydrated(statusForm(page), RECORD);
  await input(status, 'status').selectOption('issued');
  await press(page, status, RECORD);
  await expect(successOf(status)).toHaveText('Recorded as issued.');
  status = await hydrated(statusForm(page), RECORD);
  await input(status, 'status').selectOption('signed');
  await input(status, 'signedOn').fill('2026-10-05');
  await press(page, status, RECORD);
  await page.reload();
  await expect(h1(page)).toHaveText('Commercials');
  // only the Agreement and the Payment stages (with amounts), and the fixed-schedule hint: no form remains
  await expect(page.locator('main section.card h2.ct')).toHaveText(['Agreement', 'Payment stages']);
  await expect(page.locator('main form')).toHaveCount(0);
  await expect(page.locator('main p.hint')).toHaveText(
    'Signed, so the schedule is fixed. Changing what is being built is a change order, which goes through the approval chain.',
  );
  await expect.poll(async () => (await stageCells(page)).map((r) => r[4])).toEqual(['₹2,96,000.00', '₹11,84,000.00', '₹11,84,000.00', '₹2,96,000.00']);
  const row = await agreementRow(tenant, p.id);
  expect(row?.['status']).toBe('signed');
  expect(row?.['signed_on']).toBe('2026-10-05');
  const rows = await stageRows(tenant, p.id);
  expect(rows.reduce((sum, r) => sum + Number(r['share_bp']), 0)).toBe(10000);
  const wire = await readAgreement(asApi(userOf(tenant, 'admin')), p.id);
  expect(wire.agreement?.stages.reduce((sum, s) => sum + BigInt(s.amountPaise ?? '0'), 0n).toString()).toBe(CONTRACT);
});

test('T-DB-160 · E2 Record it: an impossible date', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const { p, admin } = await setup(tenant, testId, FOUR_STAGES);
  const res = await admin.post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(AG_STATUS(p.id), { status: 'signed', signedOn: '2026-02-30' });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await expectApiNotThrottled();
  await bug('CF-RG-80', {
    symptom: async () => {
      // the route reports its own sentence for any malformed body, and names no field
      expect(res.body.message).toBe('Say whether it is issued or signed.');
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(res.body.details?.map((d) => d.path)).toEqual(['signedOn']);
    },
  });
  expect((await agreementRow(tenant, p.id))?.['status']).toBe('draft');
});

test('T-DB-161 · E4 Record it signed: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const res = await asApi(userOf(tenant, 'zero')).post(AG_STATUS(p.id), { status: 'signed', signedOn: '2026-10-05' });
  const landed = expectRoleAnswer(res, 200);
  const row = await agreementRow(tenant, p.id);
  annotateRole(landed);
  if (landed) {
    expect(row?.['status']).toBe('signed');
    expect(row?.['signed_on']).toBe('2026-10-05');
  } else {
    expect(row?.['status']).toBe('draft');
  }
});

test('T-DB-162 · E6 Record it signed from a stale tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const a = await as('admin');
  const b = await as('admin');
  await open(a, p.id);
  await open(b, p.id);
  const bForm = await hydrated(statusForm(b), RECORD);
  await input(bForm, 'status').selectOption('signed');
  await input(bForm, 'signedOn').fill('2026-10-06');
  const aForm = await hydrated(statusForm(a), RECORD);
  await input(aForm, 'status').selectOption('signed');
  await input(aForm, 'signedOn').fill('2026-10-05');
  await press(a, aForm, RECORD);
  await expect(a.getByText('Signed, so the schedule is fixed.', { exact: false })).toBeVisible();
  await press(b, bForm, RECORD);
  await expectNotThrottled(b);
  await expectStateRefusal(bForm, 'That agreement is already signed.');
  expect((await agreementRow(tenant, p.id))?.['signed_on']).toBe('2026-10-05');
  await b.reload();
  await expect(sectionOf(b, /^Agreement$/).getByText('Signed 2026-10-05')).toHaveCount(1);
  await expect(statusForm(b)).toHaveCount(0);
});

test('T-DB-163 · E7 Record it signed: a double click signs once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, FOUR_STAGES);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(statusForm(page), RECORD);
  await input(form, 'status').selectOption('signed');
  await input(form, 'signedOn').fill('2026-10-05');
  const { sent, bodies } = await doubleClick(page, form, RECORD);
  const signed = async (): Promise<void> => {
    await expect(page.getByText('Signed, so the schedule is fixed.', { exact: false })).toBeVisible();
    await expect(statusForm(page)).toHaveCount(0);
  };
  await signed();
  // the first POST signs it; a second one finds it signed and is refused on the form that has gone
  expect(bodies[0]).toContain('Recorded as signed. The schedule is fixed now.');
  if (sent === 2) expect(bodies[1]).toContain('That agreement is already signed.');
  const row = await agreementRow(tenant, p.id);
  expect(row?.['signed_on'], `${String(sent)} POSTs`).toBe('2026-10-05');
  expect(row?.['status']).toBe('signed');
  await expectMessage(page, 'Recorded as signed. The schedule is fixed now.');
  await page.reload();
  await signed();
});

test('T-DB-164 · E8 Record it: a refusal clears the date', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId, [{ name: 'Advance', trigger: '', shareBp: 3000 }, { name: 'Final', trigger: '', shareBp: 3000 }]);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(statusForm(page), RECORD);
  await input(form, 'status').selectOption('signed');
  await input(form, 'signedOn').fill('2026-10-05');
  await press(page, form, RECORD);
  await expectApiRefusal(
    form,
    'The payment stages come to 60% of the contract. They have to come to 100% before it is signed, or the rest is never billed.',
    // what the agreement holds refuses it, not the request: a refusal of the record's state is 409 (CF-RG-85)
    'CONFLICT',
  );
  await expect(form.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'signedOn')).toHaveValue('');
      await expect(input(form, 'status')).toHaveValue('issued');
    },
    fixed: async () => {
      await expect(input(form, 'signedOn')).toHaveValue('2026-10-05');
      await expect(input(form, 'status')).toHaveValue('signed');
    },
  });
  expect((await agreementRow(tenant, p.id))?.['status']).toBe('draft');
});

test('T-DB-165 · Saving the agreement on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  // Plan deviation: the agreement exists before the project is handed over. With none, the first save swaps the form
  // that carries "Saved." out of the page (CF-RG-23); with one, "Saved." is drawn and the row's change is the symptom.
  const live = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeAgreement(admin, live.id);
  const ph = await handOverProject(tenant, live);
  const page = await as('admin');
  await open(page, ph.id);
  await expect(page.locator('main .notice.info[role="note"] strong.t')).toHaveText(`Read-only · handed over${ph.handedOverOn === null ? '' : ` on ${ph.handedOverOn}`}`);
  await expectNotThrottled(page);
  await bug('CF-PRJ-09', {
    symptom: async () => {
      const form = await hydrated(agreementForm(page), SAVE);
      await input(form, 'contractValue').fill('10,00,000');
      await press(page, form, SAVE);
      await expect(form.getByRole('button', { name: SAVE, exact: true })).toBeEnabled();
      await expect(successOf(form)).toHaveText('Saved.');
      expect((await agreementRow(tenant, ph.id))?.['contract_value_paise']).toBe('100000000');
    },
    fixed: async () => {
      // CF-PRJ-09 (T8): the banner, and neither the agreement form nor the stages form is drawn; the server still holds the rule
      // for both, in the banner's words, and nothing is stored
      await expect(agreementForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: SAVE, exact: true })).toHaveCount(0);
      await expect(stagesForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: REPLACE, exact: true })).toHaveCount(0);
      // the unsigned agreement says it never took effect, and the schedule that it stays as it is
      const main = page.locator('main');
      await expect(main.getByText('It was never signed, so it never became the project’s contract value.', { exact: true })).toHaveCount(1);
      // words true of a project handed over, closed or lost alike: a handed-over project still works snags, final bills and
      // retention, so it is not "closed", and it does take changes, only none to this
      await expect(main.getByText('It was never signed, and it can no longer be changed, so the schedule stays as it is.', { exact: true })).toHaveCount(1);
      await expect(main.getByText('No payment stage was set, and none can be set now.', { exact: true })).toHaveCount(1);
      const said = `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`;
      const saved = await admin.put<{ message: string }>(AG(ph.id), { engagementType: '', contractValuePaise: '100000000', notes: '' });
      expect(saved.status).toBe(409);
      expect(saved.body.message).toBe(said);
      const staged = await admin.put<{ message: string }>(AG_STAGES(ph.id), { expectedStagesVersion: await stagesVersion(ph.id), stages: FOUR_STAGES });
      expect(staged.status).toBe(409);
      expect(staged.body.message).toBe(said);
      expect((await agreementRow(tenant, ph.id))?.['contract_value_paise']).toBe(CONTRACT);
      expect((await readAgreement(admin, ph.id)).agreement?.stages).toEqual([]);
    },
  });
});

test('T-DB-166 · L1 Payment stages: empty', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const stages = sectionOf(page, 'Payment stages');
  await expect(stages.locator('.empty .es-h')).toHaveText('No stages yet');
  await expect(stages.locator('table')).toHaveCount(0);
  await expect(stagesForm(page)).toHaveCount(1);
  await expect(kv(page, 'Stages account for')).toHaveText('0% 100% of the contract is not in any stage');
});

test('T-DB-167 · L6 Payment stages: a replaced schedule shows in position order', async ({ tenant, as, testId }) => {
  const { p } = await setup(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  await replace(page, ['Handover | 10', 'Advance | 90'].join('\n'));
  const stages = sectionOf(page, 'Payment stages');
  await expect(stages.locator('table.tbl tbody tr')).toHaveCount(2);
  await expect.poll(async () => (await stageCells(page)).map((r) => [r[0], r[1]])).toEqual([['1', 'Handover'], ['2', 'Advance']]);
  // the plan reads "1–2 of 2 stages"; the screen passes no page count, so it prints the whole list (header deviation)
  await expect(stages.locator('.pager .count')).toHaveText('All 2 stages');
  await page.reload();
  // `stageCells` reads once and does not wait: after a reload the table may not be drawn yet (T-DB-167, 2026-11-04)
  await expect.poll(async () => (await stageCells(page)).map((r) => [r[0], r[1]])).toEqual([['1', 'Handover'], ['2', 'Advance']]);
});

test('T-DB-168 · L7 Commercials: an unreachable API is not "No agreement yet"', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  const dead = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await dead.goto(tabPath(p.id, 'commercials'));
  await expectUnreachable(dead);
  await expect(dead.getByText('Nothing agreed')).toHaveCount(0);
  await expect(dead.getByText('No agreement yet')).toHaveCount(0);
  await expect(dead.locator('main form')).toHaveCount(0);
  await expect(dead.getByRole('button', { name: SAVE })).toHaveCount(0);
});
