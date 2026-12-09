import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { padTo } from '../stock/_helpers';
import {
  HANDOVER,
  RECTIFY,
  actionPosts,
  asApi,
  bugOnPage,
  cell,
  crumbLabels,
  doubleClick,
  expectApiNotThrottled,
  expectCrash,
  expectNoCrash,
  expectNotThrottled,
  expectOwnBucket,
  expectServerRefusal,
  expectStamp,
  expectStateRefusal,
  istDayOf,
  expectUnreachable,
  formOf,
  h1,
  hydrated,
  input,
  itemCount,
  itemRow,
  itemRows,
  makeProject,
  open,
  openTab,
  press,
  principalId,
  projectState,
  raiseItem,
  readHandover,
  recordRows,
  rectifyItem,
  refusalOf,
  roleBug,
  roleRead,
  type HandoverWire,
  rowsOf,
  sectionOf,
  successOf,
  testAddress,
  userOf,
  wide,
} from './_helpers-c';
import { elementHydrated } from '../support/hydration';
import { stageButtons } from '../projects/_helpers';
import { freshTenant } from '../support/tenants';

/**
 * T-DB-228…261: Handover (snags), `/projects/{id}/handover`. Plan deviations are written once in `_helpers-c.ts`.
 *
 * - T-DB-240, T-DB-249, T-DB-252: "Recorded…" and "Handed over. …" are the answers of forms the page then replaces (the
 *   row's Mark it fixed form, the Hand it over section), so the message unmounts with them: CF-RG-23's mechanism. Each is
 *   asserted straight after the new state is on screen. T-DB-245 and T-DB-256 have no notice to count for the same reason:
 *   they read each POST's own answer (the action's response text) instead.
 * - T-DB-252 runs as `admin`, not the plan's `site`: the flow is not about a role (brief rule 27).
 * - T-DB-250 and T-DB-251: the Overview's stage buttons are T-PROJ's own (`stageButtons`, projects/_helpers.ts).
 */

test.describe.configure({ mode: 'default' });

const PHOTO = 'https://files.example/rgb01/door.jpg';
const PHOTO_FIXED = 'https://files.example/rgb01/door-fixed.jpg';
const REFUSED_CRITICAL = (n: number): string =>
  `${String(n)} critical item${n === 1 ? '' : 's'} still open. Rectify them before the project is presented for handover.`;

const punchRow = (page: import('@playwright/test').Page, text: string): import('@playwright/test').Locator => rowsOf(page, 'Punch list', text);
const blockingNotice = (page: import('@playwright/test').Page): import('@playwright/test').Locator => page.locator('main .notice.refused');

test('T-DB-228 · Handover with nothing raised', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await expectOwnBucket(testAddress());
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  expect(await crumbLabels(page)).toEqual([p1.code, 'Close']);
  await expect(sectionOf(page, 'Punch list')).toBeVisible();
  await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 0, 0 open');
  await expect(sectionOf(page, 'Punch list').locator('.empty .es-h')).toHaveText('Nothing raised');
  await expect(sectionOf(page, 'Punch list').locator('table')).toHaveCount(0);
  const raise = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await expect(raise).toBeVisible();
  const hand = formOf(page, 'Hand it over');
  await expect(hand.getByRole('button', { name: 'Hand it over', exact: true })).toBeVisible();
  await expect(hand.locator('.hint')).toHaveText('Nothing critical is open, so this can be recorded.');
  await expect(page.locator('main .notice.warn .t')).toHaveText('There is no handover pack to download');
  await expect(blockingNotice(page)).toHaveCount(0);
  const wire = await readHandover(asApi(userOf(tenant, 'admin')), p1.id);
  expect(wire).toEqual({ items: [], record: null, blocking: 0 });
  await expectNotThrottled(page);
});

