import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { isoDate, todayIST } from '../support/ids';
import { asApi, makeProject, open, testAddress, userOf } from '../orders/_helpers';
import { expectOwnBucket } from '../security/_helpers-b';
import { bug, isOpen } from '../support/known-bugs';
import { makeSelection } from '../design-build/_helpers-b';
import { dmy, expectDateRefused, expectNotThrottled, pressAndSee, typeDate, type Seen } from './_helpers-b2';

/**
 * T-NFR-186, -244, -245, -248 and -249: the design-build forms' price and dates (Project › Selections, Timesheets, Warranty,
 * Client actions, Milestones).
 *
 * - **Role.** Every row runs as `director`; the proposed selection the Client actions list needs is made by `admin` through
 *   the API (`makeSelection` of the design-build helpers).
 * - **D-13 rows (244, 245, 248).** A date after today is refused, naming the field, and nothing is stored. A contract-side
 *   rule is thrown by the web client before it sends, so a crash is accepted only while CF-PRJ-12 is open; while CF-PRJ-18 or
 *   CF-RG-80 (design-build refusals name no field) is open only the refusal's shape and the code are asserted.
 * - **Selections.** The stored price is `projects.room_selections.unit_price_paise` (the plan names it `price`).
 */

const DB = '/api/v1/design-build';

async function form(page: Page, path: string, button: string): Promise<Locator> {
  await open(page, path);
  const f = page.locator('main form').filter({ has: page.getByRole('button', { name: button, exact: true }) });
  await expect(f).toBeVisible();
  await formHydrated(f.getByRole('button', { name: button, exact: true }));
  return f;
}

const press = (page: Page, f: Locator, button: string): Promise<Seen> => pressAndSee(page, f, f.getByRole('button', { name: button, exact: true }));

test('T-NFR-186 · Selections › Price: three decimals', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  // the one probe that a test's own rate-limit address is charged, so every call below it is filed under that address
  await expectOwnBucket(testAddress());
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const f = await form(page, `/projects/${prj.id}/selections`, 'Propose it');
  await f.locator('[name="itemName"]').fill('Task chair, mesh back');
  await f.locator('[name="unitPrice"]').fill('1000.555');
  const seen = await press(page, f, 'Propose it');
  await expectNotThrottled(page);
  expect(seen.crashed).toBe(false);
  expect(seen.success).toBeNull();
  const rows = await db.many(`SELECT unit_price_paise::text AS price FROM projects.room_selections WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, prj.id]);
  expect(rows, 'nothing is stored').toEqual([]);
  // `addSelection` words every parser refusal as one sentence (selections/actions.ts:18-24), dropping the parser's own
  // "has more precision than this field holds (2 decimal places)"
  await bug('CF-RG-102', {
    symptom: async () => {
      expect(seen.refusal).toBe('A unit price is an amount in rupees.');
    },
    fixed: async () => {
      // the reason comes back: not the catch-all sentence, and the field named; D-16's plain-words fix may drop the count
      expect(seen.refusal ?? '').not.toBe('A unit price is an amount in rupees.');
      expect(seen.refusal ?? '').toMatch(/unit price/i);
      if (isOpen('D-16')) expect(seen.refusal ?? '').toContain('2 decimal places');
    },
  });
});

interface Row {
  readonly seen: Seen;
  readonly stored: Array<Record<string, unknown>>;
}

async function dateRow(
  page: Page,
  path: string,
  button: string,
  fill: (f: Locator) => Promise<void>,
  rows: () => Promise<Array<Record<string, unknown>>>,
  written = false,
): Promise<Row> {
  const f = await form(page, path, button);
  await fill(f);
  // a success that takes the item off the list takes the form and its message with it (CF-RG-23): then the row is the sign
  const seen = await pressAndSee(page, f, f.getByRole('button', { name: button, exact: true }), written ? async () => (await rows()).length > 0 : undefined);
  await expectNotThrottled(page);
  return { seen, stored: await rows() };
}


test('T-NFR-244 · Timesheets › Date: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const day = isoDate(10, todayIST());
  const r = await dateRow(
    page,
    `/projects/${prj.id}/timesheets`,
    'Book it',
    async (f) => {
      await typeDate(f.locator('[name="workDate"]'), dmy(day));
      await f.locator('[name="description"]').fill('Concept review');
    },
    () => db.many(`SELECT work_date::text AS day FROM projects.design_timesheets WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, prj.id]),
  );
  await bug('D-13', {
    symptom: async () => {
      expect(r.seen.crashed).toBe(false);
      expect(r.seen.refusal).toBeNull();
      expect(r.seen.success).toBe('Booked against your name.');
      expect(r.stored.map((x) => x['day'])).toEqual([day]);
    },
    fixed: async () => {
      expectDateRefused(r.seen, /\bday\b/i, 'CF-PRJ-12', ['CF-PRJ-18', 'CF-RG-80']);
      expect(r.stored).toEqual([]);
    },
  });
});

