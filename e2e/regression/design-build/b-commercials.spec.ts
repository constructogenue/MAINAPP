import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { blockedBehind, stagesVersion, whileHolding } from '../support/db';
import type { ApiResponse } from '../support/api';
import { freshTenant } from '../support/tenants';
import { principalId } from '../orders/_helpers';
import { cellOf, card as overviewCard, listedCodes, open as openProjects } from '../projects/_helpers';
import {
  AG,
  AG_STAGES,
  AG_STATUS,
  CONTRACT,
  FOUR_STAGES,
  agreementCount,
  agreementRow,
  asApi,
  crumbLabels,
  doubleClick,
  expectApiRefusal,
  expectCrash,
  expectNoCrash,
  expectOwn,
  expectOwnBucket,
  annotateRole,
  expectOutOfReach,
  expectRoleAnswer,
  expectStateRefusal,
  expectStateRefusalApi,
  expectRoleRead,
  formWith,
  h1,
  hydrated,
  input,
  makeAgreement,
  makeProject,
  openTab,
  padTo,
  press,
  refusalOf,
  sectionOf,
  signAgreement,
  stageRows,
  successOf,
  tabPath,
  userOf,
} from './_helpers-b';

/** T-DB-131 to T-DB-143: Commercials, the agreement (`commercials/forms.tsx` AgreementForm, `actions.ts` saveAgreement). */

const SAVE = 'Save the agreement';

/** The value beside a label in the Agreement card. */
function kv(page: Page, label: string): Locator {
  return page
    .locator('main dl.kv dt')
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]');
}

/** The agreement form on the page: the one with "Save the agreement" (the empty state's, or "Change it"). */
const agreementForm = (page: Page): Locator => formWith(page.locator('main'), SAVE);

/**
 * CF-RG-23's mechanism on this tab: the first save swaps "No agreement yet" for the Agreement, so the form that holds
 * "Saved." unmounts and the message is never drawn. Asserted after the agreement is on screen.
 */
async function expectSaved(page: Page, text: string): Promise<void> {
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

test('T-DB-131 · Commercials with no agreement', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  expect(await crumbLabels(page)).toEqual([p.code, 'Commercial']);
  await expect(sectionOf(page, 'No agreement yet')).toHaveCount(1);
  await expect(page.locator('main .empty .es-h')).toHaveText('Nothing agreed');
  await expect(agreementForm(page).getByRole('button', { name: SAVE, exact: true })).toHaveCount(1);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText('Each stage amount is worked out, not typed');
  await expect(sectionOf(page, 'Agreement')).toHaveCount(0);
  const res = await admin.get(AG(p.id));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ agreement: null });
  expect(await agreementCount(tenant, p.id)).toBe(0);
});

test('T-DB-132 · Commercials for roles holding `client_billing`, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeAgreement(asApi(userOf(tenant, 'admin')), p.id, { stages: FOUR_STAGES });
  // the roles with the module see the tab and its content
  // roles holding `client_billing`; sales no longer does (N-06, migration 0124)
  for (const role of ['finance', 'site'] as const) {
    const page = await as(role);
    await openTab(page, p.id, 'commercials', 'Commercials');
    await expect(sectionOf(page, 'Agreement')).toHaveCount(1);
    await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
    await expect(sectionOf(page, 'Payment stages')).toHaveCount(1);
  }
  // zero-role: N-01 — the page renders today; a fix refuses it
  const read = await asApi(userOf(tenant, 'zero')).get(AG(p.id));
  const open = expectRoleRead(read);
  const page = await as('zero');
  await page.setViewportSize({ width: 1700, height: 1000 });
  await page.goto(tabPath(p.id, 'commercials'));
  await expectNotThrottled(page);
  if (open) {
    await expect(h1(page)).toHaveText('Commercials');
    await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
    await expect(agreementForm(page).getByRole('button', { name: SAVE, exact: true })).toHaveCount(1);
  } else {
    await expectOutOfReach(page);
    await expect(sectionOf(page, 'Agreement')).toHaveCount(0);
    await expect(agreementForm(page)).toHaveCount(0);
  }
});

