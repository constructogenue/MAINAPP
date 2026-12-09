import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { uniqueCode } from '../support/ids';
import { portalLogin } from '../support/tenants';
import {
  actionAnswered,
  adminOf,
  bugOnPage,
  countActions,
  crumbs,
  emptyPanel,
  emptyTitle,
  expectCrashPage,
  expectNoCrash,
  expectUnreachable,
  field,
  holdActions,
  makeProject,
  makeSheet,
  open,
  padTo,
  pageTitle,
  refusal,
  sheetCount,
  success,
  userOf,
  vendor,
  waitAnswered,
} from './_helpers';

/** T-BOQ: takeoff sheets (`projects/[projectId]/takeoff/page.tsx`, `forms.tsx` NewSheetForm, `createSheet`). */

function takeoffPath(projectId: string): string {
  return `/projects/${projectId}/takeoff`;
}

function sheetForm(page: Page): Locator {
  return page.locator('main form').filter({ has: page.getByRole('button', { name: /Create sheet|Creating…/ }) });
}

function sheetRows(page: Page): Locator {
  return page.locator('main table.tbl tbody tr');
}

function sheetRow(page: Page, title: string): Locator {
  return sheetRows(page).filter({ has: page.locator('td').first().getByText(title, { exact: true }) });
}

async function openTakeoff(page: Page, projectId: string): Promise<Locator> {
  await open(page, takeoffPath(projectId));
  const form = sheetForm(page);
  await formHydrated(form);
  return form;
}

async function fillSheet(form: Locator, s: { title?: string; floor?: string; px?: string; units?: string; unit?: string }): Promise<void> {
  if (s.title !== undefined) await field(form, 'title').fill(s.title);
  if (s.floor !== undefined) await field(form, 'floorName').fill(s.floor);
  if (s.px !== undefined) await field(form, 'scalePxNum').fill(s.px);
  if (s.units !== undefined) await field(form, 'scalePxDen').fill(s.units);
  if (s.unit !== undefined) await field(form, 'scaleUnit').fill(s.unit);
}

async function create(page: Page, form: Locator): Promise<void> {
  await form.getByRole('button', { name: 'Create sheet' }).click();
  await waitAnswered(page, form);
}

test('T-BOQ-103 · The takeoff page renders empty, with its declared absences', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTakeoff(page, p.id);
  await expect(crumbs(page)).toHaveText([p.code, 'Build']);
  await expect(pageTitle(page)).toHaveText('Takeoff');
  await expect(emptyTitle(page)).toHaveText('No takeoff sheets');
  await expect(page.getByRole('heading', { name: 'New sheet' })).toBeVisible();
  await expect(sheetForm(page).getByRole('button', { name: 'Create sheet' })).toBeVisible();
  const notices = page.locator('main .notice strong.t');
  // the first notice said items were not typed here; CF-PRJ-24 gives each sheet a page to type them on (fix-plan)
  await expect(notices).toHaveText(['Items are typed on each sheet; there is no measuring canvas', 'There is no export to BOQ']);
  const res = await apiAs('admin').get(`/api/v1/projects/${p.id}/takeoff`);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [] });
});

test('T-BOQ-104 · Takeoff for a zero-role login and for portal credentials', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeSheet(tenant, p.id, 'Level 4 RCP');
  const v1 = await vendor(tenant, 'V1');
  const vendorLogin = await portalLogin(tenant, 'vendor', v1.id, `Prakashvahini ${uniqueCode('V', testId)}`);
  const asVendor = await api(vendorLogin.email).get(`/api/v1/projects/${p.id}/takeoff`);
  expect(asVendor.status).toBe(403);
  expect(asVendor.text).not.toContain('Level 4 RCP');
  const page = await as('zero');
  await open(page, takeoffPath(p.id));
  const zeroApi = await apiAs('zero').get(`/api/v1/projects/${p.id}/takeoff`);
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      await expect(sheetRow(page, 'Level 4 RCP')).toHaveCount(1);
      await expect(sheetForm(page)).toHaveCount(1);
      expect(zeroApi.status).toBe(200);
    },
    fixed: async () => {
      // a screen whose module the role does not reach draws "Not here"; "Refused" is for an action not held (N-01's Expected,
      // `apps/web/lib/routes.ts`, test-plan.md "Refusals"): zero holds no module at all
      await expect(page.locator('main [role="alert"]')).toContainText('Not here');
      await expect(sheetForm(page)).toHaveCount(0);
      expect(zeroApi.status).toBe(403);
    },
  });
});

