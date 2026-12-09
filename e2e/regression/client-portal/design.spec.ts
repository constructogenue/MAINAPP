import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db, sqlFixture } from '../support/db';
import { addRoomApi, addSelectionApi, addStatementApi, addDeliverableApi, briefAt, putBrief, setBriefStatus, submitDeliverableApi, BRIEF_V1, D1, DAYS, S1, S2, reviewRows, deliverableRow, selectionRow, type BriefWire } from '../design-build/_helpers-a';
import {
  CP,
  asClient,
  clientLogin,
  expectApiNotThrottled,
  expectNoCrash,
  makeProject,
  open,
  pressDecision,
  setProjectState,
  staff,
  type Proj,
} from './_helpers';
import type { Api } from '../support/api';
import type { Tenant } from '../support/tenants';

/**
 * T-CP-060 to T-CP-068: the client portal's Design tab (J-08, RPT-D-27): the brief issued to the client, the drawings out for
 * their review and the selections waiting on them, each decided by the client in their own name. The tab is drawn by
 * `apps/client-portal/app/(signed-in)/projects/[projectId]/design/`; the routes are `portal.ts`'s
 * `…/brief/:briefId/acknowledge`, `…/deliverables/:deliverableId/review` and `…/selections/:selectionId/decide`.
 *
 * Every test makes its own project, its own client login (a persona re-pointed at it) and its own brief, drawings and
 * selections, written by the `designer`; the client then does the one thing the row is about.
 *
 * A decided item leaves the list, and the form it was decided in leaves with it, so the success sentence of a decision is not
 * on the screen afterwards (the case in `decide.spec.ts`, CF-RG-23). What is asserted is the screen the decision leaves behind,
 * straight away and after a reload, and the row in the database.
 */

const NOT_HERE = { code: 'NOT_FOUND', message: 'Not here.' } as const;
const HANDED_OVER = 'This project has been handed over, so decisions on its design are no longer taken here.';

interface Refused {
  readonly code?: string;
  readonly message?: string;
}

async function world(tenant: Tenant, testId: string): Promise<{ pa: Proj; email: string; principal: string; designer: Api }> {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  return { pa, email: ca.email, principal: ca.principalId, designer: staff(tenant, 'designer') };
}

/**
 * A brief with a room and a statement, issued to the client: both are added while it is a draft, an issued one is frozen.
 * `saved` is a draft made already, when a test reads the tab before it is issued.
 */
async function issuedBrief(designer: Api, projectId: string, saved?: BriefWire): Promise<BriefWire> {
  const draft = saved ?? (await briefAt(designer, projectId, 'draft'));
  await addRoomApi(designer, draft.id, { roomName: 'Boardroom', areaSqft: 450, headcount: 14 });
  await addStatementApi(designer, draft.id, 'exclusion', 'Loose furniture is outside scope');
  return setBriefStatus(designer, draft.id, 'issued');
}

async function submittedDrawing(designer: Api, projectId: string, name: string = D1.name): Promise<string> {
  const id = await addDeliverableApi(designer, projectId, { ...D1, name });
  await submitDeliverableApi(designer, id);
  return id;
}

const designUrl = (projectId: string): string => `/projects/${projectId}/design`;

const briefBlock = (page: Page): Locator => page.locator('div.variation').filter({ hasText: BRIEF_V1.scopeSummary });
const itemBlock = (page: Page, name: string): Locator => page.locator('div.variation').filter({ has: page.locator('b', { hasText: name }) });
const subline = (page: Page): Locator => page.locator('.pgh .ps');
// the refusal's words: `Notice` wraps what it is given, so the span is inside it, not a direct child
const refusalOf = (scope: Locator): Locator => scope.locator('.notice.bad span').first();