test('T-DB-133 · Save the agreement', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  const form = await hydrated(agreementForm(page), SAVE);
  await input(form, 'engagementType').fill('Design and build, lump sum');
  await input(form, 'contractValue').fill('29,60,000');
  await input(form, 'notes').fill('10% retention per clause 12');
  await press(page, form, SAVE);

  const agreed = sectionOf(page, /^Agreement$/);
  const check = async (): Promise<void> => {
    await expect(agreed).toHaveCount(1);
    await expect(agreed.locator('.pill').first()).toHaveText('draft');
    await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
    await expect(kv(page, 'Engagement')).toHaveText('Design and build, lump sum');
    await expect(kv(page, 'Stages account for')).toHaveText('0% 100% of the contract is not in any stage');
    await expect(agreed.getByText('10% retention per clause 12', { exact: true })).toHaveCount(1);
    await expect(sectionOf(page, 'Payment stages').locator('.empty .es-h')).toHaveText('No stages yet');
    const change = formWith(sectionOf(page, 'Change it'), SAVE);
    await expect(input(change, 'contractValue')).toHaveValue('29,60,000.00');
    await expect(input(change, 'engagementType')).toHaveValue('Design and build, lump sum');
  };
  await check();
  await expectSaved(page, 'Saved.');
  const row = await agreementRow(tenant, p.id);
  expect(row?.['contract_value_paise']).toBe('296000000');
  expect(row?.['status']).toBe('draft');
  expect(row?.['engagement_type']).toBe('Design and build, lump sum');
  expect(row?.['notes']).toBe('10% retention per clause 12');
  expect(row?.['updated_by']).toBe(await principalId(tenant, userOf(tenant, 'admin')));
  await page.reload();
  await check();
});

test('T-DB-134 · Saving the agreement with an empty value stays unknown', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeAgreement(asApi(userOf(tenant, 'admin')), p.id);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
  const form = await hydrated(agreementForm(page), SAVE);
  await input(form, 'contractValue').fill('');
  await press(page, form, SAVE);
  await expect(successOf(form)).toHaveText('Saved.');
  await expect(kv(page, 'Contract value')).toHaveText('—');
  expect((await agreementRow(tenant, p.id))?.['contract_value_paise']).toBeNull();
  await page.reload();
  await expect(kv(page, 'Contract value')).toHaveText('—');
});

test('T-DB-135 · The agreement\'s value never reaches the project\'s contract value', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeAgreement(admin, p.id, { stages: FOUR_STAGES });
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
  const sub = page.locator('main header.pgh p.ps');
  // the plan's PN: a project created without a value, whose agreement is signed
  const pn = await makeProject(tenant, testId, { suffix: 'N', original: null });
  await makeAgreement(admin, pn.id, { stages: FOUR_STAGES });
  await signAgreement(admin, p.id);
  await signAgreement(admin, pn.id);
  await page.reload();
  await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
  await expect(page.getByText('Signed 2026-10-05')).toHaveCount(1);
  const original = async (id: string): Promise<unknown> => (await admin.get<{ originalValue: string | null }>(`/api/v1/projects/${id}`)).body;
  await expectNotThrottled(page);
  // CF-PRJ-07 (the header, tile, list and health band) and RPT-F-9 (every reader of the contract) each fix part of this.
  // The header reads project.originalValue (header.tsx:79), as the Projects list does (projects/page.tsx:184-189); only the
  // Overview tile reads the rollup. Which surface each fix moves is that fix's own, so (rule 24) the exact figures on all
  // three are asserted only while both IDs are open (today) or both are closed (the agreed value), and only shown otherwise
  const prj07 = isOpen('CF-PRJ-07');
  const f9 = isOpen('RPT-F-9');
  test.info().annotations.push({ type: 'bug', description: `CF-PRJ-07 (${prj07 ? 'open' : 'closed'}),RPT-F-9 (${f9 ? 'open' : 'closed'})` });
  const headerRe = (value: string): RegExp => new RegExp(`^${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · .+ · contract ${value}$`);
  const money = '₹[\\d,]+\\.\\d{2}';
  if (prj07 && f9) await expect(sub).toHaveText(headerRe('₹1,20,00,000\\.00'));
  else if (!prj07 && !f9) await expect(sub).toHaveText(headerRe('₹29,60,000\\.00'));
  else await expect(sub).toHaveText(headerRe(money));
  const tileContract = (): Locator => overviewCard(page, 'Ordered and billed').locator('.owe-split div').filter({ has: page.locator('dt', { hasText: /^Contract$/ }) }).locator('dd');
  await openProjects(page, `/projects/${p.id}`);
  if (prj07 && f9) {
    // the header and the agreement disagree on the same page, and signing changed nothing
    expect(await original(p.id)).toMatchObject({ originalValue: '1200000000' });
    await expect(tileContract()).toHaveText('₹1,20,00,000.00');
    await openProjects(page, `/projects?q=${encodeURIComponent(p.code)}`);
    expect(await listedCodes(page)).toEqual([p.code]);
    await expect(await cellOf(page, p.code, 'Contract')).toHaveText('₹1,20,00,000.00');
    // and no screen can give a project created without a value one
    expect(await original(pn.id)).toMatchObject({ originalValue: null });
    await openProjects(page, `/projects?q=${encodeURIComponent(pn.code)}`);
    expect(await listedCodes(page)).toEqual([pn.code]);
    await expect(await cellOf(page, pn.code, 'Health')).toHaveText('Add contract value');
    await expect(await cellOf(page, pn.code, 'Contract')).toHaveText('—');
  } else if (!prj07 && !f9) {
    // one agreed value everywhere: the signed ₹29,60,000 (no variation is approved on either project)
    await expect(tileContract()).toHaveText('₹29,60,000.00');
    await openProjects(page, `/projects?q=${encodeURIComponent(p.code)}`);
    await expect(await cellOf(page, p.code, 'Contract')).toHaveText('₹29,60,000.00');
    await openProjects(page, `/projects?q=${encodeURIComponent(pn.code)}`);
    await expect(await cellOf(page, pn.code, 'Contract')).toHaveText('₹29,60,000.00');
    await expect(await cellOf(page, pn.code, 'Health')).toHaveText('On track');
  } else {
    // one of the two is fixed: which surfaces moved is that fix's own; the figures are still drawn
    await expect(tileContract()).toHaveText(/^₹[\d,]+\.\d{2}$/);
  }
});

