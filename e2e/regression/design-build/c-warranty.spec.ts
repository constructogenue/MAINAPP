import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import {
  WARRANTY,
  WARRANTY_DECIDE,
  actionPosts,
  asApi,
  bugOnPage,
  cell,
  claimCount,
  claimRow,
  claimRows,
  crumbLabels,
  doubleClick,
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
  makeProject,
  openTab,
  padTo,
  press,
  raiseClaim,
  readClaims,
  refusalOf,
  roleBug,
  roleRead,
  type ClaimWire,
  rowsOf,
  sectionOf,
  serverDays,
  successOf,
  userOf,
  wide,
} from './_helpers-c';

/**
 * T-DB-262…284: Warranty, `/projects/{id}/warranty`, on handed-over projects (`PH`, the plan's RPT-D-22 path: the state
 * route hands a project over, which is how one is handed over today). Plan deviations are written once in `_helpers-c.ts`.
 *
 * - **T-DB-272**: the second "Recorded." belongs to a form the page replaces once the claim is closed (CF-RG-23's
 *   mechanism), so it is asserted straight after the claim's new state is on screen.
 * - **T-DB-265**: a claim's default `reported_on` is the database's `current_date`.
 */

test.describe.configure({ mode: 'default' });

const DOOR = 'Boardroom door not closing';
const RESOLVED_REFUSAL = 'Say what was done about it. "Resolved" on its own answers nothing six months later.';
const REJECTED_REFUSAL = 'Say why it is being refused.';

const claimRowOf = (page: Page, title: string): Locator => rowsOf(page, 'Claims', title);
const claimForm = (page: Page, title: string): Locator => claimRowOf(page, title).locator('form');
const overdueNotice = (page: Page): Locator => page.locator('main .notice.refused');

async function ph(tenant: Parameters<typeof makeProject>[0], testId: string) {
  return makeProject(tenant, testId, { state: 'handed_over' });
}

async function raiseDoor(tenant: Parameters<typeof makeProject>[0], projectId: string, extra: Partial<Parameters<typeof raiseClaim>[2]> = {}): Promise<string> {
  return raiseClaim(asApi(userOf(tenant, 'admin')), projectId, {
    title: DOOR,
    category: 'Joinery',
    reportedOn: '2025-01-10',
    respondBy: '2025-01-17',
    assignedTo: 'Sai Woodcraft',
    description: 'Door drags on the floor since the monsoon',
    ...extra,
  });
}