test('T-DB-229 · Handover for roles holding `projects`, and for zero-role', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await raiseItem(admin, p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil', roomLabel: 'Boardroom' });
  await raiseItem(admin, p1.id, { kind: 'defect', severity: 'minor', description: 'Scratch on reception desk edge', roomLabel: 'Reception' });
  for (const role of ['site', 'engineer'] as const) {
    const page = await asUser(userOf(tenant, role));
    await openTab(page, p1.id, 'handover', 'Handover');
    await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 2, 2 open');
    await expect(punchRow(page, 'Glass door floor spring leaking oil')).toHaveCount(1);
    await expect(punchRow(page, 'Scratch on reception desk edge')).toHaveCount(1);
    await expectNotThrottled(page);
  }
  const zero = userOf(tenant, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await page.goto(`/projects/${p1.id}/handover`);
  const res = await asApi(zero).get<HandoverWire>(HANDOVER(p1.id));
  await roleRead(
    page,
    res,
    {
      body: (body) => {
        const wire = body as HandoverWire;
        expect(wire.record).toBeNull();
        expect(wire.blocking).toBe(1);
        expect(wire.items.map((i) => i.description).sort()).toEqual(['Glass door floor spring leaking oil', 'Scratch on reception desk edge']);
      },
      drawn: async () => {
        await expect(h1(page)).toHaveText('Handover');
        await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 2, 2 open');
        await expect(page.getByRole('button', { name: 'Hand it over', exact: true })).toBeVisible();
      },
    },
    ['Glass door floor spring leaking oil', 'Scratch on reception desk edge'],
  );
});

test('T-DB-230 · No handover pack exists to download (declared absence)', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await press(page, form, 'Hand it over', { settles: false });
  await expect(sectionOf(page, 'Handed over')).toBeVisible();
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(sectionOf(page, 'Handed over').locator('dd').nth(1)).toHaveText('0 of 0 rectified, 0 left open');
    await expect(page.locator('main .notice.warn .t')).toHaveText('There is no handover pack to download');
    await expect(page.locator('main a[href*="handover-pack"]')).toHaveCount(0);
    await expect(page.locator('main a[download]')).toHaveCount(0);
    await expect(page.locator('main').getByRole('link', { name: /pack|pdf|download/i })).toHaveCount(0);
    await expect(page.locator('main').getByRole('link')).toHaveCount(await page.locator('main header.pgh a').count());
  }
  expect((await recordRows(tenant, p1.id)).length).toBe(1);
  await expectNotThrottled(page);
});

test('T-DB-231 · Raise a critical item and the handover is blocked', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'roomLabel').fill('Boardroom');
  await input(form, 'kind').selectOption('snag');
  await input(form, 'severity').selectOption('critical');
  await input(form, 'assignedTo').fill('Sai Interiors');
  await input(form, 'description').fill('Glass door floor spring leaking oil');
  await input(form, 'beforePhotoUrl').fill(PHOTO);
  await press(page, form, 'Raise it');
  await expect(successOf(form)).toHaveText('Raised. The handover is blocked until this is rectified.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(blockingNotice(page).locator('strong')).toHaveText('1 critical item still open.');
    await expect(blockingNotice(page).locator('p')).toHaveText(
      '1 critical item still open. The handover is refused until they are rectified. Minor and major items can be left open, and are recorded as open.',
    );
    const row = punchRow(page, 'Glass door floor spring leaking oil');
    await expect(row).toHaveCount(1);
    await expect(cell(row, 0)).toHaveText('Boardroom');
    await expect(cell(row, 2).locator('.pill')).toHaveText('critical');
    await expect(cell(row, 3)).toHaveText('Sai Interiors');
    await expect(cell(row, 4).locator('.pill')).toHaveText('open');
    await expect(row.getByRole('button', { name: 'Mark it fixed', exact: true })).toBeVisible();
    await expect(formOf(page, 'Hand it over').locator('.hint')).toHaveText('1 critical item still open. This will be refused.');
  }
  const rows = await itemRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    kind: 'snag',
    severity: 'critical',
    status: 'open',
    room_label: 'Boardroom',
    assigned_to: 'Sai Interiors',
    before_photo_url: PHOTO,
    description: 'Glass door floor spring leaking oil',
    raised_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  await expectNotThrottled(page);
});

test('T-DB-232 · Raise a minor item', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'kind').selectOption('defect');
  await input(form, 'severity').selectOption('minor');
  await input(form, 'description').fill('Scratch on reception desk edge');
  await press(page, form, 'Raise it');
  await expect(successOf(form)).toHaveText('Raised.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(blockingNotice(page)).toHaveCount(0);
    await expect(cell(punchRow(page, 'Scratch on reception desk edge'), 2).locator('.pill')).toHaveText('minor');
  }
  const rows = await itemRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: 'defect', severity: 'minor', status: 'open', room_label: '', assigned_to: '', before_photo_url: '' });
  await expectNotThrottled(page);
});

test('T-DB-233 · E1 Raise an item: no severity (nothing is assumed) or no description', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  const posts = actionPosts(page);
  // no default severity exists: the select opens on its empty "Choose…" option
  await expect(input(form, 'severity')).toHaveValue('');
  await expect(input(form, 'severity').locator('option:checked')).toHaveText('Choose…');
  await input(form, 'description').fill('Loose skirting in cabin 2');
  await form.getByRole('button', { name: 'Raise it', exact: true }).click();
  expect(await input(form, 'severity').evaluate((el) => (el as HTMLSelectElement).validity.valueMissing)).toBe(true);
  // then a severity and no description
  await input(form, 'description').fill('');
  await input(form, 'severity').selectOption('minor');
  await form.getByRole('button', { name: 'Raise it', exact: true }).click();
  expect(await input(form, 'description').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  expect(await itemCount(tenant, p1.id)).toBe(0);
  await expectNotThrottled(page);
});

