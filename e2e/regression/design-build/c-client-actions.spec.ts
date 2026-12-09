import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import { PROJECTS } from '../variations/_helpers';
import { uniqueCode } from '../support/ids';
import { elementHydrated } from '../support/hydration';
import { freshTenant, portalLogin } from '../support/tenants';
import {
  CLIENT_ACTIONS,
  actionPosts,
  addDeliverable,
  addSelection,
  asApi,
  bugOnPage,
  cell,
  crumbLabels,
  decisionRows,
  deliverableRow,
  doubleClick,
  expectApiNotThrottled,
  expectCrash,
  expectNoCrash,
  expectNotThrottled,
  expectReadOnlyFix,
  readOnlyMessage,
  expectServerRefusal,
  expectUnreachable,
  formOf,
  h1,
  hydrated,
  input,
  issueBrief,
  makeProject,
  open,
  openTab,
  padTo,
  press,
  principalId,
  readClientActions,
  refusalOf,
  reviewRows,
  roleBug,
  roleRead,
  decisionsAbout,
  handOver,
  type WaitingWire,
  rowsOf,
  sectionOf,
  selectionRow,
  submitDeliverable,
  successOf,
  userOf,
  waitingVariation,
  wide,
} from './_helpers-c';

/**
 * T-DB-300…321: Client actions, `/projects/{id}/client-actions`. Plan deviations are written once in `_helpers-c.ts`.
 *
 * - **Success messages that unmount.** `ExternalDecisionForm` draws a plain "nothing is waiting" sentence instead of the
 *   form once the list is empty (`client-actions/forms.tsx:25-31`). With one item waiting, its "Recorded, and applied…"
 *   goes with the form: CF-RG-23's mechanism (T-DB-303, T-DB-304). A row whose fixture has a second item waiting keeps the
 *   form and the message (T-DB-305, and T-DB-316, whose plan fixture is widened by one selection for that reason).
 * - **T-DB-306 / T-DB-307** hold two ids (CF-PRJ-02 and RPT-D-2) that each describe this flow: the symptom is today's
 *   answer while both are open, and what both fixes share (nothing recorded) as soon as either is closed.
 * - **T-DB-306 / T-DB-315** choose "Wants a revision (design)" for a selection, which the form offers for every kind
 *   (CF-PRJ-02). T-DB-306 looks at what the form offers once the selection is chosen: if it still offers that decision the
 *   step is the UI; if not, the refusal is provoked through the API. T-DB-315 cannot know that before its page has loaded, so
 *   it branches on CF-PRJ-02 being open and otherwise provokes the refusal with a module switched off after the page
 *   loaded (as T-DB-238).
 * - **T-DB-308 / T-DB-313** settle the plan's suspects S-13 and S-12: both confirmed and logged (CF-RG-89 and CF-RG-87).
 */

test.describe.configure({ mode: 'default' });

const D1 = { name: 'Ground floor layout – GFC', stage: 'GFC' } as const;
const S1_NAME = 'Task chair, mesh back';
const S1_TITLE = 'Open office — Task chair, mesh back';
const VO1 = { number: 'VO-01', title: 'Additional glass partition – MD cabin', costImpact: '47200000' } as const;
const VO1_TITLE = 'VO-01 — Additional glass partition – MD cabin';
const RECORDED_APPLIED = 'Recorded, and applied. The item is no longer waiting on them.';
const RECORDED_VARIATION =
  'Recorded. A variation still has to be authorised on its own screen — this is the note of what they said, not the authorisation.';
const SELECTION_REFUSAL = 'A selection decision is approved, rejected or alternative_requested.';

const recordForm = (page: Page): Locator => formOf(page, 'Record a decision that came in another way');
const waitingRows = (page: Page): Locator => rowsOf(page, 'Waiting on the client');
const recordedRows = (page: Page): Locator => rowsOf(page, 'Recorded from elsewhere');
const overdueNotice = (page: Page): Locator => page.locator('main .notice.refused');

async function selection(tenant: Parameters<typeof makeProject>[0], projectId: string, extra: Partial<Parameters<typeof addSelection>[2]> = {}): Promise<string> {
  return addSelection(asApi(userOf(tenant, 'admin')), projectId, { itemName: S1_NAME, roomLabel: 'Open office', ...extra });
}