test('T-DB-262 · Warranty with no claims', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  expect(await crumbLabels(page)).toEqual([project.code, 'Close']);
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 0, 0 open');
  await expect(sectionOf(page, 'Claims').locator('.empty .es-h')).toHaveText('No claims');
  await expect(formOf(page, 'Raise a claim').getByRole('button', { name: 'Raise it', exact: true })).toBeVisible();
  await expect(page.locator('main .notice.warn .t')).toHaveText('No response deadline is set for you');
  await expect(overdueNotice(page)).toHaveCount(0);
  expect(await readClaims(asApi(userOf(tenant, 'admin')), project.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-DB-263 · Warranty for roles holding `projects`, and for zero-role', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  await raiseDoor(tenant, project.id);
  const manager = await asUser(userOf(tenant, 'manager'));
  await openTab(manager, project.id, 'warranty', 'Warranty');
  await expect(claimRowOf(manager, DOOR)).toHaveCount(1);
  await expectNotThrottled(manager);
  const zero = userOf(tenant, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await page.goto(`/projects/${project.id}/warranty`);
  const res = await asApi(zero).get<{ items: ClaimWire[] }>(WARRANTY(project.id));
  await roleRead(
    page,
    res,
    {
      body: (body) => {
        expect((body as { items: ClaimWire[] }).items.map((c) => [c.title, c.status, c.overdue])).toEqual([[DOOR, 'reported', true]]);
      },
      drawn: async () => {
        await expect(h1(page)).toHaveText('Warranty');
        await expect(claimRowOf(page, DOOR)).toHaveCount(1);
      },
    },
    [DOOR],
  );
});

test('T-DB-264 · Raise a claim with a promised date that has passed', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill(DOOR);
  await input(form, 'category').fill('Joinery');
  await input(form, 'reportedOn').fill('2025-01-10');
  await input(form, 'respondBy').fill('2025-01-17');
  await input(form, 'assignedTo').fill('Sai Woodcraft');
  await input(form, 'description').fill('Door drags on the floor since the monsoon');
  await press(page, form, 'Raise it');
  await expect(successOf(form)).toHaveText('Raised, promised by 2025-01-17.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(overdueNotice(page).locator('strong')).toHaveText('1 claim past the date somebody promised.');
    await expect(overdueNotice(page).locator('p')).toHaveText('1 claim past the date somebody promised. That date was set by a person on this screen, not by the software.');
    const row = claimRowOf(page, DOOR);
    await expect(row).toHaveCount(1);
    await expect(cell(row, 0).locator('.muted')).toHaveText('Door drags on the floor since the monsoon');
    await expect(cell(row, 1)).toHaveText('Joinery');
    await expect(cell(row, 2)).toHaveText('2025-01-10');
    await expect(cell(row, 3)).toHaveText('2025-01-17 Overdue');
    await expect(cell(row, 3).locator('.pill')).toHaveText('Overdue');
    await expect(cell(row, 4).locator('.pill')).toHaveText('Reported');
    await expect(row.getByRole('button', { name: 'Record', exact: true })).toBeVisible();
  }
  const rows = await claimRows(tenant, project.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ title: DOOR, reported_on: '2025-01-10', respond_by: '2025-01-17', status: 'reported', assigned_to: 'Sai Woodcraft', category: 'Joinery' });
  const wire = await readClaims(asApi(userOf(tenant, 'admin')), project.id);
  expect(wire.map((c) => [c.title, c.overdue])).toEqual([[DOOR, true]]);
  await expectNotThrottled(page);
});

test('T-DB-265 · Raise a claim with nothing promised', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill('Pantry shutter jammed');
  const before = await serverDays();
  await press(page, form, 'Raise it');
  await expect(successOf(form)).toHaveText('Raised. Nothing has been promised about when it will be dealt with.');
  const rows = await claimRows(tenant, project.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ respond_by: null, status: 'reported', category: '', assigned_to: '' });
  const reported = String(rows[0]?.['reported_on']);
  // the day did not turn between the click and this read, so one pair of days stands for the whole test
  const days = await serverDays();
  expect(days).toEqual(before);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const row = claimRowOf(page, 'Pantry shutter jammed');
    await expect(cell(row, 3)).toHaveText('Nothing promised');
    await expect(cell(row, 2)).toHaveText(reported);
    await expect(overdueNotice(page)).toHaveCount(0);
  }
  // the default is the database's `current_date`: the UTC day (CF-RG-33); the two days are one outside 00:00-05:30 IST
  await bug('CF-RG-33', {
    symptom: async () => {
      expect(reported).toBe(days.utc);
    },
    fixed: async () => {
      expect(reported).toBe(days.ist);
    },
  });
  await expectNotThrottled(page);
});

test('T-DB-266 · E1 Raise a claim: no title', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  const posts = actionPosts(page);
  await form.getByRole('button', { name: 'Raise it', exact: true }).click();
  expect(await input(form, 'title').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  expect(await claimCount(tenant, project.id)).toBe(0);
  await expectNotThrottled(page);
});

test('T-DB-267 · E2 Raise a claim: a promise before the report', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill(DOOR);
  await input(form, 'reportedOn').fill('2025-01-10');
  await input(form, 'respondBy').fill('2025-01-05');
  await press(page, form, 'Raise it');
  await expectServerRefusal(form, 'A response date cannot be before the claim was reported.', 'VALIDATION_FAILED');
  expect(await claimCount(tenant, project.id)).toBe(0);
  await page.reload();
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 0, 0 open');
  await expectNotThrottled(page);
});