test('T-DB-136 · E2 Save the agreement: a value that is not money', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  const form = await hydrated(agreementForm(page), SAVE);
  await input(form, 'contractValue').fill('29.6 L');
  await press(page, form, SAVE);
  // the parser's own sentence, naming the field as the screen labels it (CF-RG-102)
  await expectOwn(form, 'Contract value: "29.6 L" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expect(form.getByText('Nothing was saved.')).toHaveCount(1);
  expect(await agreementCount(tenant, p.id)).toBe(0);
  await page.reload();
  await expect(sectionOf(page, 'No agreement yet')).toHaveCount(1);
});

test('T-DB-137 · E3 Save the agreement: a negative value', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const refused = await admin.put<{ code?: string; message?: string }>(AG(p.id), { engagementType: '', contractValuePaise: '-10000', notes: '' });
  expect(refused.status).toBe(400);
  expect(refused.body.code).toBe('VALIDATION_FAILED');
  expect(await agreementCount(tenant, p.id)).toBe(0);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  const form = await hydrated(agreementForm(page), SAVE);
  await input(form, 'contractValue').fill('-100');
  await press(page, form, SAVE);
  await expectNotThrottled(page);
  // Only a CHECK refuses a negative value (`commercial_agreements_value_check`), so today's answer is CF-RG-56's generic
  // message with no field named, which is also what CF-PRJ-18 logs. Rule 24 over the three IDs this answer rests on:
  // today's exact answer only while all three are open; once any closes, no crash, a visible refusal and no agreement
  // row, except that with CF-RG-56 closed and CF-PRJ-12 open the contract's own check refuses the value in the browser
  // first and the page crashes; the plan's sentence only when all three are closed.
  const open = [isOpen('CF-PRJ-18'), isOpen('CF-RG-56'), isOpen('CF-PRJ-12')];
  test.info().annotations.push({ type: 'bug', description: `CF-PRJ-18,CF-RG-56,CF-PRJ-12 (${open.map((o) => (o ? 'open' : 'closed')).join(',')})` });
  if (open.every(Boolean)) {
    expect(refused.body.message).toBe('Some of the submitted values are not valid.');
    await expectNoCrash(page);
    await expectApiRefusal(form, 'Some of the submitted values are not valid.', 'VALIDATION_FAILED');
  } else if (!isOpen('CF-RG-56') && isOpen('CF-PRJ-12')) {
    await expectCrash(page);
  } else {
    await expectNoCrash(page);
    await expect(refusalOf(form)).toBeVisible();
    if (open.every((o) => !o)) await expect(refusalOf(form)).toContainText('Contract value cannot be negative');
  }
  expect(await agreementCount(tenant, p.id)).toBe(0);
});

