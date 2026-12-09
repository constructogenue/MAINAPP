import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { elementHydrated } from '../support/hydration';
import { uniqueCode } from '../support/ids';
import { freshTenant } from '../support/tenants';
import { pdf, uploadDoc } from '../documents/_helpers';
import { sqlFixture } from '../support/db';
import {
  DRAWINGS,
  actionPosts,
  asApi,
  bugOnPage,
  cell,
  crumbLabels,
  doubleClick,
  drawingCount,
  drawingRows,
  expectApiNotThrottled,
  expectCrash,
  expectNoCrash,
  expectNotThrottled,
  expectServerRefusal,
  expectUnreachable,
  formOf,
  h1,
  hydrated,
  input,
  issueDrawing,
  makeProject,
  openTab,
  padTo,
  press,
  principalId,
  refusalOf,
  roleBug,
  roleRead,
  type DrawingWire,
  rowsOf,
  sectionOf,
  successOf,
  userOf,
  wide,
} from './_helpers-c';

/**
 * T-DB-322…344: Drawings, `/projects/{id}/drawings`. Plan deviations are written once in `_helpers-c.ts`.
 *
 * - **The pager** prints `All <n> drawings` (the plan's "1–2 of 2 drawings" is not what `Pager` draws without a page count).
 * - **Withdraw** is a raw `<form action>` with no hidden idempotency key, so it is waited on with `elementHydrated`
 *   (React's own mark on the button) rather than `formHydrated`.
 * - **T-DB-340** is `bug:CF-RG-30` in the plan; that entry was fixed on 2026-10-21 (`drawings.ts` `withdrawDrawing`
 *   filters on the path's project), so the fixed branch runs.
 */

test.describe.configure({ mode: 'default' });

const ISSUED = (no: string, rev: string): string => `${no} ${rev} issued. Any previous active revision of the same number was superseded in the same transaction.`;
const A101 = { drawingNo: 'A-101', title: 'Ground floor furniture layout' } as const;

const issueForm = (page: Page): Locator => formOf(page, 'Issue a revision');
const drawingsSection = (page: Page): Locator => sectionOf(page, 'Drawings');

/** The row of a drawing: its number and its revision are both cells of that row. */
function drawingRow(page: Page, no: string, rev: string): Locator {
  return rowsOf(page, 'Drawings')
    .filter({ has: page.getByRole('cell', { name: no, exact: true }) })
    .filter({ has: page.getByRole('cell', { name: rev, exact: true }) });
}

function stat(page: Page, label: string): Locator {
  return page.locator('main .stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) }).locator('.v');
}

async function expectStats(page: Page, v: { active: number; superseded: number; withdrawn: number }): Promise<void> {
  await expect(stat(page, 'Active revisions')).toHaveText(String(v.active));
  await expect(stat(page, 'Superseded')).toHaveText(String(v.superseded));
  await expect(stat(page, 'Withdrawn')).toHaveText(String(v.withdrawn));
}

async function fillIssue(form: Locator, v: { no: string; title: string; rev: string; discipline?: string; document?: string }): Promise<void> {
  await input(form, 'drawingNo').fill(v.no);
  await input(form, 'title').fill(v.title);
  await input(form, 'revision').fill(v.rev);
  await input(form, 'category').selectOption(v.discipline ?? '');
  if (v.document !== undefined) await input(form, 'documentId').selectOption({ label: v.document });
}

async function withdrawButton(row: Locator): Promise<Locator> {
  const button = row.getByRole('button', { name: 'Withdraw', exact: true });
  await expect(button).toBeVisible();
  await elementHydrated(button);
  return button;
}

async function click(page: Page, button: Locator): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await button.click();
  await answered;
}