test('T-DB-268 · E3 Raise a claim: a title over 200 characters crashes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill(padTo('Door ', 201));
  await press(page, form, 'Raise it', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await claimCount(tenant, project.id)).toBe(0);
});

test('T-DB-269 · E4 Raise a claim: zero-role, and a role without `projects`', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const project = await ph(tenant, testId);
  const before = await claimCount(tenant, project.id);
  const zero = await asApi(userOf(tenant, 'zero')).post(WARRANTY(project.id), { title: 'Zero-role claim' });
  const sales = await asApi(userOf(tenant, 'sales')).post(WARRANTY(project.id), { title: 'Sales claim' });
  await roleBug(
    null,
    async () => {
      expect(zero.status).toBe(201);
      expect(zero.body).toEqual({ id: expect.any(String) });
      expect(sales.status).toBe(201);
      expect(sales.body).toEqual({ id: expect.any(String) });
      expect(await claimCount(tenant, project.id)).toBe(before + 2);
    },
    async () => {
      expect(zero.status).toBe(403);
      expect(sales.status).toBe(403);
      expect((zero.body as { code?: string }).code).toBe('FORBIDDEN');
      expect((sales.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await claimCount(tenant, project.id)).toBe(before);
    },
  );
});

test('T-DB-270 · E7 Raise a claim: a double click raises one', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill('Pantry shutter jammed');
  const { posts } = await doubleClick(page, form, 'Raise it');
  expect(await claimCount(tenant, project.id), `${String(posts)} POST(s) sent`).toBe(1);
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Raised. Nothing has been promised about when it will be dealt with.');
  await page.reload();
  await expect(claimRowOf(page, 'Pantry shutter jammed')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-DB-271 · E8 Raise a claim: a refusal wipes it', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill(DOOR);
  await input(form, 'category').fill('Joinery');
  await input(form, 'reportedOn').fill('2025-01-10');
  await input(form, 'respondBy').fill('2025-01-05');
  await input(form, 'assignedTo').fill('Sai Woodcraft');
  await input(form, 'description').fill('Door drags on the floor since the monsoon');
  await press(page, form, 'Raise it');
  await expectServerRefusal(form, 'A response date cannot be before the claim was reported.', 'VALIDATION_FAILED');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      for (const name of ['title', 'category', 'reportedOn', 'respondBy', 'assignedTo', 'description']) await expect(input(form, name)).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'title')).toHaveValue(DOOR);
      await expect(input(form, 'category')).toHaveValue('Joinery');
      await expect(input(form, 'reportedOn')).toHaveValue('2025-01-10');
      await expect(input(form, 'respondBy')).toHaveValue('2025-01-05');
      await expect(input(form, 'assignedTo')).toHaveValue('Sai Woodcraft');
      await expect(input(form, 'description')).toHaveValue('Door drags on the floor since the monsoon');
    },
  });
  expect(await claimCount(tenant, project.id)).toBe(0);
});