test('T-DB-234 · E2 Raise an item: an unknown kind or severity', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'admin')).post(`${HANDOVER(p1.id)}/items`, { kind: 'punch', severity: 'high', description: 'x' });
  expect(await itemCount(tenant, p1.id)).toBe(0);
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  await bug('CF-RG-80', {
    symptom: async () => {
      // today: the first issue's message only, no `details` (design-build.ts:123-127)
      expect(res.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Invalid option: expected one of "snag"|"defect"|"incomplete"', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['kind', 'severity']);
    },
  });
});

test('T-DB-235 · E3 Raise an item: a description over 2,000 characters crashes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'severity').selectOption('minor');
  await input(form, 'description').fill(padTo('Door ', 2001));
  await press(page, form, 'Raise it', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      // the fix's wording is unknown: a refusal beside the form, no crash page
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await itemCount(tenant, p1.id)).toBe(0);
});

test('T-DB-236 · E4 Raise an item: zero-role, and a role without `projects`', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const before = await itemCount(tenant, p1.id);
  const zero = await asApi(userOf(tenant, 'zero')).post(`${HANDOVER(p1.id)}/items`, { kind: 'snag', severity: 'minor', description: 'Zero-role snag' });
  const designer = await asApi(userOf(tenant, 'designer')).post(`${HANDOVER(p1.id)}/items`, { kind: 'snag', severity: 'minor', description: 'Designer snag' });
  await roleBug(
    null,
    async () => {
      expect(zero.status).toBe(201);
      expect(zero.body).toEqual({ id: expect.any(String) });
      expect(designer.status).toBe(201);
      expect(designer.body).toEqual({ id: expect.any(String) });
      expect(await itemCount(tenant, p1.id)).toBe(before + 2);
    },
    async () => {
      expect(zero.status).toBe(403);
      expect(designer.status).toBe(403);
      expect((zero.body as { code?: string }).code).toBe('FORBIDDEN');
      expect((designer.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await itemCount(tenant, p1.id)).toBe(before);
    },
  );
});

test('T-DB-237 · E7 Raise an item: a double click raises one', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'severity').selectOption('minor');
  await input(form, 'description').fill('Paint touch-up in the lobby');
  const { posts } = await doubleClick(page, form, 'Raise it');
  // a second POST would write a second row: the count says which happened
  expect(await itemCount(tenant, p1.id), `${String(posts)} POST(s) sent`).toBe(1);
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Raised.');
  await page.reload();
  await expect(punchRow(page, 'Paint touch-up in the lobby')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-DB-238 · E8 Raise an item: a refusal wipes it', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin']);
  const p1 = await makeProject(own, 'T-DB-238');
  const admin = asApi(userOf(own, 'admin'));
  const page = await asUser(userOf(own, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  // the module is switched off after the page loaded
  expect((await admin.put('/api/v1/settings/modules/handover', { enabled: false })).status).toBe(200);
  await input(form, 'roomLabel').fill('Boardroom');
  await input(form, 'kind').selectOption('defect');
  await input(form, 'severity').selectOption('major');
  await input(form, 'assignedTo').fill('Sai Interiors');
  await input(form, 'description').fill('Glass door floor spring leaking oil');
  await input(form, 'beforePhotoUrl').fill(PHOTO);
  await press(page, form, 'Raise it');
  await expectServerRefusal(form, 'no such route', 'NOT_FOUND');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      for (const name of ['roomLabel', 'assignedTo', 'description', 'beforePhotoUrl']) await expect(input(form, name)).toHaveValue('');
      await expect(input(form, 'kind')).toHaveValue('snag');
      await expect(input(form, 'severity')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'roomLabel')).toHaveValue('Boardroom');
      await expect(input(form, 'kind')).toHaveValue('defect');
      await expect(input(form, 'severity')).toHaveValue('major');
      await expect(input(form, 'assignedTo')).toHaveValue('Sai Interiors');
      await expect(input(form, 'description')).toHaveValue('Glass door floor spring leaking oil');
      await expect(input(form, 'beforePhotoUrl')).toHaveValue(PHOTO);
    },
  });
  expect(await itemCount(own, p1.id)).toBe(0);
});