test('T-DB-322 · Drawings with none issued', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  expect(await crumbLabels(page)).toEqual([p1.code, 'Design']);
  await expectStats(page, { active: 0, superseded: 0, withdrawn: 0 });
  await expect(drawingsSection(page).locator('.empty .es-h')).toHaveText('No drawings issued');
  await expect(drawingsSection(page).locator('.empty p')).toHaveText('Issue the first revision below.');
  await expect(page.locator('main .notice.warn .t')).toHaveText('Drawing files are referenced, not uploaded here');
  const form = issueForm(page);
  await expect(input(form, 'category').locator('option')).toHaveText(['—', 'Architectural', 'Structural', 'MEP', 'Interior', 'Other']);
  const wire = await asApi(userOf(tenant, 'admin')).get(DRAWINGS(p1.id));
  expect(wire.body).toEqual({ items: [] });
  await expectNotThrottled(page);
});

test('T-DB-323 · Drawings for roles holding `design_build`, and for zero-role', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R0' });
  await issueDrawing(admin, p1.id, { drawingNo: 'S-201', title: 'Slab cut-out details', revision: 'R0' });
  for (const role of ['site', 'designer'] as const) {
    const page = await asUser(userOf(tenant, role));
    await openTab(page, p1.id, 'drawings', 'Drawings');
    await expect(rowsOf(page, 'Drawings')).toHaveCount(2);
    await expectNotThrottled(page);
  }
  const zero = userOf(tenant, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await page.goto(`/projects/${p1.id}/drawings`);
  const res = await asApi(zero).get<{ items: DrawingWire[] }>(DRAWINGS(p1.id));
  await roleRead(
    page,
    res,
    {
      body: (body) => {
        expect((body as { items: DrawingWire[] }).items.map((d) => [d.drawingNo, d.revision, d.status])).toEqual([
          ['A-101', 'R0', 'active'],
          ['S-201', 'R0', 'active'],
        ]);
      },
      drawn: async () => {
        await expect(h1(page)).toHaveText('Drawings');
        await expect(rowsOf(page, 'Drawings')).toHaveCount(2);
        await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toHaveCount(2);
      },
    },
    ['Ground floor furniture layout', 'Slab cut-out details'],
  );
});

test('T-DB-324 · Issue a revision, then the next one supersedes it', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = userOf(tenant, 'admin');
  const page = await asUser(admin);
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R0', discipline: 'interior' });
  await press(page, form, 'Issue revision');
  await expect(successOf(form)).toHaveText(ISSUED('A-101', 'R0'));
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R1', discipline: 'interior' });
  await press(page, form, 'Issue revision');
  await expect(successOf(form)).toHaveText(ISSUED('A-101', 'R1'));
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(drawingRow(page, 'A-101', 'R0'), 4).locator('.pill')).toHaveText('superseded');
    await expect(cell(drawingRow(page, 'A-101', 'R1'), 4).locator('.pill')).toHaveText('active');
    await expect(cell(drawingRow(page, 'A-101', 'R0'), 5)).toHaveText('not attached');
    await expect(cell(drawingRow(page, 'A-101', 'R1'), 5)).toHaveText('not attached');
    await expectStats(page, { active: 1, superseded: 1, withdrawn: 0 });
  }
  const rows = await drawingRows(tenant, p1.id);
  expect(rows.map((r) => [r['revision'], r['status'], r['category'], r['uploaded_by']])).toEqual([
    ['R0', 'superseded', 'interior', await principalId(tenant, admin)],
    ['R1', 'active', 'interior', await principalId(tenant, admin)],
  ]);
  expect(rows.filter((r) => r['status'] === 'active')).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-DB-325 · Issuing without a discipline defaults to architectural', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await expect(input(form, 'category')).toHaveValue('');
  await fillIssue(form, { no: 'S-201', title: 'Slab cut-out details', rev: 'R0' });
  await press(page, form, 'Issue revision');
  await expect(successOf(form)).toHaveText(ISSUED('S-201', 'R0'));
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(drawingRow(page, 'S-201', 'R0'), 2)).toHaveText('architectural');
  }
  const rows = await drawingRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ drawing_no: 'S-201', category: 'architectural', status: 'active' });
  await expectNotThrottled(page);
});