async function outForReview(tenant: Parameters<typeof makeProject>[0], projectId: string): Promise<string> {
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await addDeliverable(admin, projectId, D1);
  await submitDeliverable(admin, id);
  return id;
}

async function fillDecision(
  form: Locator,
  v: { subject: string; channel?: string; decision?: string; saidBy?: string; decidedOn: string; note?: string },
): Promise<void> {
  await input(form, 'subject').selectOption({ label: v.subject });
  if (v.channel !== undefined) await input(form, 'channel').selectOption(v.channel);
  if (v.decision !== undefined) await input(form, 'decision').selectOption(v.decision);
  await input(form, 'saidBy').fill(v.saidBy ?? '');
  await input(form, 'decidedOn').fill(v.decidedOn);
  await input(form, 'note').fill(v.note ?? '');
}

test('T-DB-300 · Client actions with nothing waiting', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  expect(await crumbLabels(page)).toEqual([p1.code, 'Commercial']);
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 0');
  await expect(sectionOf(page, 'Waiting on the client').locator('.empty .es-h')).toHaveText('Nothing is waiting on them');
  await expect(sectionOf(page, 'Record a decision').locator('p.muted')).toHaveText('Nothing is waiting on the client, so there is nothing to record a decision about.');
  await expect(sectionOf(page, 'Record a decision').locator('form')).toHaveCount(0);
  await expect(page.locator('main .notice.warn .t')).toHaveText('A variation is recorded here and authorised on its own screen');
  await expect(sectionOf(page, 'Recorded from elsewhere')).toHaveCount(0);
  expect(await readClientActions(asApi(userOf(tenant, 'admin')), p1.id)).toEqual({ items: [], recorded: [] });
  await expectNotThrottled(page);
});

test('T-DB-301 · Client actions lists all three kinds, and flags a past-due choice', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const d1 = await outForReview(tenant, p1.id);
  const s1 = await selection(tenant, p1.id, { decisionDeadline: '2025-01-15' });
  const vo1 = await waitingVariation(asApi(userOf(tenant, 'admin')), p1.id, VO1);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 3');
  const rows = waitingRows(page);
  await expect(rows).toHaveCount(3);
  await expect(cell(rows.nth(0), 0)).toHaveText('Design');
  await expect(cell(rows.nth(0), 1)).toHaveText(D1.name);
  await expect(cell(rows.nth(0), 2)).toHaveText('Review v1.0 and approve it or ask for a revision');
  await expect(cell(rows.nth(0), 3)).toHaveText('No date');
  await expect(cell(rows.nth(1), 0)).toHaveText('Selection');
  await expect(cell(rows.nth(1), 1)).toHaveText(S1_TITLE);
  await expect(cell(rows.nth(1), 2)).toHaveText('Confirm the specification, or ask for an alternative');
  await expect(cell(rows.nth(1), 3).locator('.pill.bad')).toHaveText('2025-01-15');
  await expect(cell(rows.nth(2), 0)).toHaveText('Variation');
  await expect(cell(rows.nth(2), 1)).toHaveText(VO1_TITLE);
  await expect(cell(rows.nth(2), 2)).toHaveText('A variation is waiting for the client to authorise it');
  await expect(cell(rows.nth(2), 3)).toHaveText('No date');
  await expect(overdueNotice(page).locator('p')).toHaveText('1 decision past the date they were needed by. Every day one of these waits is a day the item behind it cannot be ordered.');
  const wire = await readClientActions(asApi(userOf(tenant, 'admin')), p1.id);
  expect(wire.items.map((i) => [i.kind, i.id, i.dueOn])).toEqual([
    ['deliverable', d1, null],
    ['selection', s1, '2025-01-15'],
    ['change_order', vo1.id, null],
  ]);
  expect(wire.recorded).toEqual([]);
  await expectNotThrottled(page);
});