test('T-DB-138 · E3 Save the agreement: engagement over 60 characters or notes over 8,000 crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const attempt = async (name: 'engagementType' | 'notes', value: string): Promise<Locator> => {
    await openTab(page, p.id, 'commercials', 'Commercials');
    const form = await hydrated(agreementForm(page), SAVE);
    await input(form, name).fill(value);
    await press(page, form, SAVE);
    return form;
  };
  const long = padTo('Design and build, lump sum, ', 61);
  const huge = padTo('Retention per clause 12. ', 8001);
  expect(long).toHaveLength(61);
  expect(huge).toHaveLength(8001);
  await expectNotThrottled(page);
  for (const [name, value] of [['engagementType', long], ['notes', huge]] as const) {
    const form = await attempt(name, value);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        await expectNoCrash(page);
        await expect(refusalOf(form)).toBeVisible();
      },
    });
    expect(await agreementCount(tenant, p.id)).toBe(0);
  }
});

test('T-DB-139 · E4 Save the agreement: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  await expectOwnBucket();
  const res = await asApi(userOf(tenant, 'zero')).put(AG(p.id), { engagementType: 'Zero-role write', contractValuePaise: '100', notes: '' });
  const landed = expectRoleAnswer(res, 200);
  const row = await agreementRow(tenant, p.id);
  annotateRole(landed);
  if (landed) {
    expect(row?.['contract_value_paise']).toBe('100');
    expect(row?.['engagement_type']).toBe('Zero-role write');
    expect(row?.['updated_by']).toBe(await principalId(tenant, userOf(tenant, 'zero')));
  } else {
    expect(row).toBeUndefined();
  }
});

test('T-DB-140 · E6 Save the agreement after it was signed in another tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeAgreement(admin, p.id, { stages: FOUR_STAGES });
  const a = await as('admin');
  const b = await as('admin');
  await openTab(a, p.id, 'commercials', 'Commercials');
  await openTab(b, p.id, 'commercials', 'Commercials');
  const bForm = await hydrated(agreementForm(b), SAVE);
  await input(bForm, 'contractValue').fill('35,00,000');

  const aStatus = await hydrated(formWith(a.locator('main'), 'Record it'), 'Record it');
  await input(aStatus, 'status').selectOption('signed');
  await input(aStatus, 'signedOn').fill('2026-10-05');
  await press(a, aStatus, 'Record it');
  await expect(a.getByText('Signed, so the schedule is fixed.', { exact: false })).toBeVisible();

  await press(b, bForm, SAVE);
  await expectNotThrottled(b);
  await expectStateRefusal(bForm, 'That agreement is signed. Change it with a change order, which goes through approval.');
  const row = await agreementRow(tenant, p.id);
  expect(row?.['contract_value_paise']).toBe(CONTRACT);
  expect(row?.['status']).toBe('signed');
  expect(row?.['signed_on']).toBe('2026-10-05');
  await b.reload();
  await expect(kv(b, 'Contract value')).toHaveText('₹29,60,000.00');
});