test('T-DB-272 · Record the claim status: in progress, then resolved', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('in_progress');
  await input(form, 'resolutionNotes').fill('Hinge re-aligned, closer adjusted');
  await press(page, form, 'Record');
  await expect(successOf(form)).toHaveText('Recorded.');
  const row = claimRowOf(page, DOOR);
  await expect(cell(row, 4).locator('.pill')).toHaveText('In progress');
  await expect(cell(row, 0).locator('.muted').nth(1)).toHaveText('Resolution: Hinge re-aligned, closer adjusted');
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'in_progress', closed: false, resolution_notes: 'Hinge re-aligned, closer adjusted' });
  await input(form, 'status').selectOption('resolved');
  await input(form, 'resolutionNotes').fill('Door planed 2 mm; closes freely');
  await input(form, 'resolutionEvidenceUrl').fill('https://files.example/rgb02/door-ok.jpg');
  await press(page, form, 'Record', { settles: false });
  await expect(cell(row, 4).locator('.pill')).toHaveText('Resolved');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(row, 0).locator('.muted').nth(1)).toHaveText('Resolution: Door planed 2 mm; closes freely');
    await expect(row.locator('form')).toHaveCount(0);
    await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 1, 0 open');
    await expect(overdueNotice(page)).toHaveCount(0);
    if (!reloaded) {
      // the first "Recorded." was seen above; the second belongs to a form the page replaced (CF-RG-23's mechanism)
      await bugOnPage(page, 'CF-RG-23', {
        symptom: async () => {
          await expect(page.getByText('Recorded.', { exact: true })).toHaveCount(0);
        },
        fixed: async () => {
          await expect(page.getByText('Recorded.', { exact: true })).toHaveCount(1);
        },
      });
    }
  }
  expect(await claimRow(tenant, id)).toMatchObject({
    status: 'resolved',
    closed: true,
    resolution_notes: 'Door planed 2 mm; closes freely',
    resolution_evidence_url: 'https://files.example/rgb02/door-ok.jpg',
  });
  await expectNotThrottled(page);
});

test('T-DB-273 · Resolving or refusing needs a reason', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('resolved');
  await press(page, form, 'Record');
  await expectServerRefusal(form, RESOLVED_REFUSAL, 'VALIDATION_FAILED');
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'reported', closed: false, resolution_notes: '' });
  await input(form, 'status').selectOption('rejected');
  await press(page, form, 'Record');
  await expectServerRefusal(form, REJECTED_REFUSAL, 'VALIDATION_FAILED');
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'reported', closed: false, resolution_notes: '' });
  await page.reload();
  await expect(cell(claimRowOf(page, DOOR), 4).locator('.pill')).toHaveText('Reported');
  await expectNotThrottled(page);
});

test('T-DB-274 · Recording a claim\'s status again erases its earlier notes and evidence', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('in_progress');
  await input(form, 'resolutionNotes').fill('Hinge re-aligned, closer adjusted');
  await input(form, 'resolutionEvidenceUrl').fill('https://files.example/rgb02/hinge.jpg');
  await press(page, form, 'Record');
  await expect(successOf(form)).toHaveText('Recorded.');
  await expect(cell(claimRowOf(page, DOOR), 0).locator('.muted')).toHaveText(['Door drags on the floor since the monsoon', 'Resolution: Hinge re-aligned, closer adjusted']);
  expect(await claimRow(tenant, id)).toMatchObject({ resolution_notes: 'Hinge re-aligned, closer adjusted', resolution_evidence_url: 'https://files.example/rgb02/hinge.jpg' });
  // again, with both fields blank
  await input(form, 'status').selectOption('in_progress');
  await press(page, form, 'Record');
  await expect(successOf(form)).toHaveText('Recorded.');
  await page.reload();
  await bugOnPage(page, 'CF-PRJ-22', {
    symptom: async () => {
      await expect(cell(claimRowOf(page, DOOR), 0).locator('.muted')).toHaveText(['Door drags on the floor since the monsoon']);
      expect(await claimRow(tenant, id)).toMatchObject({ status: 'in_progress', resolution_notes: '', resolution_evidence_url: '' });
    },
    fixed: async () => {
      await expect(cell(claimRowOf(page, DOOR), 0).locator('.muted')).toHaveText(['Door drags on the floor since the monsoon', 'Resolution: Hinge re-aligned, closer adjusted']);
      expect(await claimRow(tenant, id)).toMatchObject({
        status: 'in_progress',
        resolution_notes: 'Hinge re-aligned, closer adjusted',
        resolution_evidence_url: 'https://files.example/rgb02/hinge.jpg',
      });
    },
  });
});