test('T-BOQ-105 · Create a sheet with an exact scale', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  const title = 'Level 4 RCP – false ceiling';
  await fillSheet(form, { title, floor: 'Level 4', px: '96', units: '1', unit: 'ft' });
  await create(page, form);
  await expect(success(form)).toHaveText(`${title} created.`);
  const check = async (): Promise<void> => {
    await expect(sheetRow(page, title).locator('td')).toHaveText([title, 'Level 4', '96 px : 1 ft', 'not attached']);
  };
  await check();
  const row = await db.one(
    `SELECT scale_px_num::text AS num, scale_px_den::text AS den, scale_unit, floor_name, version FROM projects.takeoff_sheets WHERE project_id = $1`,
    [p.id],
  );
  expect(row).toEqual({ num: '96', den: '1', scale_unit: 'ft', floor_name: 'Level 4', version: 1 });
  await page.reload();
  await check();
});

test('T-BOQ-106 · A sheet created without a scale is "not calibrated"', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await fillSheet(form, { title: 'Level 4 RCP' });
  await create(page, form);
  await expect(success(form)).toHaveText('Level 4 RCP created.');
  await expect(sheetRow(page, 'Level 4 RCP').locator('td').nth(2).locator('.pill')).toHaveText('not calibrated');
  expect(await db.one(`SELECT scale_px_num, scale_px_den FROM projects.takeoff_sheets WHERE project_id = $1`, [p.id])).toEqual({ scale_px_num: null, scale_px_den: null });
  await page.reload();
  await expect(sheetRow(page, 'Level 4 RCP').locator('td').nth(2).locator('.pill')).toHaveText('not calibrated');
});

test('T-BOQ-107 · E1 Create sheet: no title, or half a scale', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  const actions = countActions(page);
  await form.getByRole('button', { name: 'Create sheet' }).click();
  expect(await field(form, 'title').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  expect(actions.posts).toHaveLength(0);
  await fillSheet(form, { title: 'Level 4 RCP', px: '96' });
  await create(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A scale needs both a pixel count and a unit count, or neither.');
  expect(await sheetCount(p.id)).toBe(0);
});

test('T-BOQ-108 · E2 Create sheet: a fractional scale', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await fillSheet(form, { title: 'Level 4 RCP', px: '1.5', units: '1' });
  await create(page, form);
  expect(await sheetCount(p.id)).toBe(0);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('Scale pixels: "1.5" has more precision than this field holds (0 decimal places)');
    },
    fixed: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('Scale pixels is a whole number');
    },
  });
});

/** CF-PRJ-12 on the sheet form. */
async function crashCase(page: Page, form: Locator, projectId: string, typed: Parameters<typeof fillSheet>[1], fieldWord: RegExp): Promise<void> {
  await fillSheet(form, typed);
  await form.getByRole('button', { name: 'Create sheet' }).click();
  await waitAnswered(page, form);
  expect(await sheetCount(projectId)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form)).toContainText(fieldWord);
      if (!isOpen('CF-PRJ-13') && typed.title !== undefined) await expect(field(form, 'title')).toHaveValue(typed.title);
    },
  });
}

test('T-BOQ-109 · E3 Create sheet: a scale of zero crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await crashCase(page, form, p.id, { title: 'Level 4 RCP', px: '0', units: '1' }, /above zero|scale/i);
});

test('T-BOQ-110 · E3 Create sheet: a title over 300 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await crashCase(page, form, p.id, { title: padTo('Level 4 RCP – false ceiling ', 301) }, /title/i);
});

test('T-BOQ-112 · E5 Create sheet: the API is unreachable', async ({ tenant, asUser, testId }) => {
  // The plan's E5 is the page on the dead-API copy: no form is drawn, so there is no submit
  // for brief rule 9's action reroute to carry.
  const p = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(takeoffPath(p.id));
  await expectUnreachable(page);
  await expect(sheetForm(page)).toHaveCount(0);
});

test('T-BOQ-113 · E7 Create sheet: a double click creates one sheet', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await fillSheet(form, { title: 'Level 4 RCP' });
  await holdActions(page, 1_000);
  await form.getByRole('button', { name: 'Create sheet' }).dblclick();
  await expect(form.getByRole('button', { name: 'Creating…' })).toBeDisabled();
  await expect(success(form)).toHaveText('Level 4 RCP created.');
  // an absence: a second sheet would be written within two held actions and a round trip
  await page.waitForTimeout(2_500);
  expect(await sheetCount(p.id)).toBe(1);
  await page.reload();
  await expect(sheetRows(page)).toHaveCount(1);
});

test('T-BOQ-114 · E8 Create sheet: a refusal clears the form', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await fillSheet(form, { title: 'Level 4 RCP', px: '96' });
  await create(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('A scale needs both a pixel count and a unit count, or neither.');
  const kept = [await field(form, 'title').inputValue(), await field(form, 'scalePxNum').inputValue()];
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      expect(kept).toEqual(['', '']);
    },
    fixed: async () => {
      expect(kept).toEqual(['Level 4 RCP', '96']);
    },
  });
});