test('T-DB-141 · A schedule change racing the signing can land on a signed agreement', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  // Plan deviation: the plan fires both requests in up to 20 rounds on fresh projects and hopes one overlaps. Never
  // rely on an overlap (brief rule 14): one deterministic round. The stage rows are locked, so the schedule PUT (which
  // has already read the agreement as unsigned) waits at its DELETE; the signing then reads the OLD 100% schedule and
  // commits; releasing the lock lets the PUT replace the stages on the now-signed agreement.
  const t = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(t, 'admin'));
  const p = await makeProject(t, testId);
  await makeAgreement(admin, p.id, { stages: FOUR_STAGES });
  const agreement = await agreementRow(t, p.id);
  const agreementId = String(agreement?.['id']);
  expect(agreementId).not.toBe('undefined');

  const schedule = { expectedStagesVersion: await stagesVersion(p.id), stages: [{ name: 'Advance', trigger: '', shareBp: 3000 }, { name: 'Final', trigger: '', shareBp: 3000 }] };
  const waitFor = async (what: string, done: () => Promise<boolean>): Promise<void> => {
    const started = Date.now();
    while (!(await done())) {
      if (Date.now() - started > 20_000) throw new Error(`${what} never happened`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const outcome = await whileHolding(
    'hold the stage rows so the schedule PUT waits at its DELETE while the signing reads the old schedule',
    t.id,
    `SELECT id FROM projects.agreement_stages WHERE tenant_id = $1 AND agreement_id = $2 FOR UPDATE`,
    [agreementId],
    async (holder) => {
      const put = admin.put(AG_STAGES(p.id), schedule);
      await waitFor('the schedule PUT queueing behind the held stage rows', async () => (await blockedBehind(holder)) >= 1);
      // the signing is NOT awaited here: under a fix that locks the agreement row it queues behind the PUT, and awaiting it
      // would wait for a lock this function releases. It has either answered (no lock: today) or both are queued.
      let signRes: ApiResponse | null = null;
      const sign = admin.post(AG_STATUS(p.id), { status: 'signed', signedOn: '2026-10-05' }).then((r) => (signRes = r));
      await waitFor('the signing answering or queueing behind the PUT', async () => signRes !== null || (await blockedBehind(holder)) >= 2);
      return { put, sign };
    },
  );
  const putRes = await outcome.put;
  const signRes = await outcome.sign;
  const row = await agreementRow(t, p.id);
  const bp = (await stageRows(t, p.id)).reduce((sum, r) => sum + Number(r['share_bp']), 0);
  await bug('RPT-D-21', {
    symptom: async () => {
      // impossible in either serial order: signing first refuses the stages, stages first refuses the signing
      expect(signRes.status).toBe(200);
      expect(putRes.status).toBe(200);
      expect(row?.['status']).toBe('signed');
      expect(bp).toBe(6000);
    },
    fixed: async () => {
      // exactly one of the two serial outcomes
      if (signRes.status === 200) {
        // signed first: the schedule is refused and the four stages stand
        expect(row?.['status']).toBe('signed');
        expect(bp).toBe(10000);
        await expectStateRefusalApi(putRes, 'That agreement is signed. Its stages cannot be rewritten.');
      } else {
        // the stages first: the signing finds 60% and is refused, and the agreement stays a draft
        expect(row?.['status']).toBe('draft');
        expect(bp).toBe(6000);
        expect(putRes.status).toBe(200);
        await expectStateRefusalApi(
          signRes,
          'The payment stages come to 60% of the contract. They have to come to 100% before it is signed, or the rest is never billed.',
        );
      }
    },
  });
});

test('T-DB-142 · E7 Save the agreement: a double click saves once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  const form = await hydrated(agreementForm(page), SAVE);
  await input(form, 'engagementType').fill('Design and build, lump sum');
  await input(form, 'contractValue').fill('29,60,000');
  const { sent } = await doubleClick(page, form, SAVE);
  await expect(sectionOf(page, /^Agreement$/)).toHaveCount(1);
  // either count ends the same: the second save is the same upsert on the project's one agreement
  expect(await agreementCount(tenant, p.id), `${String(sent)} POSTs`).toBe(1);
  expect((await agreementRow(tenant, p.id))?.['contract_value_paise']).toBe(CONTRACT);
  await expectSaved(page, 'Saved.');
  await page.reload();
  await expect(kv(page, 'Contract value')).toHaveText('₹29,60,000.00');
  await expect(kv(page, 'Engagement')).toHaveText('Design and build, lump sum');
});

test('T-DB-143 · E8 Save the agreement: a refusal wipes the notes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTab(page, p.id, 'commercials', 'Commercials');
  const form = await hydrated(agreementForm(page), SAVE);
  const notes = padTo('Retention 10% per clause 12; ', 400);
  await input(form, 'notes').fill(notes);
  await input(form, 'contractValue').fill('abc');
  await press(page, form, SAVE);
  await expectOwn(form, 'Contract value: "abc" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expect(form.getByRole('button', { name: SAVE, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'notes')).toHaveValue(notes);
      await expect(input(form, 'contractValue')).toHaveValue('abc');
    },
  });
  expect(await agreementCount(tenant, p.id)).toBe(0);
});