test('T-DB-326 · Issuing a duplicate revision is refused and the active one survives', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R0' });
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R1' });
  await press(page, form, 'Issue revision');
  await expectServerRefusal(form, 'revision R1 of A-101 already exists on this project', 'CONFLICT');
  // the supersede UPDATE was rolled back with the failed INSERT
  const rows = await drawingRows(tenant, p1.id);
  expect(rows.map((r) => [r['revision'], r['status']])).toEqual([
    ['R0', 'superseded'],
    ['R1', 'active'],
  ]);
  await page.reload();
  await expect(cell(drawingRow(page, 'A-101', 'R1'), 4).locator('.pill')).toHaveText('active');
  await expectStats(page, { active: 1, superseded: 1, withdrawn: 0 });
  await expectNotThrottled(page);
});

test('T-DB-327 · Issuing with a vault document: the file cannot be opened', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const name = `A-102 reflected ceiling ${uniqueCode('DOC', testId, 12)}.pdf`;
  const doc = await uploadDoc(asApi(userOf(tenant, 'site')), { fileName: name, bytes: pdf(20_000, testId), entityType: 'project', entityId: p1.id, projectId: p1.id });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-102', title: 'Reflected ceiling plan', rev: 'R0', document: name });
  await press(page, form, 'Issue revision');
  await expect(successOf(form)).toHaveText(ISSUED('A-102', 'R0'));
  await page.reload();
  const file = cell(drawingRow(page, 'A-102', 'R0'), 5);
  // the cell's words: "in the vault" while O-09 was open, the link's since
  await expect(file).toHaveText(isOpen('O-09') ? 'in the vault' : 'Open the file');
  const rows = await drawingRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ document_id: doc.id });
  await bugOnPage(page, 'O-09', {
    symptom: async () => {
      await expect(file.getByRole('link')).toHaveCount(0);
    },
    fixed: async () => {
      // a link to the document's signed download (the vault's `/documents/{id}/download`)
      await expect(file.getByRole('link')).toHaveCount(1);
      await expect(file.getByRole('link')).toHaveAttribute('href', `/documents/${doc.id}/download`);
      // and it opens for the project's own people, not only for a login that sees every project: the site engineer, on the
      // team, follows it to the file's bytes
      const site = await asUser(userOf(tenant, 'site'));
      const link = await site.request.get(`/documents/${doc.id}/download`, { maxRedirects: 0 });
      expect(link.status()).toBe(303);
      const bytes = await site.request.get(link.headers()['location'] ?? '');
      expect(bytes.status()).toBe(200);
      expect(Buffer.from(await bytes.body()).equals(Buffer.from(pdf(20_000, testId)))).toBe(true);
    },
  });
  // a drawing that names another project's file, as one issued before a drawing could name only its own: no link its people
  // would be refused, the words instead, straight away and after a reload
  const p2 = await makeProject(tenant, testId, { suffix: 'b' });
  const theirs = await uploadDoc(asApi(userOf(tenant, 'site')), { fileName: `other ${name}`, bytes: pdf(20_000, `${testId}b`), entityType: 'project', entityId: p2.id, projectId: p2.id });
  await sqlFixture(
    'no route issues a drawing naming another project’s file any more (O-09); the rows of before it did are what this reads',
    tenant.id,
    `INSERT INTO projects.gfc_drawings (tenant_id, id, project_id, drawing_no, title, revision, document_id, uploaded_by)
     SELECT $1::uuid, gen_random_uuid(), $2::uuid, 'A-103', 'Issued before O-09', 'R0', $3::uuid, uploaded_by FROM projects.gfc_drawings WHERE tenant_id = $1::uuid AND project_id = $2::uuid LIMIT 1`,
    [p1.id, theirs.id],
  );
  for (const pass of ['now', 'after a reload'] as const) {
    if (pass === 'after a reload') await page.reload();
    else await openTab(page, p1.id, 'drawings', 'Drawings');
    const elsewhere = cell(drawingRow(page, 'A-103', 'R0'), 5);
    await expect(elsewhere, pass).toHaveText('not one of this project’s files');
    await expect(elsewhere.getByRole('link'), pass).toHaveCount(0);
  }
});