test('T-NFR-245 · Warranty › Reported on: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const day = isoDate(10, todayIST());
  const r = await dateRow(
    page,
    `/projects/${prj.id}/warranty`,
    'Raise it',
    async (f) => {
      await f.locator('[name="title"]').fill('Boardroom door not closing');
      await typeDate(f.locator('[name="reportedOn"]'), dmy(day));
    },
    () => db.many(`SELECT reported_on::text AS day FROM projects.warranty_cases WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, prj.id]),
  );
  await bug('D-13', {
    symptom: async () => {
      expect(r.seen.crashed).toBe(false);
      expect(r.seen.refusal).toBeNull();
      expect(r.seen.success).toBe('Raised. Nothing has been promised about when it will be dealt with.');
      expect(r.stored.map((x) => x['day'])).toEqual([day]);
    },
    fixed: async () => {
      expectDateRefused(r.seen, /reported on/i, 'CF-PRJ-12', ['CF-PRJ-18', 'CF-RG-80']);
      expect(r.stored).toEqual([]);
    },
  });
});

test('T-NFR-248 · Client actions › Decided on: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  await makeSelection(asApi(userOf(tenant, 'admin')), prj.id, 'Task chair, mesh back', 14);
  const page = await asUser(userOf(tenant, 'director'));
  const day = isoDate(10, todayIST());
  const r = await dateRow(
    page,
    `/projects/${prj.id}/client-actions`,
    'Record it',
    async (f) => {
      await f.locator('[name="subject"]').selectOption({ index: 1 });
      await typeDate(f.locator('[name="decidedOn"]'), dmy(day));
    },
    () => db.many(`SELECT decided_on::text AS day FROM projects.client_decisions WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, prj.id]),
    true,
  );
  await bug('D-13', {
    symptom: async () => {
      expect(r.seen.crashed).toBe(false);
      expect(r.seen.refusal).toBeNull();
      expect(r.stored.map((x) => x['day'])).toEqual([day]);
    },
    fixed: async () => {
      expectDateRefused(r.seen, /when they said it/i, 'CF-PRJ-12', ['CF-PRJ-18', 'CF-RG-80']);
      expect(r.stored).toEqual([]);
    },
  });
});

test('T-NFR-249 · Milestones › Due: far future', async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const f = await form(page, `/projects/${prj.id}/milestones`, 'Add it');
  await f.locator('[name="name"]').fill('Ceiling grid complete');
  await typeDate(f.locator('[name="plannedStart"]'), dmy(isoDate(30, todayIST())));
  // far ahead: the end of a year four years from now (the plan's 31/12/2030 when it was written)
  const far = `${String(Number(todayIST().slice(0, 4)) + 4)}-12-31`;
  await typeDate(f.locator('[name="plannedFinish"]'), dmy(far));
  const seen = await press(page, f, 'Add it');
  await expectNotThrottled(page);
  expect(seen.crashed).toBe(false);
  expect(seen.refusal).toBeNull();
  const rows = await db.many(`SELECT planned_finish::text AS finish FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, prj.id]);
  expect(rows.map((r) => r['finish'])).toEqual([far]);
  await page.reload();
  const listed = page.locator('main').getByText('Ceiling grid complete', { exact: true }).first();
  await expect(listed).toBeVisible();
  await expect(page.locator('main')).toContainText(`${isoDate(30, todayIST())} to ${far}`);
});