test('T-DB-302 · Client actions for roles holding `client_billing`, and for zero-role', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await outForReview(tenant, p1.id);
  await selection(tenant, p1.id);
  await waitingVariation(asApi(userOf(tenant, 'admin')), p1.id, VO1);
  // roles holding `client_billing`; sales no longer does (N-06, migration 0124)
  for (const role of ['site', 'finance'] as const) {
    const page = await asUser(userOf(tenant, role));
    await openTab(page, p1.id, 'client-actions', 'Client actions');
    await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 3');
    await expectNotThrottled(page);
  }
  const zero = userOf(tenant, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await page.goto(`/projects/${p1.id}/client-actions`);
  const res = await asApi(zero).get<WaitingWire>(CLIENT_ACTIONS(p1.id));
  await roleRead(
    page,
    res,
    {
      body: (body) => {
        const wire = body as WaitingWire;
        expect(wire.items.map((i) => i.kind)).toEqual(['deliverable', 'selection', 'change_order']);
        expect(wire.recorded).toEqual([]);
      },
      drawn: async () => {
        await expect(h1(page)).toHaveText('Client actions');
        await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 3');
        await expect(recordForm(page).getByRole('button', { name: 'Record it', exact: true })).toBeVisible();
      },
    },
    [D1.name, S1_TITLE, VO1_TITLE],
  );
});

test('T-DB-303 · Record a selection decision that came by WhatsApp', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  await fillDecision(form, {
    subject: S1_TITLE,
    channel: 'whatsapp',
    decision: 'approved',
    saidBy: 'Anand Rao',
    decidedOn: '2026-09-25',
    note: 'OK on the mesh-back sample',
  });
  await press(page, form, 'Record it', { settles: false });
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 0');
  await expect(sectionOf(page, 'Recorded from elsewhere').locator('h2.ct')).toHaveText('Recorded from elsewhere — 1');
  await bugOnPage(page, 'CF-RG-23', {
    symptom: async () => {
      // the only item left the list, and the form that held the message went with it
      await expect(page.getByText(RECORDED_APPLIED, { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(RECORDED_APPLIED, { exact: true })).toHaveCount(1);
    },
  });
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const row = recordedRows(page).first();
    await expect(cell(row, 0)).toHaveText('2026-09-25');
    await expect(cell(row, 1).locator('.pill')).toHaveText('whatsapp');
    await expect(cell(row, 2)).toHaveText('Anand Rao');
    await expect(cell(row, 3)).toHaveText('Approved');
    await expect(cell(row, 4)).toHaveText('OK on the mesh-back sample');
    await expect(waitingRows(page)).toHaveCount(0);
  }
  const rows = await decisionRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    subject_kind: 'selection',
    subject_id: s1,
    decision: 'approved',
    channel: 'whatsapp',
    decided_on: '2026-09-25',
    said_by: 'Anand Rao',
    note: 'OK on the mesh-back sample',
    recorded_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  expect(await selectionRow(tenant, s1)).toMatchObject({
    status: 'approved',
    is_frozen: true,
    decision_note: 'Recorded from a whatsapp with Anand Rao on 2026-09-25. OK on the mesh-back sample',
  });
  await open(page, `/projects/${p1.id}/selections`);
  await expect(cell(rowsOf(page, 'Selections', S1_NAME), 4).locator('.pill')).toHaveText('Approved and frozen');
  await expectNotThrottled(page);
});

test('T-DB-304 · A deliverable decision recorded here is credited to the client reviewer', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const d1 = await outForReview(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  await fillDecision(form, { subject: D1.name, channel: 'meeting', decision: 'revision_requested', saidBy: 'Anand Rao', decidedOn: '2026-09-26' });
  await press(page, form, 'Record it', { settles: false });
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 0');
  await bugOnPage(page, 'CF-RG-23', {
    symptom: async () => {
      await expect(page.getByText(RECORDED_APPLIED, { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(RECORDED_APPLIED, { exact: true })).toHaveCount(1);
    },
  });
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'revision_requested', version_label: 'v2.0', revision_count: 2 });
  const reviews = await reviewRows(tenant, d1);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toMatchObject({ reviewer_kind: 'client', decision: 'revision_requested', version_label: 'v1.0' });
  await open(page, `/projects/${p1.id}/design`);
  const row = rowsOf(page, 'Deliverables', D1.name);
  await expect(cell(row, 3).locator('.pill')).toHaveText('Revision asked for');
  await expect(cell(row, 1)).toHaveText('v2.0 (2 issued)');
  await expect(cell(row, 0).locator('.muted').last()).toHaveText('Last: Revision asked for by the client reviewer');
  await expectNotThrottled(page);
});