test("T-DB-328 · Issuing with another tenant's document is refused", async ({ tenant, testId }, testInfo) => {
  const p1 = await makeProject(tenant, testId);
  const t2 = await freshTenant(testInfo, ['admin', 'site']);
  const q = await makeProject(t2, `${testId}T2`);
  const foreign = await uploadDoc(asApi(userOf(t2, 'site')), { fileName: `A-103 other tenant ${uniqueCode('DOC', testId, 12)}.pdf`, bytes: pdf(20_000, `${testId}T2`), entityType: 'project', entityId: q.id, projectId: q.id });
  const res = await asApi(userOf(tenant, 'admin')).post(DRAWINGS(p1.id), { projectId: p1.id, drawingNo: 'A-103', title: 'Reflected ceiling', revision: 'R0', documentId: foreign.id });
  await expectApiNotThrottled();
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'that document does not exist in this organisation' });
  expect(await drawingCount(tenant, p1.id)).toBe(0);
});

test('T-DB-329 · E1 Issue a revision: missing number, title or revision', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  const posts = actionPosts(page);
  const full = { drawingNo: 'A-101', title: A101.title, revision: 'R0' } as const;
  for (const missing of ['drawingNo', 'title', 'revision'] as const) {
    for (const name of ['drawingNo', 'title', 'revision'] as const) await input(form, name).fill(name === missing ? '' : full[name]);
    await form.getByRole('button', { name: 'Issue revision', exact: true }).click();
    expect(await input(form, missing).evaluate((el) => (el as HTMLInputElement).validity.valueMissing), `${missing} left empty`).toBe(true);
  }
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  expect(await drawingCount(tenant, p1.id)).toBe(0);
  await expectNotThrottled(page);
});

test('T-DB-330 · E2 Issue a revision: an unknown discipline', async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'admin')).post(DRAWINGS(p1.id), { projectId: p1.id, drawingNo: 'A-101', title: A101.title, revision: 'R0', category: 'civil' });
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({
    code: 'VALIDATION_FAILED',
    message: 'Some of the submitted values are not valid.',
    details: [{ path: 'category', reason: 'Invalid option: expected one of "architectural"|"structural"|"mep"|"interior"|"other"' }],
  });
  expect(await drawingCount(tenant, p1.id)).toBe(0);
});

test('T-DB-331 · E3 Issue a revision: a number over 64 characters crashes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  const trial = async (v: { no: string; rev: string }): Promise<Locator> => {
    await openTab(page, p1.id, 'drawings', 'Drawings');
    const form = await hydrated(issueForm(page), 'Issue revision');
    await fillIssue(form, { no: v.no, title: A101.title, rev: v.rev });
    await press(page, form, 'Issue revision', { settles: false });
    return form;
  };
  const first = await trial({ no: padTo('A-', 65), rev: 'R0' });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(first)).toBeVisible();
    },
  });
  const second = await trial({ no: 'A-101', rev: padTo('R', 33) });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(second)).toBeVisible();
    },
  });
  expect(await drawingCount(tenant, p1.id)).toBe(0);
});

test('T-DB-332 · E4 Issue a revision: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'zero')).post(DRAWINGS(p1.id), { projectId: p1.id, drawingNo: 'A-101', title: A101.title, revision: 'R0' });
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ projectId: p1.id, drawingNo: 'A-101', revision: 'R0', status: 'active', category: 'architectural' });
      expect(await drawingCount(tenant, p1.id)).toBe(1);
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await drawingCount(tenant, p1.id)).toBe(0);
    },
  );
});