test('T-DB-275 · E2 Record the claim status: an unknown status', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const res = await asApi(userOf(tenant, 'admin')).post(WARRANTY_DECIDE(id), { status: 'closed' });
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'reported', closed: false });
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Say where the claim has got to.', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['status']);
    },
  });
});

test('T-DB-276 · E3 Record the claim status: notes over 4,000 characters crash', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('in_progress');
  await input(form, 'resolutionNotes').fill(padTo('Hinge ', 4001));
  await press(page, form, 'Record', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'reported', resolution_notes: '' });
});

test('T-DB-277 · E4 Record the claim status: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const res = await asApi(userOf(tenant, 'zero')).post(WARRANTY_DECIDE(id), { status: 'rejected', resolutionNotes: 'x' });
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(await claimRow(tenant, id)).toMatchObject({ status: 'rejected', closed: true, resolution_notes: 'x' });
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await claimRow(tenant, id)).toMatchObject({ status: 'reported', closed: false, resolution_notes: '' });
    },
  );
});

test('T-DB-278 · E6 A stale tab re-opens a resolved claim and wipes its resolution', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await openTab(a, project.id, 'warranty', 'Warranty');
  await openTab(b, project.id, 'warranty', 'Warranty');
  const formA = await hydrated(claimForm(a, DOOR), 'Record');
  const formB = await hydrated(claimForm(b, DOOR), 'Record');
  await input(formA, 'status').selectOption('resolved');
  await input(formA, 'resolutionNotes').fill('Door planed 2 mm; closes freely');
  await input(formA, 'resolutionEvidenceUrl').fill('https://files.example/rgb02/door-ok.jpg');
  await press(a, formA, 'Record', { settles: false });
  await expect(cell(claimRowOf(a, DOOR), 4).locator('.pill')).toHaveText('Resolved');
  await input(formB, 'status').selectOption('in_progress');
  await press(b, formB, 'Record');
  const resolution = { resolution_notes: 'Door planed 2 mm; closes freely', resolution_evidence_url: 'https://files.example/rgb02/door-ok.jpg' };
  // CF-RG-97: a stale tab re-opens a resolved claim (`decideCase` has no status or version guard)
  await bugOnPage(b, 'CF-RG-97', {
    symptom: async () => {
      await expect(successOf(formB)).toHaveText('Recorded.');
      expect(await claimRow(tenant, id)).toMatchObject({ status: 'in_progress', closed: false });
    },
    fixed: async () => {
      // B is refused (the claim is already resolved); the refusal's wording is left to the fix
      await expect(refusalOf(formB)).toBeVisible();
      expect(await claimRow(tenant, id)).toMatchObject({ status: 'resolved', closed: true });
    },
  });
  // CF-PRJ-22: B's blank notes and evidence erase A's resolution
  await bug('CF-PRJ-22', {
    symptom: async () => {
      if (isOpen('CF-RG-97')) expect(await claimRow(tenant, id)).toMatchObject({ resolution_notes: '', resolution_evidence_url: '' });
      // with CF-RG-97 fixed B never lands, so the erasure cannot be observed in this flow: A's resolution simply stays
      else expect(await claimRow(tenant, id)).toMatchObject(resolution);
    },
    fixed: async () => {
      expect(await claimRow(tenant, id)).toMatchObject(resolution);
    },
  });
});

test('T-DB-279 · E7 Record the claim status: a double click records once', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const id = await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('in_progress');
  await input(form, 'resolutionNotes').fill('Hinge re-aligned, closer adjusted');
  const { posts, answers } = await doubleClick(page, form, 'Record');
  // each POST's own answer: a second one writes the same values again, so it answers "Recorded." too
  expect(answers.filter((t) => t.includes('"Recorded."')), `${String(posts)} POST(s) sent`).toHaveLength(posts);
  expect(await claimRow(tenant, id)).toMatchObject({ status: 'in_progress', closed: false, resolution_notes: 'Hinge re-aligned, closer adjusted' });
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Recorded.');
  await expectNotThrottled(page);
});