test('T-DB-239 · Snags can still be raised on a handed-over project, as the banner says', async ({ asUser, tenant, testId }) => {
  const ph = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, ph.id, 'handover', 'Handover');
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'kind').selectOption('snag');
  await input(form, 'severity').selectOption('minor');
  await input(form, 'description').fill('Loose skirting in cabin 2');
  await press(page, form, 'Raise it');
  await expect(successOf(form)).toHaveText('Raised.');
  await page.reload();
  await expect(punchRow(page, 'Loose skirting in cabin 2')).toHaveCount(1);
  const rows = await itemRows(tenant, ph.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ description: 'Loose skirting in cabin 2', severity: 'minor', status: 'open' });
  expect(await projectState(tenant, ph.id)).toBe('handed_over');
  await expectNotThrottled(page);
});

test('T-DB-240 · Mark it fixed, with a photograph', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await raiseItem(admin, p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil', roomLabel: 'Boardroom', beforePhotoUrl: PHOTO });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const row = punchRow(page, 'Glass door floor spring leaking oil');
  const form = await hydrated(row.locator('form'), 'Mark it fixed');
  await input(form, 'afterPhotoUrl').fill(PHOTO_FIXED);
  await input(form, 'notes').fill('Floor spring replaced (Dorma BTS 75)');
  await press(page, form, 'Mark it fixed', { settles: false });
  const stored = await itemRow(tenant, id);
  expect(stored).toMatchObject({
    status: 'rectified',
    after_photo_url: PHOTO_FIXED,
    notes: 'Floor spring replaced (Dorma BTS 75)',
    has_rectified_at: true,
    verified_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(cell(row, 4).locator('.pill')).toHaveText('rectified');
    await expectStamp(page, cell(row, 4).locator('.muted'), String(stored['rectified_at']), await istDayOf(tenant, 'handover_items', 'rectified_at', id));
    await expect(cell(row, 1).locator('.muted')).toHaveText('Floor spring replaced (Dorma BTS 75)');
    await expect(row.locator('form')).toHaveCount(0);
    await expect(blockingNotice(page)).toHaveCount(0);
    await expect(formOf(page, 'Hand it over').locator('.hint')).toHaveText('Nothing critical is open, so this can be recorded.');
    if (!reloaded) {
      // the row's form took its message with it (CF-RG-23's mechanism)
      await bugOnPage(page, 'CF-RG-23', {
        symptom: async () => {
          await expect(page.getByText('Recorded, with the photograph and who verified it.', { exact: true })).toHaveCount(0);
        },
        fixed: async () => {
          await expect(page.getByText('Recorded, with the photograph and who verified it.', { exact: true })).toHaveCount(1);
        },
      });
    }
  }
  await expectNotThrottled(page);
});

test('T-DB-241 · E1 Mark it fixed: no photograph', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await raiseItem(admin, p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(punchRow(page, 'Cracked tile at the pantry sink').locator('form'), 'Mark it fixed');
  const posts = actionPosts(page);
  await form.getByRole('button', { name: 'Mark it fixed', exact: true }).click();
  expect(await input(form, 'afterPhotoUrl').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  const res = await admin.post(RECTIFY(id), { afterPhotoUrl: ' ' });
  expect(res.status).toBe(400);
  expect(res.body).toEqual({
    code: 'VALIDATION_FAILED',
    message: 'Rectifying an item needs a photograph of the finished work. A tick is not evidence.',
    requestId: expect.any(String),
  });
  expect(await itemRow(tenant, id)).toMatchObject({ status: 'open', after_photo_url: '', has_rectified_at: false, verified_by: null });
  await expectNotThrottled(page);
});

test('T-DB-242 · E3 Mark it fixed: a URL over 2,000 characters crashes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await raiseItem(admin, p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(punchRow(page, 'Cracked tile at the pantry sink').locator('form'), 'Mark it fixed');
  await input(form, 'afterPhotoUrl').fill(padTo('https://files.example/', 2001));
  await press(page, form, 'Mark it fixed', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await itemRow(tenant, id)).toMatchObject({ status: 'open', after_photo_url: '' });
});

test('T-DB-243 · E4 Mark it fixed: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const id = await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const res = await asApi(userOf(tenant, 'zero')).post(RECTIFY(id), { afterPhotoUrl: PHOTO_FIXED });
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(await itemRow(tenant, id)).toMatchObject({ status: 'rectified', after_photo_url: PHOTO_FIXED });
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await itemRow(tenant, id)).toMatchObject({ status: 'open', after_photo_url: '' });
    },
  );
});