test('T-DB-333 · E7 Issue a revision: a double click issues once', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R0' });
  const { posts, answers } = await doubleClick(page, form, 'Issue revision');
  const rows = await drawingRows(tenant, p1.id);
  // a second POST would be refused as a duplicate revision (409), and the table holds the one row either way
  expect(rows, `${String(posts)} POST(s) sent`).toHaveLength(1);
  expect(rows[0]).toMatchObject({ revision: 'R0', status: 'active' });
  expect(answers.filter((t) => t.includes(ISSUED('A-101', 'R0')))).toHaveLength(1);
  const refused = answers.filter((t) => t.includes('revision R0 of A-101 already exists on this project (CONFLICT, request '));
  expect(refused).toHaveLength(posts - 1);
  if (posts === 1) {
    await expect(form.locator('.notice')).toHaveCount(1);
    await expect(successOf(form)).toHaveText(ISSUED('A-101', 'R0'));
    await expect(page.getByText('already exists')).toHaveCount(0);
  }
  await expectNotThrottled(page);
});

test('T-DB-334 · E8 Issue a revision: a refusal wipes the form', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R1' });
  await press(page, form, 'Issue revision');
  await expectServerRefusal(form, 'revision R1 of A-101 already exists on this project', 'CONFLICT');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      for (const name of ['drawingNo', 'title', 'revision']) await expect(input(form, name)).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'drawingNo')).toHaveValue('A-101');
      await expect(input(form, 'title')).toHaveValue(A101.title);
      await expect(input(form, 'revision')).toHaveValue('R1');
    },
  });
});