test('T-BOQ-115 · Creating a sheet on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await expect(page.locator('header.pgh + .notice p').first()).toContainText(`Nothing else on ${p.code} can be raised or changed`);
  await fillSheet(form, { title: 'Snag RCP' });
  await create(page, form);
  await bugOnPage(page, ['CF-PRJ-09', 'RPT-DOC-12'], {
    symptom: async () => {
      await expect(success(form)).toHaveText('Snag RCP created.');
      expect(await sheetCount(p.id)).toBe(1);
    },
    fixed: async () => {
      await expect(refusal(form)).toContainText(
        `${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
      );
      expect(await sheetCount(p.id)).toBe(0);
    },
  });
});

test('T-BOQ-116 · A takeoff sheet cannot be opened once created', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const s = await makeSheet(tenant, p.id, 'Level 4 RCP');
  const page = await as('admin');
  await openTakeoff(page, p.id);
  const row = sheetRow(page, 'Level 4 RCP');
  const links = await row.locator('a').count();
  await row.locator('td').nth(1).click();
  await row.locator('td').first().getByText('Level 4 RCP', { exact: true }).click();
  await bugOnPage(page, 'CF-PRJ-24', {
    symptom: async () => {
      expect(links).toBe(0);
      // an absence: a link or a row click would have navigated by now
      await page.waitForTimeout(1_000);
      await expect(page).toHaveURL(new RegExp(`${takeoffPath(p.id)}$`));
    },
    fixed: async () => {
      await expect(page).toHaveURL(new RegExp(`${takeoffPath(p.id)}/${s.id}`));

      // the sheet's items are typed and saved as a set, in the order they are written
      const editor = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Save the sheet', exact: true }) });
      await formHydrated(editor);
      const typed = [
        { description: 'False ceiling, gypsum board', unit: 'sqm', quantity: '120.5', clientRate: '850', drawn: '850.00' },
        { description: 'Cove lighting channel', unit: 'rmt', quantity: '48', clientRate: '', drawn: '' },
        { description: 'Paint, two coats', unit: 'sqm', quantity: '300', clientRate: '', drawn: '' },
      ];
      const cell = (row: number, what: string): Locator => editor.getByLabel(`Row ${String(row)} ${what}`, { exact: true });
      for (const [at, item] of typed.entries()) {
        const row = at + 1;
        if (at > 0) await editor.getByRole('button', { name: 'Add a row', exact: true }).click();
        await cell(row, 'description').fill(item.description);
        await cell(row, 'unit').fill(item.unit);
        await cell(row, 'quantity').fill(item.quantity);
        if (item.clientRate !== '') await cell(row, 'client rate').fill(item.clientRate);
      }
      await actionAnswered(page, () => editor.getByRole('button', { name: 'Save the sheet', exact: true }).click());

      // the write landed, in the order typed
      const stored = async (): Promise<string[]> =>
        (await db.many(`SELECT description FROM projects.takeoff_items WHERE sheet_id = $1 ORDER BY position`, [s.id])).map((r) => String(r['description']));
      await expect.poll(stored).toEqual(typed.map((i) => i.description));
      const priced = await db.many(`SELECT description, client_rate::text AS client_rate FROM projects.takeoff_items WHERE sheet_id = $1 ORDER BY position`, [s.id]);
      expect(priced.map((r) => r['client_rate'])).toEqual(['85000', null, null]);

      // the page redraws on the saved rows (the editor offers one blank row after them), without a reload and after one
      const shown = async (): Promise<void> => {
        await expect(cell(4, 'description')).toHaveCount(1);
        for (const [at, item] of typed.entries()) {
          await expect(cell(at + 1, 'description')).toHaveValue(item.description);
          await expect(cell(at + 1, 'unit')).toHaveValue(item.unit);
          await expect(cell(at + 1, 'quantity')).toHaveValue(item.quantity);
          await expect(cell(at + 1, 'client rate')).toHaveValue(item.drawn); // rupees as the page writes them back
        }
        await expect(cell(4, 'description')).toHaveValue('');
      };
      await shown();
      await page.reload();
      await formHydrated(editor);
      await shown();

      // a quantity that is not a number is refused, naming the row, and the rows typed stay
      await cell(4, 'description').fill('Skirting, MDF');
      await cell(4, 'unit').fill('rmt');
      await cell(4, 'quantity').fill('1.2.3');
      await actionAnswered(page, () => editor.getByRole('button', { name: 'Save the sheet', exact: true }).click());
      await expect(refusal(editor)).toContainText('Row 4 quantity: "1.2.3" is not a number. Type the quantity in figures, for example 12.5');
      await expectNoCrash(page);
      await expect(cell(4, 'description')).toHaveValue('Skirting, MDF');
      await expect(cell(4, 'quantity')).toHaveValue('1.2.3');
      for (const [at, item] of typed.entries()) await expect(cell(at + 1, 'description')).toHaveValue(item.description);
      expect(await stored()).toEqual(typed.map((i) => i.description));

      // CF-PRJ-24 (the version a save is typed over): another save lands after this page was opened. A save replaces the whole
      // set, so this page's save is refused rather than writing its rows over that one, and says why in the server's words
      await page.reload();
      await formHydrated(editor);
      await shown();
      const sheetVersion = Number(await db.value(`SELECT version FROM projects.takeoff_sheets WHERE id = $1`, [s.id]));
      const apiRow = 'Skirting, saved through the API';
      expectStatus(
        await adminOf(tenant).put(`/api/v1/projects/${p.id}/takeoff/${s.id}/items`, { items: [{ description: apiRow, uom: 'rmt', quantityWhole: 7, quantityMillionths: 0 }], expectedVersion: sheetVersion }),
        200,
        'save the sheet behind the open page',
      );
      await cell(4, 'description').fill('Skirting, MDF');
      await cell(4, 'unit').fill('rmt');
      await cell(4, 'quantity').fill('12');
      const STALE = 'This sheet was saved by someone else after this page was opened. Reload it, then make your change.';
      for (const attempt of ['first', 'again']) {
        await actionAnswered(page, () => editor.getByRole('button', { name: 'Save the sheet', exact: true }).click());
        await expect(refusal(editor), `Save ${attempt}`).toContainText(STALE);
        await expectNoCrash(page);
        // what was typed is still in the editor, and the rows stored are the API save's alone
        for (const [at, item] of typed.entries()) await expect(cell(at + 1, 'description'), `Save ${attempt}`).toHaveValue(item.description);
        await expect(cell(4, 'description'), `Save ${attempt}`).toHaveValue('Skirting, MDF');
        await expect(cell(4, 'quantity'), `Save ${attempt}`).toHaveValue('12');
        expect(await stored(), `Save ${attempt}`).toEqual([apiRow]);
      }

      // (CF-PRJ-09, beside it) a project handed over takes no save of its sheets, so its sheet page draws no editor
      const handed = await makeProject(tenant, testId, { tag: 'h' });
      const handedSheet = await makeSheet(tenant, handed.id, 'Level 4 RCP');
      expectStatus(await adminOf(tenant).post(`/api/v1/projects/${handed.id}/state`, { state: 'handed_over' }), 200, 'hand the project over');
      await open(page, `${takeoffPath(handed.id)}/${handedSheet.id}`);
      await expect(pageTitle(page)).toHaveText('Level 4 RCP');
      await expect(emptyTitle(page)).toHaveText('No items measured');
      await expect(page.getByText('Nothing was measured on this sheet, and nothing can be measured now.', { exact: true })).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Save the sheet', exact: true })).toHaveCount(0);
      await expect(page.getByLabel('Row 1 description', { exact: true })).toHaveCount(0);
    },
  });
});

test('T-BOQ-119 · L1 Takeoff sheets: empty', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await openTakeoff(page, p.id);
  await expect(emptyTitle(page)).toHaveText('No takeoff sheets');
  await expect(emptyPanel(page)).toContainText('Create one below to start quantifying against a drawing.');
  await expect(page.locator('main .pager')).toHaveCount(0);
});

test('T-BOQ-120 · L6 Takeoff sheets: the new sheet is listed first', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeSheet(tenant, p.id, 'Level 3 RCP');
  const page = await as('admin');
  const form = await openTakeoff(page, p.id);
  await fillSheet(form, { title: 'Level 4 RCP' });
  await actionAnswered(page, () => form.getByRole('button', { name: 'Create sheet' }).click());
  await expect(success(form)).toHaveText('Level 4 RCP created.');
  const check = async (): Promise<void> => {
    await expect(sheetRows(page).locator('td:first-child')).toHaveText(['Level 4 RCP', 'Level 3 RCP']);
    // Plan deviation: the plan reads "1–2 of 2 sheets". The page passes the Pager no window,
    // so it reads the whole list as "All 2 sheets" (`Pager` in design-system list.tsx).
    await expect(page.locator('main .pager .count')).toHaveText('All 2 sheets');
  };
  await check();
  await page.reload();
  await check();
});

test('T-BOQ-121 · L7 Takeoff sheets: an unreachable API is not an empty list', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeSheet(tenant, p.id, 'Level 4 RCP');
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(takeoffPath(p.id));
  await expectUnreachable(page);
  await expect(page.getByText('No takeoff sheets')).toHaveCount(0);
});