/** Two tabs on one open item: A marks it fixed, B (stale) tries with another photograph. Returns what B saw. */
async function staleRectify(
  browserPages: { a: import('@playwright/test').Page; b: import('@playwright/test').Page },
  projectId: string,
  description: string,
): Promise<import('@playwright/test').Locator> {
  const { a, b } = browserPages;
  await openTab(a, projectId, 'handover', 'Handover');
  await openTab(b, projectId, 'handover', 'Handover');
  const formA = await hydrated(punchRow(a, description).locator('form'), 'Mark it fixed');
  const formB = await hydrated(punchRow(b, description).locator('form'), 'Mark it fixed');
  await input(formA, 'afterPhotoUrl').fill('https://files.example/rgb01/by-a.jpg');
  await press(a, formA, 'Mark it fixed', { settles: false });
  await expect(cell(punchRow(a, description), 4).locator('.pill')).toHaveText('rectified');
  await input(formB, 'afterPhotoUrl').fill('https://files.example/rgb01/by-b.jpg');
  await input(formB, 'notes').fill('Second opinion');
  await press(b, formB, 'Mark it fixed');
  return formB;
}

test('T-DB-244 · E6 Mark it fixed from a stale tab', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const id = await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  const formB = await staleRectify({ a, b }, p1.id, 'Cracked tile at the pantry sink');
  await expectStateRefusal(b, formB, 'That item is already rectified.');
  // A's photograph and note are kept
  expect(await itemRow(tenant, id)).toMatchObject({ status: 'rectified', after_photo_url: 'https://files.example/rgb01/by-a.jpg', notes: '' });
  await expectNotThrottled(a);
  await expectNotThrottled(b);
});

test('T-DB-245 · E7 Mark it fixed: a double click records once', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const id = await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(punchRow(page, 'Cracked tile at the pantry sink').locator('form'), 'Mark it fixed');
  await input(form, 'afterPhotoUrl').fill(PHOTO_FIXED);
  const { posts, answers } = await doubleClick(page, form, 'Mark it fixed');
  await expect(cell(punchRow(page, 'Cracked tile at the pantry sink'), 4).locator('.pill')).toHaveText('rectified');
  // each POST's own answer: one recorded it; a second, if the browser sent one, was refused (CF-RG-85 answers it 400)
  expect(answers.filter((t) => t.includes('Recorded, with the photograph and who verified it.')), `${String(posts)} POST(s) sent`).toHaveLength(1);
  const refused = answers.filter((t) => t.includes('That item is already rectified.'));
  expect(refused).toHaveLength(posts - 1);
  for (const text of refused) expect(text).toContain(isOpen('CF-RG-85') ? '(VALIDATION_FAILED, request ' : '(CONFLICT, request ');
  const stored = await itemRow(tenant, id);
  expect(stored).toMatchObject({ status: 'rectified', after_photo_url: PHOTO_FIXED, has_rectified_at: true });
  // the stamp of the one record, unmoved by the refused repeat
  await page.reload();
  await expectStamp(page, cell(punchRow(page, 'Cracked tile at the pantry sink'), 4).locator('.muted'), String(stored['rectified_at']), await istDayOf(tenant, 'handover_items', 'rectified_at', id));
  expect((await itemRow(tenant, id))['rectified_at']).toBe(stored['rectified_at']);
  await expectNotThrottled(page);
});

test('T-DB-246 · E8 Mark it fixed: a refusal wipes the photograph link', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink' });
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  const formB = await staleRectify({ a, b }, p1.id, 'Cracked tile at the pantry sink');
  await expectStateRefusal(b, formB, 'That item is already rectified.');
  await bugOnPage(b, 'CF-PRJ-13', {
    symptom: async () => {
      await expect(input(formB, 'afterPhotoUrl')).toHaveValue('');
      await expect(input(formB, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(formB, 'afterPhotoUrl')).toHaveValue('https://files.example/rgb01/by-b.jpg');
      await expect(input(formB, 'notes')).toHaveValue('Second opinion');
    },
  });
});