test('T-DB-335 · Issuing a revision on a handed-over project is accepted', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const ph = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, ph.id, 'drawings', 'Drawings');
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  await bugOnPage(page, 'CF-PRJ-09', {
    symptom: async () => {
      const form = await hydrated(issueForm(page), 'Issue revision');
      await fillIssue(form, { no: 'A-900', title: 'Late amendment', rev: 'R0' });
      await press(page, form, 'Issue revision');
      await expect(successOf(form)).toHaveText(ISSUED('A-900', 'R0'));
      expect(await drawingCount(tenant, ph.id)).toBe(1);
    },
    fixed: async () => {
      // CF-PRJ-09 (T8): the banner, and no "Issue a revision" form; the server still holds the rule, in the banner's words, and
      // nothing is stored
      await expect(issueForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Issue revision', exact: true })).toHaveCount(0);
      // the empty state no longer tells a project that is no longer worked to issue the first revision below
      await expect(page.locator('main').getByText('No drawing was issued, and none can be issued now.', { exact: true })).toHaveCount(1);
      await expect(page.getByText('Issue the first revision below.')).toHaveCount(0);
      const res = await asApi(userOf(tenant, 'admin')).post<{ message: string }>(DRAWINGS(ph.id), { projectId: ph.id, drawingNo: 'A-900', title: 'Late amendment', revision: 'R0' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`);
      expect(await drawingCount(tenant, ph.id)).toBe(0);
    },
  });
});

test('T-DB-336 · Withdraw a drawing', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const r1 = await issueDrawing(asApi(userOf(tenant, 'admin')), p1.id, { ...A101, revision: 'R1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  await expectStats(page, { active: 1, superseded: 0, withdrawn: 0 });
  const row = drawingRow(page, 'A-101', 'R1');
  await click(page, await withdrawButton(row));
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(row, 4).locator('.pill')).toHaveText('withdrawn');
    await expect(row.getByRole('button', { name: 'Withdraw', exact: true })).toHaveCount(0);
    await expectStats(page, { active: 0, superseded: 0, withdrawn: 1 });
  }
  const rows = await drawingRows(tenant, p1.id);
  expect(rows.map((r) => [r['id'], r['status']])).toEqual([[r1.id, 'withdrawn']]);
  await expectNotThrottled(page);
});

/**
 * The refusal a repeated withdraw gets (CF-RG-88). It was a 404 NOT_FOUND "No such project." for a drawing that exists. Now the
 * state is told apart from the address (`withdrawDrawing`, `services/projects/src/application/drawings.ts`): a drawing of
 * this project that is already withdrawn is a 409 CONFLICT "That drawing is already withdrawn."; an id the project does not
 * hold is a 404 NOT_FOUND "No such drawing.". `withdrawn` says which of those is true.
 */
async function repeatRefused(res: { status: number; body: { code?: string; message?: string } }, withdrawn: boolean): Promise<void> {
  await bug('CF-RG-88', {
    symptom: async () => {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'No such project.', requestId: expect.any(String) });
    },
    fixed: async () => {
      if (withdrawn) {
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ code: 'CONFLICT', message: 'That drawing is already withdrawn.', requestId: expect.any(String) });
      } else {
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'No such drawing.', requestId: expect.any(String) });
      }
    },
  });
}

test('T-DB-337 · E6 Withdraw from a stale tab: the refusal is silent', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const r1 = await issueDrawing(admin, p1.id, { ...A101, revision: 'R1' });
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await openTab(a, p1.id, 'drawings', 'Drawings');
  await openTab(b, p1.id, 'drawings', 'Drawings');
  const buttonA = await withdrawButton(drawingRow(a, 'A-101', 'R1'));
  const buttonB = await withdrawButton(drawingRow(b, 'A-101', 'R1'));
  await click(a, buttonA);
  await expect(cell(drawingRow(a, 'A-101', 'R1'), 4).locator('.pill')).toHaveText('withdrawn');
  await click(b, buttonB);
  // what B's action got from the API: the same withdraw, repeated
  const again = await admin.post<{ code?: string; message?: string }>(`${DRAWINGS(p1.id)}/${r1.id}/withdraw`);
  await expectApiNotThrottled();
  const answer = again.body.message ?? '';
  expect(answer, 'the repeated withdraw answered with a message').toMatch(/\S/);
  await bugOnPage(b, 'CF-PRJ-08', {
    symptom: async () => {
      // B re-renders with no message: the row simply reads "withdrawn"
      await expect(cell(drawingRow(b, 'A-101', 'R1'), 4).locator('.pill')).toHaveText('withdrawn');
      await expect(b.locator('main [role="alert"]')).toHaveCount(0);
      await expect(b.getByText('already withdrawn')).toHaveCount(0);
      await expect(b.getByText('No such project')).toHaveCount(0);
    },
    fixed: async () => {
      // B shows the API's own refusal, as the forms do: "<message> (<CODE>, request <id>)". While CF-RG-88 is open the
      // message is the project's; once it is fixed, the drawing's ("That drawing is already withdrawn.").
      if (isOpen('CF-RG-88')) await expect(b.getByText(/^No such project\. \(NOT_FOUND, request [^)]+\)$/)).toBeVisible();
      else await expect(b.getByText(answer)).toBeVisible();
    },
  });
  // a repeated withdraw of a drawing of this project is a 409 saying it is already withdrawn (CF-RG-88)
  await repeatRefused(again, true);
});

test('T-DB-338 · E4 Withdraw: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const r1 = await issueDrawing(asApi(userOf(tenant, 'admin')), p1.id, { ...A101, revision: 'R1' });
  const res = await asApi(userOf(tenant, 'zero')).post(`${DRAWINGS(p1.id)}/${r1.id}/withdraw`);
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: r1.id, projectId: p1.id, drawingNo: 'A-101', revision: 'R1', status: 'withdrawn' });
      expect((await drawingRows(tenant, p1.id)).map((r) => r['status'])).toEqual(['withdrawn']);
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect((await drawingRows(tenant, p1.id)).map((r) => r['status'])).toEqual(['active']);
    },
  );
});

test('T-DB-339 · E7 Withdraw: a double click posts twice', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const r1 = await issueDrawing(asApi(userOf(tenant, 'admin')), p1.id, { ...A101, revision: 'R1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const row = drawingRow(page, 'A-101', 'R1');
  await withdrawButton(row);
  const { posts } = await doubleClick(page, row.locator('form'), 'Withdraw');
  await expect(cell(row, 4).locator('.pill')).toHaveText('withdrawn');
  await bugOnPage(page, 'CF-PRJ-08', {
    symptom: async () => {
      // no pending state: the second click is a second POST
      expect(posts).toBe(2);
    },
    fixed: async () => {
      expect(posts).toBe(1);
    },
  });
  // a third call, made after the two clicks: a repeated withdraw is refused (the action keeps no answer of its own), and the
  // drawing is withdrawn once
  const repeat = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string }>(`${DRAWINGS(p1.id)}/${r1.id}/withdraw`);
  await repeatRefused(repeat, true);
  expect((await drawingRows(tenant, p1.id)).map((r) => [r['id'], r['status']])).toEqual([[r1.id, 'withdrawn']]);
});

test('T-DB-340 · Withdraw ignores the project in the path', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const p2 = await makeProject(tenant, testId, { suffix: 'P2' });
  const r1 = await issueDrawing(asApi(userOf(tenant, 'admin')), p1.id, { ...A101, revision: 'R1' });
  const res = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string }>(`${DRAWINGS(p2.id)}/${r1.id}/withdraw`);
  await expectApiNotThrottled();
  // CF-RG-30 is fixed: R1 is not found through P2's URL, stays active on P1, and P2 holds no drawing
  expect((await drawingRows(tenant, p1.id)).map((r) => [r['id'], r['status']])).toEqual([[r1.id, 'active']]);
  expect(await drawingCount(tenant, p2.id)).toBe(0);
  // the refusal names the drawing, not the project (CF-RG-88): R1 is active on P1, so through P2's URL it is not found (404
  // "No such drawing."), and "already withdrawn" would be untrue
  await repeatRefused(res, false);
});

test('T-DB-341 · L1 Drawings: empty', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  await expect(drawingsSection(page).locator('.empty .es-h')).toHaveText('No drawings issued');
  await expectStats(page, { active: 0, superseded: 0, withdrawn: 0 });
  await expect(drawingsSection(page).locator('.pager')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-342 · L4 Drawings: fixed order by number, then revision', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await issueDrawing(admin, p1.id, { drawingNo: 'S-201', title: 'Slab cut-out details', revision: 'R0' });
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R0' });
  await issueDrawing(admin, p1.id, { ...A101, revision: 'R1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  const rows = rowsOf(page, 'Drawings');
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('td:nth-child(1)')).toHaveText(['A-101', 'A-101', 'S-201']);
  await expect(rows.locator('td:nth-child(4)')).toHaveText(['R0', 'R1', 'R0']);
  await expectNotThrottled(page);
});

test('T-DB-343 · L6 Drawings: a new revision lands in place and the stats update', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await issueDrawing(asApi(userOf(tenant, 'admin')), p1.id, { ...A101, revision: 'R0' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'drawings', 'Drawings');
  await expectStats(page, { active: 1, superseded: 0, withdrawn: 0 });
  const form = await hydrated(issueForm(page), 'Issue revision');
  await fillIssue(form, { no: 'A-101', title: A101.title, rev: 'R1' });
  await press(page, form, 'Issue revision');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(rowsOf(page, 'Drawings').locator('td:nth-child(4)')).toHaveText(['R0', 'R1']);
    await expectStats(page, { active: 1, superseded: 1, withdrawn: 0 });
    await expect(drawingsSection(page).locator('.pager .count')).toHaveText('All 2 drawings');
  }
  await expectNotThrottled(page);
});

test('T-DB-344 · L7 Drawings: an unreachable API is not "No drawings issued"', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${p1.id}/drawings`);
  await expectUnreachable(page);
  await expect(page.getByText('No drawings issued', { exact: true })).toHaveCount(0);
  await expect(page.locator('main .stat')).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
});