async function briefRow(tenant: Tenant, id: string): Promise<Record<string, unknown>> {
  return db.one(
    `SELECT status, acknowledged_by::text AS acknowledged_by, acknowledged_at IS NOT NULL AS acknowledged,
            to_char(acknowledged_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS acknowledged_on
       FROM projects.client_briefs WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
}

test('T-CP-060 · The Design tab shows the brief the client was sent: rooms, statements, budget and dates', async ({ tenant, asUser, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  const page = await asUser(email, 'client-portal');
  // a draft is the practice's own: a brief saved but not sent is not drawn
  const draft = await briefAt(designer, pa.id, 'draft');
  await open(page, designUrl(pa.id));
  await expect(page.getByRole('heading', { level: 1, name: 'Design' })).toBeVisible();
  await expect(briefBlock(page)).toHaveCount(0);
  await expect(page.getByText('Version 1 · Turnkey design and build', { exact: true })).toHaveCount(0);
  // sent: drawn, with all it carries
  await issuedBrief(designer, pa.id, draft);
  await open(page, `/projects/${pa.id}`);
  // the tab sits second, between Progress and Variations
  await expect(page.locator('nav.ptabs a')).toHaveText(['Progress', 'Design', 'Variations', 'Documents', 'Billing']);
  await page.locator('nav.ptabs').getByRole('link', { name: 'Design', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${designUrl(pa.id)}$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Design' })).toBeVisible();
  await expect(subline(page)).toHaveText('0 drawings for review · 0 selections waiting on you');
  await expect(page.getByText('Version 1 · Turnkey design and build', { exact: true })).toBeVisible();
  const brief = briefBlock(page);
  await expect(brief.locator('p').nth(0)).toHaveText(BRIEF_V1.scopeSummary);
  await expect(brief.locator('p.muted').nth(0)).toHaveText('Budget ₹25,00,000.00 to ₹32,00,000.00');
  await expect(brief.locator('p.muted').nth(1)).toHaveText(`Start ${DAYS.start} · complete by ${DAYS.finish}`);
  await expect(brief.locator('p.muted').nth(2)).toHaveText(`Approved by ${BRIEF_V1.approvalAuthority}`);
  await expect(brief.locator('ul').nth(0).locator('li')).toHaveText(['Boardroom · 450 sq ft · 14 people']);
  await expect(brief.locator('ul').nth(1).locator('li')).toHaveText(['Excluded: Loose furniture is outside scope']);
  await expect(brief.getByRole('button', { name: 'Acknowledge this brief', exact: true })).toHaveCount(1);
  await expectNoCrash(page);
});

test('T-CP-061 · The client acknowledges the issued brief, and it is recorded as theirs', async ({ tenant, asUser, testId }) => {
  const { pa, email, principal, designer } = await world(tenant, testId);
  const sent = await issuedBrief(designer, pa.id);
  expect(await briefRow(tenant, sent.id)).toMatchObject({ status: 'issued', acknowledged_by: null, acknowledged: false });
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  const button = briefBlock(page).getByRole('button', { name: 'Acknowledge this brief', exact: true });
  await expect(button).toBeEnabled();
  const answered = await pressDecision(page, button);
  expect(answered.status).toBe(200);
  // the write landed, as the client
  const row = await briefRow(tenant, sent.id);
  expect(row).toMatchObject({ status: 'acknowledged', acknowledged_by: principal, acknowledged: true });
  const stamp = `You acknowledged this brief on ${String(row['acknowledged_on'])}.`;
  // shown straight away, and after a reload
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(briefBlock(page).locator('p.muted').last()).toHaveText(stamp);
    await expect(page.getByRole('button', { name: 'Acknowledge this brief', exact: true })).toHaveCount(0);
  }
  await expectNoCrash(page);
});

test('T-CP-062 · The client approves a drawing out for review', async ({ tenant, asUser, testId }) => {
  const { pa, email, principal, designer } = await world(tenant, testId);
  const drawing = await submittedDrawing(designer, pa.id);
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  await expect(subline(page)).toHaveText('1 drawing for review · 0 selections waiting on you');
  const block = itemBlock(page, D1.name);
  await expect(block).toContainText('Waiting for you');
  expect((await pressDecision(page, block.getByRole('button', { name: 'Approve', exact: true }))).status).toBe(200);
  // the review is the client's
  expect(await reviewRows(tenant, drawing)).toMatchObject([{ decision: 'approved', reviewer_kind: 'client', reviewer_id: principal, feedback: '' }]);
  expect(await deliverableRow(tenant, drawing)).toMatchObject({ status: 'approved' });
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(subline(page)).toHaveText('0 drawings for review · 0 selections waiting on you');
    await expect(itemBlock(page, D1.name)).toHaveCount(0);
    await expect(page.getByText('Nothing from the design team is waiting on you.')).toBeVisible();
  }
  await expectNoCrash(page);
});

test('T-CP-063 · Asking for a revision without saying what to change is refused in words, and nothing is stored', async ({ tenant, asUser, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  const drawing = await submittedDrawing(designer, pa.id);
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  const block = itemBlock(page, D1.name);
  const feedback = block.getByLabel('What to change');
  // the field is `required`, which the browser enforces before anything is sent; lifted, the server action answers in words
  await expect(feedback).toHaveAttribute('required', '');
  await feedback.evaluate((el) => el.removeAttribute('required'));
  expect((await pressDecision(page, block.getByRole('button', { name: 'Ask for a revision', exact: true }))).status).toBe(200);
  await expect(refusalOf(block)).toHaveText('Say what to change.');
  await expectNoCrash(page);
  expect(await reviewRows(tenant, drawing)).toEqual([]);
  // out for review as its first revision (J-13: the first issue counts), and no more for the refusal
  expect(await deliverableRow(tenant, drawing)).toMatchObject({ status: 'submitted', revision_count: 1 });
  // and the route says the same to a caller that does not use the form
  const client = asClient(email);
  const none = await client.post<Refused>(`${CP}/projects/${pa.id}/deliverables/${drawing}/review`, { decision: 'revision_requested' });
  expect(none.status).toBe(400);
  expect(none.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Say what to change, so the next revision makes it.' });
  const blank = await client.post<Refused>(`${CP}/projects/${pa.id}/deliverables/${drawing}/review`, { decision: 'revision_requested', feedback: '   ' });
  expect(blank.status).toBe(400);
  expect(blank.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Say what to change, so the next revision makes it.' });
  expect(await reviewRows(tenant, drawing)).toEqual([]);
  await expectApiNotThrottled();
});

test('T-CP-064 · The client asks for a revision, saying what to change, and it is recorded as theirs', async ({ tenant, asUser, testId }) => {
  const { pa, email, principal, designer } = await world(tenant, testId);
  const drawing = await submittedDrawing(designer, pa.id);
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  const block = itemBlock(page, D1.name);
  const change = 'Move the reception desk two metres east, away from the lift lobby.';
  await block.getByLabel('What to change').fill(change);
  expect((await pressDecision(page, block.getByRole('button', { name: 'Ask for a revision', exact: true }))).status).toBe(200);
  expect(await reviewRows(tenant, drawing)).toMatchObject([{ decision: 'revision_requested', reviewer_kind: 'client', reviewer_id: principal, feedback: change }]);
  // the first issue counted as revision 1 (J-13, `submitDeliverable`), so a revision asked for is the second
  expect(await deliverableRow(tenant, drawing)).toMatchObject({ status: 'revision_requested', revision_count: 2 });
  // it is with the design team now, so it is no longer waiting on the client
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(subline(page)).toHaveText('0 drawings for review · 0 selections waiting on you');
    await expect(itemBlock(page, D1.name)).toHaveCount(0);
  }
  await expectNoCrash(page);
});

test('T-CP-065 · The client approves one selection and asks for an alternative on another', async ({ tenant, asUser, testId }) => {
  const { pa, email, principal, designer } = await world(tenant, testId);
  const chair = await addSelectionApi(designer, pa.id, S1);
  const lamp = await addSelectionApi(designer, pa.id, S2);
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  await expect(subline(page)).toHaveText('0 drawings for review · 2 selections waiting on you');
  const first = itemBlock(page, S1.itemName);
  await expect(first).toContainText(`${S1.roomLabel} · ${S1.modelSku} · ${S1.finish} · decide by ${DAYS.deadline}`);
  await first.getByLabel('Note').fill('Black mesh suits the office.');
  expect((await pressDecision(page, first.getByRole('button', { name: 'Approve selection', exact: true }))).status).toBe(200);
  expect(await selectionRow(tenant, chair)).toMatchObject({
    status: 'approved',
    is_frozen: true,
    decided_by: principal,
    decision_note: 'Decided by the client in their portal. Black mesh suits the office.',
  });
  await expect(subline(page)).toHaveText('0 drawings for review · 1 selection waiting on you');
  const second = itemBlock(page, S2.itemName);
  await second.getByLabel('Note').fill('A warmer finish, please.');
  expect((await pressDecision(page, second.getByRole('button', { name: 'Ask for an alternative', exact: true }))).status).toBe(200);
  expect(await selectionRow(tenant, lamp)).toMatchObject({
    status: 'alternative_requested',
    is_frozen: false,
    decided_by: principal,
    decision_note: 'Decided by the client in their portal. A warmer finish, please.',
  });
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(subline(page)).toHaveText('0 drawings for review · 0 selections waiting on you');
    await expect(page.locator('div.variation')).toHaveCount(0);
  }
  // a selection already decided is no longer waiting on the client
  const again = await asClient(email).post<Refused>(`${CP}/projects/${pa.id}/selections/${chair}/decide`, { decision: 'approved' });
  expect(again.status).toBe(409);
  expect(again.body).toMatchObject({ code: 'CONFLICT', message: 'That selection is not waiting on your decision now.' });
  await expectNoCrash(page);
});

test('T-CP-066 · A drawing no longer out for review is refused 409, and another project\'s deliverable or project is 404', async ({ tenant, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  const other = await makeProject(tenant, testId, { suffix: 'b' });
  const client = asClient(email);
  const decided = await submittedDrawing(designer, pa.id);
  const foreign = await submittedDrawing(designer, other.id, 'Other project layout');
  const draft = await addDeliverableApi(designer, pa.id, { ...D1, name: 'Not yet sent' });
  // decided by the client, then asked about again
  expect((await client.post(`${CP}/projects/${pa.id}/deliverables/${decided}/review`, { decision: 'approved' })).status).toBe(200);
  const second = await client.post<Refused>(`${CP}/projects/${pa.id}/deliverables/${decided}/review`, { decision: 'approved' });
  expect(second.status).toBe(409);
  expect(second.body).toMatchObject({ code: 'CONFLICT', message: 'That drawing is not out for your review now.' });
  // a draft the design team has not sent is not out for review either
  const early = await client.post<Refused>(`${CP}/projects/${pa.id}/deliverables/${draft}/review`, { decision: 'approved' });
  expect(early.status).toBe(409);
  expect(early.body).toMatchObject({ code: 'CONFLICT', message: 'That drawing is not out for your review now.' });
  // a deliverable of a project this client is not linked to, through its own project and through this one's
  const viaOther = await client.post<Refused>(`${CP}/projects/${other.id}/deliverables/${foreign}/review`, { decision: 'approved' });
  expect(viaOther.status).toBe(404);
  expect(viaOther.body).toMatchObject(NOT_HERE);
  const viaOwn = await client.post<Refused>(`${CP}/projects/${pa.id}/deliverables/${foreign}/review`, { decision: 'approved' });
  expect(viaOwn.status).toBe(404);
  expect(viaOwn.body).toMatchObject(NOT_HERE);
  expect(await reviewRows(tenant, foreign)).toEqual([]);
  expect(await deliverableRow(tenant, foreign)).toMatchObject({ status: 'submitted' });
  expect(await reviewRows(tenant, draft)).toEqual([]);
  await expectApiNotThrottled();
});

test('T-CP-067 · On a handed-over project the Design tab draws no control, and the API refuses each write', async ({ tenant, asUser, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  const sent = await issuedBrief(designer, pa.id);
  const drawing = await submittedDrawing(designer, pa.id);
  const selection = await addSelectionApi(designer, pa.id, S1);
  await setProjectState(tenant, pa, 'handed_over');
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  // what was sent is still shown, as it was last decided, with the reason nothing can be decided
  await expect(page.locator('.notice').filter({ hasText: 'Decisions are closed' })).toContainText(
    'This project no longer takes decisions on its design here. What is below is as it was last decided.',
  );
  await expect(briefBlock(page)).toHaveCount(1);
  await expect(itemBlock(page, D1.name)).toHaveCount(1);
  await expect(itemBlock(page, S1.itemName)).toHaveCount(1);
  for (const name of ['Acknowledge this brief', 'Approve', 'Ask for a revision', 'Approve selection', 'Ask for an alternative']) {
    await expect(page.getByRole('button', { name, exact: true }), name).toHaveCount(0);
  }
  await expect(page.getByLabel('What to change')).toHaveCount(0);
  await expectNoCrash(page);
  // and the server holds it: each write is refused 409 in the client's words, and nothing changes
  const client = asClient(email);
  const writes: Array<[string, string, Record<string, unknown>]> = [
    ['acknowledge', `${CP}/projects/${pa.id}/brief/${sent.id}/acknowledge`, {}],
    ['approve a drawing', `${CP}/projects/${pa.id}/deliverables/${drawing}/review`, { decision: 'approved' }],
    ['ask for a revision', `${CP}/projects/${pa.id}/deliverables/${drawing}/review`, { decision: 'revision_requested', feedback: 'Change it.' }],
    ['approve a selection', `${CP}/projects/${pa.id}/selections/${selection}/decide`, { decision: 'approved' }],
    ['ask for an alternative', `${CP}/projects/${pa.id}/selections/${selection}/decide`, { decision: 'alternative_requested' }],
  ];
  for (const [what, path, body] of writes) {
    const res = await client.post<Refused>(path, body);
    expect(res.status, what).toBe(409);
    expect(res.body, what).toMatchObject({ code: 'CONFLICT', message: HANDED_OVER });
  }
  expect(await briefRow(tenant, sent.id)).toMatchObject({ status: 'issued', acknowledged_by: null, acknowledged: false });
  expect(await reviewRows(tenant, drawing)).toEqual([]);
  expect(await deliverableRow(tenant, drawing)).toMatchObject({ status: 'submitted' });
  expect(await selectionRow(tenant, selection)).toMatchObject({ status: 'proposed', is_frozen: false, decided_by: null });
  await expectApiNotThrottled();
});

test('T-CP-068 · After staff change an issued brief the client still sees the version they were sent, and cannot acknowledge it', async ({ tenant, asUser, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  const v1 = await issuedBrief(designer, pa.id);
  // the next version: an issued brief is frozen, so a save makes version 2 as a draft and supersedes version 1
  const v2 = await putBrief(designer, pa.id, { ...BRIEF_V1, scopeSummary: 'Ground-floor reception only' });
  expect(v2.version).toBe(2);
  expect(await briefRow(tenant, v1.id)).toMatchObject({ status: 'superseded' });
  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  // the version they were sent, not the draft
  await expect(page.getByText('Version 1 · Turnkey design and build', { exact: true })).toBeVisible();
  await expect(briefBlock(page).locator('p').nth(0)).toHaveText(BRIEF_V1.scopeSummary);
  await expect(page.getByText('Ground-floor reception only')).toHaveCount(0);
  await expect(briefBlock(page).locator('p.muted').last()).toHaveText('The design team is revising this brief. Its next version comes to you here when it is sent.');
  await expect(page.getByRole('button', { name: 'Acknowledge this brief', exact: true })).toHaveCount(0);
  // the server refuses it too
  const late = await asClient(email).post<Refused>(`${CP}/projects/${pa.id}/brief/${v1.id}/acknowledge`, {});
  expect(late.status).toBe(409);
  // said to the client in their own terms, never the practice's (services/host/src/api/portal.ts)
  expect(late.body).toMatchObject({ code: 'CONFLICT', message: 'The design team is revising this brief, so there is nothing to acknowledge until they send the next version.' });
  expect(await briefRow(tenant, v1.id)).toMatchObject({ status: 'superseded', acknowledged_by: null, acknowledged: false });
  // and once the next version is sent, it is the one they see, with the way to acknowledge it
  await setBriefStatus(designer, v2.id, 'issued');
  await page.reload();
  await expect(page.getByText('Version 2 · Turnkey design and build', { exact: true })).toBeVisible();
  await expect(page.locator('div.variation').filter({ hasText: 'Ground-floor reception only' }).getByRole('button', { name: 'Acknowledge this brief', exact: true })).toHaveCount(1);
  await expectNoCrash(page);
});

test('T-CP-069 · A drawing\'s link is drawn only to a web address, even for a link stored before the rule', async ({ tenant, asUser, testId }) => {
  const { pa, email, designer } = await world(tenant, testId);
  // one drawing with a web address, and one whose stored link is a script address from before the contract refused it
  const plant = async (id: string, url: string): Promise<void> => {
    const hit = await sqlFixture(
      'CF-RG-107: a link stored before the contract took only web addresses',
      tenant.id,
      `UPDATE projects.design_deliverables SET file_url = $2 WHERE tenant_id = $1 AND id = $3 RETURNING id::text AS id`,
      [url, id],
    );
    expect(hit, `the plant of ${url}`).toHaveLength(1);
  };
  const SCRIPT = 'javascript:alert(document.cookie)';
  const web = await addDeliverableApi(designer, pa.id, { ...D1, name: `${testId} with a web link` });
  await plant(web, 'https://drive.example.test/gfc.pdf');
  const planted = await addDeliverableApi(designer, pa.id, { ...D1, name: `${testId} with a script link` });
  await plant(planted, SCRIPT);
  await submitDeliverableApi(designer, web);
  await submitDeliverableApi(designer, planted);

  const page = await asUser(email, 'client-portal');
  await open(page, designUrl(pa.id));
  await expect(subline(page)).toHaveText('2 drawings for review · 0 selections waiting on you');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    // the web address is a link that opens apart from the portal, and tells the drawing's page nothing
    const link = itemBlock(page, `${testId} with a web link`).getByRole('link', { name: 'Open the drawing' });
    await expect(link).toHaveAttribute('href', 'https://drive.example.test/gfc.pdf');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noreferrer');
    // the script address is no link at all, and nowhere on the page
    await expect(itemBlock(page, `${testId} with a script link`)).toBeVisible();
    await expect(itemBlock(page, `${testId} with a script link`).getByRole('link')).toHaveCount(0);
    await expect(page.locator('a[href^="javascript:" i]')).toHaveCount(0);
  }
  // the page drew around the planted row, and left it as it was
  expect(await db.value<string>(`SELECT file_url FROM projects.design_deliverables WHERE tenant_id = $1 AND id = $2`, [tenant.id, planted])).toBe(SCRIPT);
  await expectNoCrash(page);
});