test('T-DB-247 · Duplicate element ids across the rectify forms', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await raiseItem(admin, p1.id, { severity: 'major', description: 'Cracked tile at the pantry sink', roomLabel: 'Pantry' });
  await raiseItem(admin, p1.id, { severity: 'major', description: 'Door closer loose at the cabin', roomLabel: 'Quiet room' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const rows = rowsOf(page, 'Punch list');
  await expect(rows).toHaveCount(2);
  // fixed order within one severity: by room, so "Pantry" is row 1
  await expect(cell(rows.nth(0), 0)).toHaveText('Pantry');
  const form2 = await hydrated(rows.nth(1).locator('form'), 'Mark it fixed');
  await form2.locator('label', { hasText: /^What was done$/ }).click();
  await bugOnPage(page, 'CF-PRJ-28', {
    symptom: async () => {
      await expect(input(rows.nth(0).locator('form'), 'notes')).toBeFocused();
    },
    fixed: async () => {
      await expect(input(form2, 'notes')).toBeFocused();
    },
  });
});

test('T-DB-248 · Hand it over is refused while a critical item is open', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await input(form, 'notes').fill('Walkthrough with Mr. Anand Rao');
  await press(page, form, 'Hand it over');
  await expectStateRefusal(page, form, REFUSED_CRITICAL(1));
  expect(await recordRows(tenant, p1.id)).toEqual([]);
  await page.reload();
  await expect(sectionOf(page, 'Handed over')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-249 · Hand it over records the counts as they stood', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const critical = await raiseItem(admin, p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil' });
  await raiseItem(admin, p1.id, { kind: 'defect', severity: 'minor', description: 'Scratch on reception desk edge' });
  await rectifyItem(admin, critical, PHOTO_FIXED);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await input(form, 'notes').fill('Walkthrough with Mr. Anand Rao');
  await press(page, form, 'Hand it over', { settles: false });
  const records = await recordRows(tenant, p1.id);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    total_items: 2,
    rectified_items: 1,
    open_minor: 1,
    notes: 'Walkthrough with Mr. Anand Rao',
    issued_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const done = sectionOf(page, 'Handed over');
    await expect(done.locator('dt')).toHaveText(['When', 'Items at the time']);
    await expectStamp(page, done.locator('dd').nth(0), String(records[0]?.['issued_at']), await istDayOf(tenant, 'handover_records', 'issued_at', String(records[0]?.['id'])));
    await expect(done.locator('dd').nth(1)).toHaveText('1 of 2 rectified, 1 left open');
    await expect(done.locator('.card-b > p').first()).toHaveText('Walkthrough with Mr. Anand Rao');
    await expect(done.locator('p.hint')).toHaveText(
      'Those counts are what was true on the day. Items closed since have not changed them — a handover that rewrites itself afterwards is not a record of anything.',
    );
    await expect(sectionOf(page, 'Hand it over')).toHaveCount(0);
    if (!reloaded) {
      // the section that held the message is gone (CF-RG-23's mechanism)
      await bugOnPage(page, 'CF-RG-23', {
        symptom: async () => {
          await expect(page.getByText('Handed over. 1 of 2 items rectified, recorded as it stood.', { exact: true })).toHaveCount(0);
        },
        fixed: async () => {
          await expect(page.getByText('Handed over. 1 of 2 items rectified, recorded as it stood.', { exact: true })).toHaveCount(1);
        },
      });
    }
  }
  await expectNotThrottled(page);
});

test('T-DB-250 · Hand it over does not hand the project over', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await press(page, form, 'Hand it over', { settles: false });
  await expect(sectionOf(page, 'Handed over')).toBeVisible();
  await open(page, `/projects/${p1.id}`);
  await expectNotThrottled(page);
  expect((await recordRows(tenant, p1.id)).length).toBe(1);
  await bug('CF-PRJ-06', {
    symptom: async () => {
      expect(await projectState(tenant, p1.id)).toBe('in_progress');
      await expect(page.locator('main header.pgh p.ps')).toHaveText(/ On site since \d{4}-\d{2}-\d{2}\. ?$/);
      await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(0);
      // the Overview still offers the move; once RPT-D-22 is fixed the offer is its concern, so only Close project is read
      if (isOpen('RPT-D-22')) await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
      else await expect(stageButtons(page).filter({ hasText: /^Close project$/ })).toHaveCount(1);
    },
    fixed: async () => {
      expect(await projectState(tenant, p1.id)).toBe('handed_over');
      await expect(page.locator('main header.pgh p.ps')).toHaveText(/ Handed over on \d{4}-\d{2}-\d{2}\. ?$/);
      await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
      await expect(stageButtons(page)).toHaveText(['Close project']);
    },
  });
});