test('T-DB-280 · E8 Record the claim status: a refusal wipes the notes link', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const form = await hydrated(claimForm(page, DOOR), 'Record');
  await input(form, 'status').selectOption('resolved');
  await input(form, 'resolutionEvidenceUrl').fill('https://files.example/rgb02/door-ok.jpg');
  await press(page, form, 'Record');
  await expectServerRefusal(form, RESOLVED_REFUSAL, 'VALIDATION_FAILED');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'resolutionEvidenceUrl')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'resolutionEvidenceUrl')).toHaveValue('https://files.example/rgb02/door-ok.jpg');
      await expect(input(form, 'status')).toHaveValue('resolved');
    },
  });
});

test('T-DB-281 · Duplicate element ids across the claim forms', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  await raiseDoor(tenant, project.id, { reportedOn: '2025-03-01', respondBy: '2025-03-10' });
  await raiseDoor(tenant, project.id, { title: 'Pantry shutter jammed', reportedOn: '2025-01-10', respondBy: '2025-01-17' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  const rows = rowsOf(page, 'Claims');
  await expect(rows).toHaveCount(2);
  // newest reported first: the door is row 1
  await expect(rows.locator('td:nth-child(3)')).toHaveText(['2025-03-01', '2025-01-10']);
  await expect(cell(rows.nth(0), 0).locator('.muted')).toHaveText(['Door drags on the floor since the monsoon']);
  const form2 = await hydrated(rows.nth(1).locator('form'), 'Record');
  await form2.locator('label', { hasText: /^Evidence$/ }).click();
  await bugOnPage(page, 'CF-PRJ-28', {
    symptom: async () => {
      await expect(input(rows.nth(0).locator('form'), 'resolutionEvidenceUrl')).toBeFocused();
    },
    fixed: async () => {
      await expect(input(form2, 'resolutionEvidenceUrl')).toBeFocused();
    },
  });
});

test('T-DB-282 · L1 Warranty claims: empty', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 0, 0 open');
  await expect(sectionOf(page, 'Claims').locator('.empty .es-h')).toHaveText('No claims');
  await expect(sectionOf(page, 'Claims').locator('.pager')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-283 · L6 Warranty claims: a new claim lands by reported date, newest first', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  await raiseDoor(tenant, project.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, project.id, 'warranty', 'Warranty');
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 1, 1 open');
  const form = await hydrated(formOf(page, 'Raise a claim'), 'Raise it');
  await input(form, 'title').fill('Pantry shutter jammed');
  await input(form, 'reportedOn').fill('2025-03-01');
  await press(page, form, 'Raise it');
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 2, 2 open');
  await expect(rowsOf(page, 'Claims').locator('td:nth-child(3)')).toHaveText(['2025-03-01', '2025-01-10']);
  await expect(cell(rowsOf(page, 'Claims').nth(0), 0)).toHaveText('Pantry shutter jammed');
  await expect(cell(rowsOf(page, 'Claims').nth(1), 0).locator('.muted')).toHaveText(['Door drags on the floor since the monsoon']);
  await page.reload();
  await expect(sectionOf(page, 'Claims').locator('h2.ct')).toHaveText('Claims — 2, 2 open');
  await expect(cell(rowsOf(page, 'Claims').nth(0), 2)).toHaveText('2025-03-01');
  await expect(sectionOf(page, 'Claims').locator('.pager .count')).toHaveText('All 2 claims');
  await expectNotThrottled(page);
});

test('T-DB-284 · L7 Warranty: an unreachable API is not "No claims"', async ({ asUser, tenant, testId }) => {
  const project = await ph(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${project.id}/warranty`);
  await expectUnreachable(page);
  await expect(page.getByText('No claims', { exact: true })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
});