test('T-DB-305 · A variation decision recorded here does not authorise it', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const vo1 = await waitingVariation(admin, p1.id, VO1);
  const before = await admin.get<{ contract: { original: string | null; current: string | null; approvedVariations: number; pendingVariations: number } }>(`${PROJECTS}/${p1.id}/change-orders`);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  await fillDecision(form, { subject: VO1_TITLE, channel: 'phone', decision: 'approved', decidedOn: '2026-09-26' });
  await press(page, form, 'Record it');
  await expect(successOf(form)).toHaveText(RECORDED_VARIATION);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    // still listed as waiting
    await expect(waitingRows(page)).toHaveCount(1);
    await expect(cell(waitingRows(page).first(), 1)).toHaveText(VO1_TITLE);
    await expect(recordedRows(page)).toHaveCount(1);
    await expect(cell(recordedRows(page).first(), 3)).toHaveText('Approved');
  }
  expect((await db.one(`SELECT state FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, vo1.id]))['state']).toBe('pending_client');
  const rows = await decisionRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ subject_kind: 'change_order', subject_id: vo1.id, decision: 'approved', channel: 'phone', decided_on: '2026-09-26' });
  const after = await admin.get<typeof before.body>(`${PROJECTS}/${p1.id}/change-orders`);
  expect(after.body.contract).toEqual(before.body.contract);
  expect(after.body.contract).toMatchObject({ approvedVariations: 0, pendingVariations: 1 });
  await open(page, `/projects/${p1.id}/change-orders`);
  await expect(page.locator('div.variation').filter({ hasText: 'VO-01' }).locator('.pill').first()).toHaveText('Waiting for client');
  await expectNotThrottled(page);
});

test('T-DB-306 · A client decision the server refuses is still saved', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  await input(form, 'subject').selectOption({ label: S1_TITLE });
  const offered = await input(form, 'decision').locator('option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
  if (offered.includes('revision_requested')) {
    await fillDecision(form, { subject: S1_TITLE, decision: 'revision_requested', saidBy: 'Anand Rao', decidedOn: '2026-09-25' });
    await press(page, form, 'Record it');
    await expectServerRefusal(form, SELECTION_REFUSAL, 'VALIDATION_FAILED');
    await expect(refusalOf(form).locator('xpath=following-sibling::p')).toHaveText('Nothing was saved.');
  } else {
    // the form offers a selection exactly what the server accepts of one, after the blank every required choice starts with
    expect(offered).toEqual(['', 'approved', 'alternative_requested', 'rejected']);
    // and the refusal is provoked through the API
    const refused = await asApi(userOf(tenant, 'admin')).post(CLIENT_ACTIONS(p1.id), {
      subjectKind: 'selection',
      subjectId: s1,
      decision: 'revision_requested',
      channel: 'whatsapp',
      saidBy: 'Anand Rao',
      decidedOn: '2026-09-25',
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', message: SELECTION_REFUSAL });
  }
  await page.reload();
  const both = isOpen('CF-PRJ-02') && isOpen('RPT-D-2');
  const nothing = async (): Promise<void> => {
    expect(await decisionRows(tenant, p1.id)).toEqual([]);
    await expect(sectionOf(page, 'Recorded from elsewhere')).toHaveCount(0);
  };
  await bugOnPage(page, ['CF-PRJ-02', 'RPT-D-2'], {
    symptom: async () => {
      if (!both) return nothing();
      await expect(sectionOf(page, 'Recorded from elsewhere').locator('h2.ct')).toHaveText('Recorded from elsewhere — 1');
      await expect(cell(recordedRows(page).first(), 3)).toHaveText('Revision requested');
      // the retry makes two
      const again = await hydrated(recordForm(page), 'Record it');
      await fillDecision(again, { subject: S1_TITLE, decision: 'revision_requested', saidBy: 'Anand Rao', decidedOn: '2026-09-25' });
      await press(page, again, 'Record it');
      await expectServerRefusal(again, SELECTION_REFUSAL, 'VALIDATION_FAILED');
      const rows = await decisionRows(tenant, p1.id);
      expect(rows.map((r) => [r['decision'], r['subject_kind'], r['subject_id']])).toEqual([
        ['revision_requested', 'selection', s1],
        ['revision_requested', 'selection', s1],
      ]);
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });
    },
    fixed: nothing,
  });
});

test('T-DB-307 · A refused deliverable decision is saved too', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await addDeliverable(admin, p1.id, D1);
  const res = await admin.post(CLIENT_ACTIONS(p1.id), { subjectKind: 'deliverable', subjectId: d1, decision: 'approved', channel: 'email', decidedOn: '2026-09-26' });
  await expectApiNotThrottled();
  // a refusal for the record's state: 400 today, 409 once CF-RG-85 is fixed; the sentence is the same
  await bug('CF-RG-85', {
    symptom: async () => {
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'VALIDATION_FAILED', message: 'That deliverable has not been issued for review yet.', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ code: 'CONFLICT', message: 'That deliverable has not been issued for review yet.', requestId: expect.any(String) });
    },
  });
  // J-13 (migration 0150): a draft has issued no revision, so its count is 0 (it was 1)
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'draft', version_label: 'v1.0', revision_count: 0 });
  expect(await reviewRows(tenant, d1)).toEqual([]);
  const both = isOpen('CF-PRJ-02') && isOpen('RPT-D-2');
  await bug(['CF-PRJ-02', 'RPT-D-2'], {
    symptom: async () => {
      if (both) {
        const rows = await decisionRows(tenant, p1.id);
        expect(rows.map((r) => [r['subject_kind'], r['subject_id'], r['decision'], r['channel']])).toEqual([['deliverable', d1, 'approved', 'email']]);
      } else expect(await decisionRows(tenant, p1.id)).toEqual([]);
    },
    fixed: async () => {
      expect(await decisionRows(tenant, p1.id)).toEqual([]);
    },
  });
});

test('T-DB-308 · A client decision applies to a subject from another project', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const p2 = await makeProject(tenant, testId, { suffix: 'P2' });
  const sp2 = await selection(tenant, p2.id, { itemName: 'Foreign item' });
  const res = await asApi(userOf(tenant, 'admin')).post<{ id?: string }>(CLIENT_ACTIONS(p1.id), {
    subjectKind: 'selection',
    subjectId: sp2,
    decision: 'approved',
    channel: 'email',
    decidedOn: '2026-09-26',
  });
  await expectApiNotThrottled();
  const stored = await selectionRow(tenant, sp2);
  const about = await decisionsAbout(tenant, sp2);
  await bug('CF-RG-89', {
    symptom: async () => {
      // `recordExternalDecision` never checks that the subject belongs to the project in the path
      expect(res.status).toBe(201);
      expect(stored).toMatchObject({ project_id: p2.id, status: 'approved', is_frozen: true });
      expect(about.map((r) => [r['project_id'], r['decision']])).toEqual([[p1.id, 'approved']]);
    },
    fixed: async () => {
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
      expect(stored).toMatchObject({ status: 'proposed', is_frozen: false });
      // a refusal that comes after the INSERT is committed while RPT-D-2 and CF-PRJ-02 are open (a non-5xx answer commits
      // the transaction), so "no row" is only asserted once either is closed
      if (!isOpen('RPT-D-2') || !isOpen('CF-PRJ-02')) expect(about).toEqual([]);
    },
  });
});

test('T-DB-309 · E1 Record a decision: no subject, or no date', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await selection(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  const posts = actionPosts(page);
  await expect(input(form, 'subject')).toHaveValue('');
  await form.getByRole('button', { name: 'Record it', exact: true }).click();
  expect(await input(form, 'subject').evaluate((el) => (el as HTMLSelectElement).validity.valueMissing)).toBe(true);
  await input(form, 'subject').selectOption({ label: S1_TITLE });
  await input(form, 'decidedOn').fill('');
  await form.getByRole('button', { name: 'Record it', exact: true }).click();
  expect(await input(form, 'decidedOn').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  expect(await decisionRows(tenant, p1.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-DB-310 · E2 Record a decision: an unknown channel, or an impossible date', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  const admin = asApi(userOf(tenant, 'admin'));
  const channel = await admin.post(CLIENT_ACTIONS(p1.id), { subjectKind: 'selection', subjectId: s1, decision: 'approved', channel: 'sms', decidedOn: '2026-09-26' });
  const date = await admin.post(CLIENT_ACTIONS(p1.id), { subjectKind: 'selection', subjectId: s1, decision: 'approved', channel: 'email', decidedOn: '2026-02-30' });
  await expectApiNotThrottled();
  for (const res of [channel, date]) {
    expect(res.status).toBe(400);
    expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  }
  expect(await decisionRows(tenant, p1.id)).toEqual([]);
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(channel.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Invalid option: expected one of "meeting"|"whatsapp"|"email"|"phone"|"letter"', requestId: expect.any(String) });
      expect(date.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Invalid ISO date', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect((channel.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['channel']);
      expect((date.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['decidedOn']);
    },
  });
});

test('T-DB-311 · E3 Record a decision: a note over 4,000 characters, or a name over 200, crashes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await selection(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  const trial = async (fill: (form: Locator) => Promise<void>): Promise<Locator> => {
    await openTab(page, p1.id, 'client-actions', 'Client actions');
    const form = await hydrated(recordForm(page), 'Record it');
    await fillDecision(form, { subject: S1_TITLE, decidedOn: '2026-09-25' });
    await fill(form);
    await press(page, form, 'Record it', { settles: false });
    return form;
  };
  const form = await trial(async (f) => input(f, 'note').fill(padTo('Wants walnut ', 4001)));
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  const second = await trial(async (f) => input(f, 'saidBy').fill(padTo('Anand ', 201)));
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(second)).toBeVisible();
    },
  });
  expect(await decisionRows(tenant, p1.id)).toEqual([]);
});

test('T-DB-312 · E4 Record a decision: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  const res = await asApi(userOf(tenant, 'zero')).post(CLIENT_ACTIONS(p1.id), { subjectKind: 'selection', subjectId: s1, decision: 'approved', channel: 'email', decidedOn: '2026-09-26' });
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ id: expect.any(String) });
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'approved', is_frozen: true });
      expect(await decisionRows(tenant, p1.id)).toHaveLength(1);
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });
      expect(await decisionRows(tenant, p1.id)).toEqual([]);
    },
  );
});

test('T-DB-313 · E6 A stale tab records a second decision on an item already decided', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await openTab(a, p1.id, 'client-actions', 'Client actions');
  await openTab(b, p1.id, 'client-actions', 'Client actions');
  const formA = await hydrated(recordForm(a), 'Record it');
  const formB = await hydrated(recordForm(b), 'Record it');
  await fillDecision(formA, { subject: S1_TITLE, channel: 'whatsapp', decision: 'approved', decidedOn: '2026-09-25' });
  await press(a, formA, 'Record it', { settles: false });
  await expect(sectionOf(a, 'Recorded from elsewhere').locator('h2.ct')).toHaveText('Recorded from elsewhere — 1');
  await fillDecision(formB, { subject: S1_TITLE, channel: 'email', decision: 'rejected', decidedOn: '2026-09-26' });
  await press(b, formB, 'Record it', { settles: false });
  await expectNotThrottled(b);
  const stored = await selectionRow(tenant, s1);
  const rows = await decisionRows(tenant, p1.id);
  await bug('CF-RG-87', {
    symptom: async () => {
      // `decideSelection` has no status guard (room-selections.ts:221-231): B's decision lands and unfreezes it
      expect(stored).toMatchObject({ status: 'rejected', is_frozen: false });
      expect(rows.map((r) => [r['decision'], r['channel']])).toEqual([
        ['approved', 'whatsapp'],
        ['rejected', 'email'],
      ]);
    },
    fixed: async () => {
      expect(stored).toMatchObject({ status: 'approved', is_frozen: true });
      await expect(refusalOf(formB)).toBeVisible();
      expect(rows[0]).toMatchObject({ decision: 'approved', channel: 'whatsapp' });
      // the refused decision's own row: `recordExternalDecision` inserts before it applies the decision, and a 400 commits
      // (RPT-D-2, CF-PRJ-02), so it is only absent once either of those is fixed
      if (!isOpen('RPT-D-2') || !isOpen('CF-PRJ-02')) expect(rows.map((r) => r['decision'])).toEqual(['approved']);
    },
  });
});

test('T-DB-314 · E7 Record a decision: a double click records once', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const s1 = await selection(tenant, p1.id);
  await outForReview(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  await fillDecision(form, { subject: S1_TITLE, channel: 'whatsapp', decision: 'approved', decidedOn: '2026-09-25' });
  const { posts } = await doubleClick(page, form, 'Record it');
  // no status guard: a second POST would record a second row, so the count says which happened
  const rows = await decisionRows(tenant, p1.id);
  expect(rows, `${String(posts)} POST(s) sent`).toHaveLength(1);
  expect(rows[0]).toMatchObject({ subject_id: s1, decision: 'approved' });
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText(RECORDED_APPLIED);
  await expectNotThrottled(page);
});

test('T-DB-315 · E8 Record a decision: a refusal wipes what was said', { tag: ['@bug'] }, async ({ asUser, tenant, testId }, testInfo) => {
  // while CF-PRJ-02 is open the form offers a design decision for a selection and the server refuses it; once it is fixed
  // the refusal is provoked as T-DB-238 does: the selections module is switched off after the page loaded
  const viaDecision = isOpen('CF-PRJ-02');
  const own = viaDecision ? tenant : await freshTenant(testInfo, ['admin']);
  const p1 = await makeProject(own, viaDecision ? testId : 'T-DB-315');
  await selection(own, p1.id);
  const page = await asUser(userOf(own, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  const form = await hydrated(recordForm(page), 'Record it');
  if (!viaDecision) expect((await asApi(userOf(own, 'admin')).put('/api/v1/settings/modules/room_selections', { enabled: false })).status).toBe(200);
  await fillDecision(form, {
    subject: S1_TITLE,
    decision: viaDecision ? 'revision_requested' : 'approved',
    saidBy: 'Anand Rao',
    decidedOn: '2026-09-25',
    note: 'Wants walnut instead of teak',
  });
  await press(page, form, 'Record it');
  if (viaDecision) await expectServerRefusal(form, SELECTION_REFUSAL, 'VALIDATION_FAILED');
  else await expectServerRefusal(form, 'no such route', 'NOT_FOUND');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'note')).toHaveValue('');
      await expect(input(form, 'saidBy')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'note')).toHaveValue('Wants walnut instead of teak');
      await expect(input(form, 'saidBy')).toHaveValue('Anand Rao');
    },
  });
});

test('T-DB-316 · Recording a client decision on a handed-over project is accepted', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  // the plan's fixture has one selection; a second keeps the form (and its message) on the page once the first is decided
  const running = await makeProject(tenant, testId);
  const s1 = await selection(tenant, running.id);
  await selection(tenant, running.id, { itemName: 'Pantry stool', roomLabel: 'Pantry' });
  const ph = await handOver(tenant, running);
  expect(ph.state).toBe('handed_over');
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, ph.id, 'client-actions', 'Client actions');
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  await bugOnPage(page, 'CF-PRJ-09', {
    symptom: async () => {
      const form = await hydrated(recordForm(page), 'Record it');
      await fillDecision(form, { subject: S1_TITLE, channel: 'whatsapp', decision: 'approved', decidedOn: '2026-09-25' });
      await press(page, form, 'Record it');
      await expect(successOf(form)).toHaveText(RECORDED_APPLIED);
      expect(await decisionRows(tenant, ph.id)).toHaveLength(1);
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'approved', is_frozen: true });
    },
    fixed: async () => {
      // a handed-over project takes no decision typed in for the client: the form is not drawn, and the server refuses it
      // in the banner's words if it is asked
      await expect(page.getByRole('heading', { name: 'Record a decision that came in another way' })).toHaveCount(0);
      await expect(recordForm(page)).toHaveCount(0);
      const refused = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string }>(CLIENT_ACTIONS(ph.id), {
        subjectKind: 'selection',
        subjectId: s1,
        decision: 'approved',
        channel: 'whatsapp',
        decidedOn: '2026-09-25',
      });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'CONFLICT', message: readOnlyMessage(ph.code) });
      expect(await decisionRows(tenant, ph.id)).toEqual([]);
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });
    },
  });
});

test('T-DB-317 · The client has no design surface, so staff must type every design decision', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const scope = 'Fit-out of level 4: open office, boardroom and pantry';
  await issueBrief(admin, p1.id, scope);
  await outForReview(tenant, p1.id);
  await selection(tenant, p1.id);
  const login = await portalLogin(tenant, 'client', p1.id, `Nirmaan ${uniqueCode('C', testId)}`);
  const client = await asUser(login.email, 'client-portal');
  await wide(client);
  await client.goto(`/projects/${p1.id}`);
  // the tab row has drawn; which tabs it has is each branch's to say (J-08 adds Design)
  await expect(client.locator('nav.ptabs a').first()).toHaveText('Progress');
  const staff = await asUser(userOf(tenant, 'admin'));
  await openTab(staff, p1.id, 'client-actions', 'Client actions');
  await expectNotThrottled(client);
  await bug('J-08', {
    symptom: async () => {
      await expect(sectionOf(staff, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 2');
      // the client cannot see the brief, the deliverable or the selection on any tab it has
      const tabs = await client.locator('nav.ptabs a').evaluateAll((links) => links.map((l) => [l.getAttribute('href') ?? '', (l.textContent ?? '').trim()]));
      expect(tabs.map(([, label]) => label)).toEqual(['Progress', 'Variations', 'Documents', 'Billing']);
      for (const [href, label] of tabs) {
        await client.goto(href ?? '');
        // the tab itself drew (its heading) before anything is said to be absent from it
        await expect(client.getByRole('heading', { level: 1 }), `${label} tab`).toHaveText(label ?? '');
        const text = await client.locator('body').innerText();
        for (const hidden of [D1.name, S1_NAME, scope]) expect(text, `${label} shows "${hidden}"`).not.toContain(hidden);
      }
    },
    fixed: async () => {
      await expect(client.locator('nav.ptabs a')).toHaveText(['Progress', 'Design', 'Variations', 'Documents', 'Billing']);
      // the client sees the brief, the deliverable and the selection on the Design tab, each waited for as it draws (a body
      // read straight after the navigation can be the tab's loading skeleton)
      await client.locator('nav.ptabs').getByRole('link', { name: 'Design', exact: true }).click();
      await expect(client).toHaveURL(new RegExp(`/projects/${p1.id}/design$`));
      for (const shown of [D1.name, S1_NAME, scope]) await expect(client.locator('main').getByText(shown, { exact: true })).toBeVisible();
    },
  });
});

test('T-DB-318 · L1 Recorded from elsewhere: no section until the first record', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await selection(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 1');
  await expect(sectionOf(page, 'Recorded from elsewhere')).toHaveCount(0);
  await expect(page.getByText('Recorded from elsewhere')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-319 · L6 Waiting on the client: a newly issued item appears', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const d1 = await addDeliverable(asApi(userOf(tenant, 'admin')), p1.id, D1);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 0');
  // issue D1 for review on Design
  await open(page, `/projects/${p1.id}/design`);
  const issue = rowsOf(page, 'Deliverables', D1.name).getByRole('button', { name: 'Issue for review', exact: true });
  await expect(issue).toBeVisible();
  await elementHydrated(issue);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await issue.click();
  await answered;
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted' });
  await open(page, `/projects/${p1.id}/client-actions`);
  await expect(sectionOf(page, 'Waiting on the client').locator('h2.ct')).toHaveText('Waiting on the client — 1');
  await expect(cell(waitingRows(page).first(), 1)).toHaveText(D1.name);
  const form = recordForm(page);
  await expect(input(form, 'subject').locator('option')).toHaveText(['Choose…', D1.name]);
  await expectNotThrottled(page);
});

test('T-DB-320 · L6 Recorded from elsewhere: newest decision date first', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const first = await selection(tenant, p1.id);
  await selection(tenant, p1.id, { itemName: 'Pantry stool', roomLabel: 'Pantry' });
  const made = await admin.post(CLIENT_ACTIONS(p1.id), { subjectKind: 'selection', subjectId: first, decision: 'approved', channel: 'email', saidBy: 'Anand Rao', decidedOn: '2026-09-20' });
  expect(made.status).toBe(201);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'client-actions', 'Client actions');
  await expect(sectionOf(page, 'Recorded from elsewhere').locator('h2.ct')).toHaveText('Recorded from elsewhere — 1');
  const form = await hydrated(recordForm(page), 'Record it');
  await fillDecision(form, { subject: 'Pantry — Pantry stool', channel: 'phone', decision: 'approved', saidBy: 'Anand Rao', decidedOn: '2026-09-25' });
  await press(page, form, 'Record it', { settles: false });
  await expect(sectionOf(page, 'Recorded from elsewhere').locator('h2.ct')).toHaveText('Recorded from elsewhere — 2');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(recordedRows(page).nth(0), 0)).toHaveText('2026-09-25');
    await expect(cell(recordedRows(page).nth(1), 0)).toHaveText('2026-09-20');
  }
  await expectNotThrottled(page);
});

test('T-DB-321 · L7 Client actions: an unreachable API is not "Nothing is waiting on them"', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${p1.id}/client-actions`);
  await expectUnreachable(page);
  await expect(page.getByText('Nothing is waiting on them', { exact: true })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
});