test('T-DB-251 · The state route hands a project over with no handover record and open critical snags', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p2 = await makeProject(tenant, testId, { suffix: 'P2' });
  await raiseItem(asApi(userOf(tenant, 'admin')), p2.id, { severity: 'critical', description: 'Glass door floor spring leaking oil' });
  const page = await asUser(userOf(tenant, 'admin'));
  await wide(page);
  await open(page, `/projects/${p2.id}`);
  const move = stageButtons(page).filter({ hasText: /^Mark handed over$/ });
  // a stage move's form carries no idempotency key (`ActionButton`): React owning the button is what says it can be pressed
  await elementHydrated(stageButtons(page).first());
  // the click is the test while RPT-D-22 is open; once it is fixed the move is not offered, or pressing it is refused
  const offered = (await move.count()) === 1;
  if (isOpen('RPT-D-22')) expect(offered).toBe(true);
  if (offered) {
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
    await move.click();
    await answered;
  }
  await expectNotThrottled(page);
  const state = await projectState(tenant, p2.id);
  const refusals = await page.locator('main [role="alert"]').count();
  await page.goto(`/projects/${p2.id}/handover`);
  await expect(h1(page)).toHaveText('Handover');
  await bug(['RPT-D-22', 'CF-PRJ-06'], {
    symptom: async () => {
      if (isOpen('RPT-D-22')) {
        // the state route moved it: no handover record, an open critical item
        expect(state).toBe('handed_over');
        expect(await recordRows(tenant, p2.id)).toEqual([]);
        expect((await itemRows(tenant, p2.id)).filter((i) => i['severity'] === 'critical' && i['status'] === 'open')).toHaveLength(1);
        await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
        // the reverse of CF-PRJ-06: the project is handed over and Handover still offers "Hand it over"
        if (isOpen('CF-PRJ-06')) {
          await expect(page.getByRole('button', { name: 'Hand it over', exact: true })).toBeVisible();
          await expect(formOf(page, 'Hand it over').locator('.hint')).toHaveText('1 critical item still open. This will be refused.');
        }
      } else {
        // RPT-D-22 is fixed, so the move cannot happen without a record and CF-PRJ-06's reverse half (a handed-over project
        // that still offers "Hand it over") has nothing to be observed on: that branch is unobserved by construction
        expect(state).toBe('in_progress');
      }
    },
    fixed: async () => {
      // the move is refused until a handover is recorded through Handover: not offered, or refused when pressed
      expect(state).toBe('in_progress');
      expect(await recordRows(tenant, p2.id)).toEqual([]);
      // exactly one refusal drawn when the move was offered and pressed
      if (offered) expect(refusals).toBe(1);
    },
  });
});

test('T-DB-252 · Flow: raise a critical snag, fix it, hand over', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = userOf(tenant, 'admin');
  const page = await asUser(admin);
  await openTab(page, p1.id, 'handover', 'Handover');
  const raise = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(raise, 'kind').selectOption('snag');
  await input(raise, 'severity').selectOption('critical');
  await input(raise, 'description').fill('Glass door floor spring leaking oil');
  await press(page, raise, 'Raise it');
  await expect(successOf(raise)).toHaveText('Raised. The handover is blocked until this is rectified.');
  const hand = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await press(page, hand, 'Hand it over');
  await expectStateRefusal(page, hand, REFUSED_CRITICAL(1));
  expect(await recordRows(tenant, p1.id)).toEqual([]);
  const row = punchRow(page, 'Glass door floor spring leaking oil');
  const fix = await hydrated(row.locator('form'), 'Mark it fixed');
  await input(fix, 'afterPhotoUrl').fill(PHOTO_FIXED);
  await press(page, fix, 'Mark it fixed', { settles: false });
  await expect(cell(row, 4).locator('.pill')).toHaveText('rectified');
  const hand2 = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await press(page, hand2, 'Hand it over', { settles: false });
  await expect(sectionOf(page, 'Handed over')).toBeVisible();
  await expect(sectionOf(page, 'Handed over').locator('dd').nth(1)).toHaveText('1 of 1 rectified, 0 left open');
  // the answer, on the page it was given on and before a reload: an answer whose form has gone is said once, there (CF-RG-23),
  // and is page state, so a reload never draws it (this asserted it after the reload, where no fix could pass)
  await bugOnPage(page, 'CF-RG-23', {
    symptom: async () => {
      await expect(page.getByText('Handed over. 1 of 1 items rectified, recorded as it stood.', { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText('Handed over. 1 of 1 items rectified, recorded as it stood.', { exact: true })).toHaveCount(1);
    },
  });
  await page.reload();
  await expect(sectionOf(page, 'Handed over').locator('dd').nth(1)).toHaveText('1 of 1 rectified, 0 left open');
  const records = await recordRows(tenant, p1.id);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ total_items: 1, rectified_items: 1, open_minor: 0, issued_by: await principalId(tenant, admin) });
});

test('T-DB-253 · E3 Hand it over: notes over 4,000 characters crash', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await input(form, 'notes').fill(padTo('Walkthrough ', 4001));
  await press(page, form, 'Hand it over', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await recordRows(tenant, p1.id)).toEqual([]);
});

test('T-DB-254 · E4 Hand it over: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'zero')).post(`${HANDOVER(p1.id)}/issue`, {});
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ id: expect.any(String), totalItems: 0, rectifiedItems: 0, openMinor: 0, notes: '', issuedAt: expect.any(String) });
      expect(await recordRows(tenant, p1.id)).toHaveLength(1);
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await recordRows(tenant, p1.id)).toEqual([]);
    },
  );
});

test('T-DB-255 · E6 Hand it over from a stale tab', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await openTab(a, p1.id, 'handover', 'Handover');
  await openTab(b, p1.id, 'handover', 'Handover');
  const formA = await hydrated(formOf(a, 'Hand it over'), 'Hand it over');
  const formB = await hydrated(formOf(b, 'Hand it over'), 'Hand it over');
  await press(a, formA, 'Hand it over', { settles: false });
  await expect(sectionOf(a, 'Handed over')).toBeVisible();
  await press(b, formB, 'Hand it over');
  await expectStateRefusal(b, formB, 'This project has already been handed over.');
  expect(await recordRows(tenant, p1.id)).toHaveLength(1);
  await expectNotThrottled(a);
  await expectNotThrottled(b);
});

test('T-DB-256 · E7 Hand it over: a double click records once', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  const { posts, answers } = await doubleClick(page, form, 'Hand it over');
  await expect(sectionOf(page, 'Handed over')).toBeVisible();
  // each POST's own answer: one recorded it; a second, if the browser sent one, was refused (CF-RG-85 answers it 400)
  expect(answers.filter((t) => t.includes('Handed over. 0 of 0 items rectified, recorded as it stood.')), `${String(posts)} POST(s) sent`).toHaveLength(1);
  const refused = answers.filter((t) => t.includes('This project has already been handed over.'));
  expect(refused).toHaveLength(posts - 1);
  for (const text of refused) expect(text).toContain(isOpen('CF-RG-85') ? '(VALIDATION_FAILED, request ' : '(CONFLICT, request ');
  // the table holds one record per project
  expect(await recordRows(tenant, p1.id)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-DB-257 · E8 Hand it over: a refusal wipes the notes', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const form = await hydrated(formOf(page, 'Hand it over'), 'Hand it over');
  await input(form, 'notes').fill('Walkthrough with Mr. Anand Rao');
  await press(page, form, 'Hand it over');
  await expectStateRefusal(page, form, REFUSED_CRITICAL(1));
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'notes')).toHaveValue('Walkthrough with Mr. Anand Rao');
    },
  });
});

test('T-DB-258 · L1 Punch list: empty', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 0, 0 open');
  await expect(sectionOf(page, 'Punch list').locator('.empty .es-h')).toHaveText('Nothing raised');
  await expect(sectionOf(page, 'Punch list').locator('.pager')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-259 · L4 Punch list: fixed order, critical first, then room', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await raiseItem(admin, p1.id, { severity: 'minor', description: 'Paint touch-up', roomLabel: 'Pantry' });
  await raiseItem(admin, p1.id, { severity: 'critical', description: 'Glass door floor spring leaking oil', roomLabel: 'Boardroom' });
  await raiseItem(admin, p1.id, { severity: 'major', description: 'Cracked tile', roomLabel: 'Cabin 1' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  const rows = rowsOf(page, 'Punch list');
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('td:nth-child(1)')).toHaveText(['Boardroom', 'Cabin 1', 'Pantry']);
  await expect(rows.locator('td:nth-child(3) .pill')).toHaveText(['critical', 'major', 'minor']);
  await expect(sectionOf(page, 'Punch list').locator('.pager .count')).toHaveText('All 3 items');
  await expectNotThrottled(page);
});

test('T-DB-260 · L6 Punch list: a new item joins in severity order, and the counts update', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseItem(asApi(userOf(tenant, 'admin')), p1.id, { kind: 'defect', severity: 'minor', description: 'Scratch on reception desk edge', roomLabel: 'Reception' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'handover', 'Handover');
  await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 1, 1 open');
  const form = await hydrated(formOf(page, 'Raise an item'), 'Raise it');
  await input(form, 'roomLabel').fill('Boardroom');
  await input(form, 'severity').selectOption('critical');
  await input(form, 'description').fill('Glass door floor spring leaking oil');
  await press(page, form, 'Raise it');
  await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 2, 2 open');
  await expect(cell(rowsOf(page, 'Punch list').nth(0), 1)).toHaveText('Glass door floor spring leaking oil');
  await expect(cell(rowsOf(page, 'Punch list').nth(1), 1)).toHaveText('Scratch on reception desk edge');
  await page.reload();
  await expect(sectionOf(page, 'Punch list').locator('h2.ct')).toHaveText('Punch list — 2, 2 open');
  await expect(cell(rowsOf(page, 'Punch list').nth(0), 2).locator('.pill')).toHaveText('critical');
  await expectNotThrottled(page);
});

test('T-DB-261 · L7 Handover: an unreachable API is not "Nothing raised"', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${p1.id}/handover`);
  await expectUnreachable(page);
  await expect(page.getByText('Nothing raised')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Hand it over', exact: true })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
});
