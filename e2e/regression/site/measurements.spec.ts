import type { Locator, Page } from '@playwright/test';
import { API_ROUTES } from '../../../packages/contracts/src/api/routes';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { LA, addLines } from '../boq/_helpers';
import {
  PROVISION,
  SITEOPS,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  controlsOf,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectForbidden,
  expectFormForbidden,
  expectNotThrottled,
  expectDecimalPointRefusal,
  expectOwnRefusal,
  expectServerRefusal,
  zeroRolePage,
  zeroWritesToday,
  expectUnreachable,
  formHaving,
  holdActions,
  makeBoq,
  makeProject,
  measure,
  measurementsOf,
  open,
  padTo,
  press,
  principalId,
  refusalOf,
  section,
  siteTenant,
  submit,
  successOf,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-079 and 081…091: the measurement sheet and its form on `/site-controls`.
 *
 * Plan deviations written once:
 * - T-SITE-079: the plan's cursor `%%%` is not valid percent-encoding, which Next may refuse before the API is asked. The
 *   cursor used is `not-a-cursor`: it decodes, and `readPage` answers 400 "cursor is not one this list issued".
 * - T-SITE-084 and 089: a zero quantity does not reach `measurement_records_qty_check`; `recordMeasurement` refuses it first,
 *   as a 409 CONFLICT "a measurement must be greater than zero" (`services/siteops/src/application/site-controls.ts:362`, `MeasurementRefused`). That answer is
 *   CF-RG-72's (a value refused with the wrong code); its fixed branch is the plan's "refused, naming Quantity": 400
 *   VALIDATION_FAILED with one `details` path under `quantityWhole` or `quantityMillionths`, and the form marking Quantity.
 * - CF-RG-65 (recording a measurement answered `{ id }` where the contract's response is the whole record, and the page was
 *   replaced by Next's error page after the row was written) was fixed in commit 2736833. Every test that records one through
 *   the form goes through `expectRecorded`, whose fixed branch is the guard: the form's success, and the row on the sheet
 *   straight away and after a reload.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('measurements', ['admin', 'site', 'engineer', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Record measurement';
const SIGNATORY = 'Mr. R. Deshpande (client PMC)';
const SUCCESS = 'Recorded. It cannot be edited or deleted.';
const REQUIRED = 'A description, a unit, the client signatory and a date are all required.';

interface Prj {
  id: string;
  code: string;
  name: string;
}

interface Typed {
  description?: string;
  quantity?: string;
  uom?: string;
  measuredOn?: string;
  location?: string;
  signedByClient?: string;
  boq?: string;
}

const measureForm = (page: Page): Locator => formHaving(page, '#description');

async function openControls(page: Page, p: Prj): Promise<Locator> {
  await open(page, controlsOf(p.id));
  const form = measureForm(page);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

/**
 * CF-RG-65: the route answered `{ id }` where the contract's response is the whole record, and the page was replaced by
 * Next's error page after the row was written. Fixed: the form answers, the sheet shows the row straight away and after a
 * reload. `rows` is the sheet's row count straight after this record, `afterReload` after a reload.
 */
async function expectRecorded(page: Page, form: Locator, rows: number, afterReload = rows): Promise<void> {
  await bugOnPage(page, 'CF-RG-65', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(successOf(form)).toHaveText(SUCCESS);
      await expect(sheetRows(page)).toHaveCount(rows);
      await page.reload();
      await expect(sheetRows(page)).toHaveCount(afterReload);
    },
  });
}

async function record(page: Page, form: Locator): Promise<void> {
  await press(page, form.getByRole('button', { name: BUTTON, exact: true }));
}

async function fill(form: Locator, v: Typed): Promise<void> {
  if (v.description !== undefined) await form.locator('#description').fill(v.description);
  if (v.quantity !== undefined) await form.locator('#quantity').fill(v.quantity);
  // the unit is a choice from the list since D-17 (fix-plan): the same unit, chosen rather than typed
  if (v.uom !== undefined) await form.locator('#uom').selectOption(v.uom);
  if (v.measuredOn !== undefined) await form.locator('#measuredOn').fill(v.measuredOn);
  if (v.location !== undefined) await form.locator('#location').fill(v.location);
  if (v.signedByClient !== undefined) await form.locator('#signedByClient').fill(v.signedByClient);
  if (v.boq !== undefined) await form.locator('#boqItemId').selectOption({ label: v.boq });
}

const FULL: Typed = { description: 'Gypsum false ceiling, grid', quantity: '245.375', uom: 'sqm', measuredOn: '2026-09-26', signedByClient: SIGNATORY };

const sheetRows = (page: Page): Locator => section(page, 'Measurement sheet').locator('table.sheet tbody tr');

test('T-SITE-079 · L7: a failed measurements read is not "Nothing measured yet"', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await measure(site, prj.id);
  await measure(site, prj.id, { description: 'Skirting, MDF', whole: 12, millionths: 0, uom: 'rmt', measuredOn: '2026-09-27' });
  const read = await site.get(`${SITEOPS}/measurements/${prj.id}?cursor=not-a-cursor`);
  expect(read.status).toBe(400);
  expect(read.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'cursor is not one this list issued' });
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, `${controlsOf(prj.id)}&mcursor=not-a-cursor`);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('Measurements & imprest');
  await expect(section(page, 'Ledger')).toHaveCount(1);
  const sheet = section(page, 'Measurement sheet');
  await expect(sheet).toHaveCount(1);
  // `site-controls/page.tsx:311` draws the empty state for any read that is not ok
  await bugOnPage(page, 'CF-RG-67', {
    symptom: async () => {
      await expect(sheet.locator('.empty .es-h')).toHaveText('Nothing measured yet');
    },
    fixed: async () => {
      // the refused state every other list gives a refused read: the standard `Refusal` notice for a 400
      await expect(sheet.locator('.empty .es-h')).toHaveCount(0);
      const notice = sheet.locator('.notice.bad');
      await expect(notice).toHaveCount(1);
      await expect(notice.locator('strong.t')).toHaveText('The request was not accepted');
      await expect(notice.locator('> div > p').first()).toHaveText('cursor is not one this list issued');
    },
  });
  await expectNotThrottled(page);
});

test('T-SITE-081 · Record a joint measurement against a BOQ line', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const boq = await makeBoq(t, prj.id);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await fill(form, { ...FULL, location: 'GF, Lab wing A', boq: 'C 3 — Gypsum false ceiling, grid' });
  await record(page, form);
  await expectRecorded(page, form, 1);
  // read the page afresh: the sheet as a visitor sees it
  await open(page, controlsOf(prj.id));
  const sitePrincipal = await principalId(t, userOf(t, 'site'));
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const row = sheetRows(page);
    await expect(row).toHaveCount(1);
    await expect(row.locator('td[data-p="4"]').first()).toHaveText('3');
    await expect(row.locator('td[data-p="1"]')).toContainText('Gypsum false ceiling, grid');
    await expect(row.locator('td[data-label="Contract"]')).toHaveText('480');
    await expect(row.locator('td[data-label="This period"]')).toHaveText('245.375');
    await expect(row.locator('td[data-label="Measured on"]')).toHaveText('2026-09-26');
  }
  // the signatory: the client's, then the site user's name; `signedBySite` is a principal id and the Signed by cell prints it
  const signed = ((await sheetRows(page).locator('td[data-label="Signed by"]').textContent()) ?? '').trim();
  await bugOnPage(page, 'CF-RG-68', {
    symptom: async () => {
      expect(signed).toBe(`${SIGNATORY} · ${sitePrincipal}`);
    },
    fixed: async () => {
      expect(signed).toBe(`${SIGNATORY} · site ${t.slug}`);
    },
  });
  const stored = await measurementsOf(t, prj.id);
  expect(stored.map((m) => [m.micros, m.uom, m.boqItemId, m.signedBySite, m.signedByClient, m.location, m.measuredOn])).toEqual([
    ['245375000', 'sqm', boq.c3.id, sitePrincipal, SIGNATORY, 'GF, Lab wing A', '2026-09-26'],
  ]);
  await expectNotThrottled(page);
});

test('T-SITE-082 · E1: no client signatory', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await bypassRequired(form);
  await fill(form, { ...FULL, signedByClient: '' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, REQUIRED);
  expect(await measurementsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-083 · E2: a decimal comma inflates the measured quantity', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await fill(form, { ...FULL, quantity: '245,375' });
  await record(page, form);
  await bugOnPage(page, 'D-01', {
    symptom: async () => {
      await expectRecorded(page, form, 1);
      expect((await measurementsOf(t, prj.id)).map((m) => m.micros)).toEqual(['245375000000']);
    },
    fixed: async () => {
      // D-01: the comma is refused in words and nothing is stored (T5: the one outcome the fix chose, not "either"); the form's
      // action names the field "Quantity"
      expect(await measurementsOf(t, prj.id)).toEqual([]);
      await expectDecimalPointRefusal(form, 'Quantity');
    },
  });
});

test('T-SITE-084 · E3: zero is refused in words; seven decimals are refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const direct = await asApi(userOf(t, 'site')).post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(`${SITEOPS}/measurements`, {
    projectId: prj.id,
    description: FULL.description,
    quantityWhole: 0,
    quantityMillionths: 0,
    uom: 'sqm',
    signedByClient: SIGNATORY,
    measuredOn: '2026-09-26',
  });
  await bugOnPage(page, 'CF-RG-72', {
    symptom: async () => {
      const form = await openControls(page, prj);
      await fill(form, { ...FULL, quantity: '0' });
      await submit(page, form, BUTTON);
      await expectServerRefusal(form, 'a measurement must be greater than zero', 'CONFLICT');
      expect([direct.status, direct.body.code, direct.body.message]).toEqual([409, 'CONFLICT', 'a measurement must be greater than zero']);
    },
    fixed: async () => {
      expect([direct.status, direct.body.code, direct.body.message]).toEqual([400, 'VALIDATION_FAILED', 'Some of the submitted values are not valid.']);
      const paths = (direct.body.details ?? []).map((d) => d.path);
      expect(paths).toHaveLength(1);
      expect(['quantityWhole', 'quantityMillionths']).toContain(paths[0]);
      // a contract-side fix: the web client validates a request before it is sent, so while CF-PRJ-12 is open it crashes the
      // form instead of drawing the refusal (rule 20)
      const form = await openControls(page, prj);
      await fill(form, { ...FULL, quantity: '0' });
      await submit(page, form, BUTTON, { crashes: isOpen('CF-PRJ-12') });
      if (isOpen('CF-PRJ-12')) await expectCrashPage(page);
      else await expectFieldRefused(form, 'Quantity');
    },
  });
  const form = await openControls(page, prj);
  await fill(form, { ...FULL, quantity: '1.0000001' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expectOwnRefusal(form, 'quantity: "1.0000001" has more precision than this field holds (6 decimal places)');
    },
    fixed: async () => {
      // D-16: the field's label and plain words, exactly as plainRefusal says them (site-controls/actions.ts hands it "Quantity")
      await expect(refusalOf(form)).toHaveText('Quantity: "1.0000001" has more precision than this field holds: at most 6 decimal places.');
    },
  });
  expect(await measurementsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-085 · E3: a 25-character unit is refused, naming the field, and crashes nothing', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  // the unit is a choice from a list in the form (D-17), so 25 characters cannot be typed there: they are sent to the API,
  // whose contract allows 24
  const direct = await asApi(userOf(t, 'site')).post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(`${SITEOPS}/measurements`, {
    projectId: prj.id,
    description: FULL.description,
    quantityWhole: 12,
    quantityMillionths: 0,
    uom: padTo('unit', 25, 'u'),
    signedByClient: SIGNATORY,
    measuredOn: '2026-09-26',
  });
  expect([direct.status, direct.body.code, direct.body.message]).toEqual([400, 'VALIDATION_FAILED', 'Some of the submitted values are not valid.']);
  expect((direct.body.details ?? []).map((d) => d.path)).toEqual(['uom']);
  expect(await measurementsOf(t, prj.id)).toEqual([]);
  // and the page is still a page: it opens and lists nothing
  await openControls(page, prj);
  expect(await page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).count()).toBe(0);
  await expectNotThrottled(page);
});

test('T-SITE-086 · The unit is free text, so "sqm" and "sq.m" coexist', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await measure(asApi(userOf(t, 'site')), prj.id, { uom: 'sqm' });
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  const free = (await form.locator('#uom').evaluate((el) => el.tagName)) === 'INPUT';
  await bugOnPage(page, 'D-17', {
    symptom: async () => {
      expect(free).toBe(true);
      await fill(form, { ...FULL, uom: 'sq.m' });
      await record(page, form);
      await expectRecorded(page, form, 2);
      await open(page, controlsOf(prj.id));
      const rows = sheetRows(page);
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'per sqm' })).toHaveCount(1);
      await expect(rows.filter({ hasText: 'per sq.m' })).toHaveCount(1);
      expect((await measurementsOf(t, prj.id)).map((m) => m.uom).sort()).toEqual(['sq.m', 'sqm']);
    },
    fixed: async () => {
      // a unit list: the control is a choice, not free text (inferred)
      expect(free).toBe(false);
      // L14: a unit off the list is still a real one: a BOQ line in "bags" (seeded through the API) is measured in it, and the
      // measurement reads back as "bags", neither refused nor mapped onto a unit of the list
      const [bagLine] = await addLines(t, prj.id, [{ ...LA, description: 'Cement, OPC 53 grade, bagged', uom: 'bags' }]);
      await measure(asApi(userOf(t, 'site')), prj.id, { description: 'Cement bagged on site', uom: 'bags', whole: 40, millionths: 0, boqItemId: String(bagLine?.id) });
      const stored = (await measurementsOf(t, prj.id)).filter((m) => m.boqItemId === String(bagLine?.id));
      expect(stored.map((m) => m.uom)).toEqual(['bags']);
    },
  });
});

test('T-SITE-087 · E4: a zero-role login can record a measurement', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const rendered = await zeroRolePage(page, section(page, 'Record a measurement'));
  const form = measureForm(page);
  const drawn = rendered && (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fill(form, { ...FULL, description: 'From the page' });
    await record(page, form);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post(`${SITEOPS}/measurements`, {
    projectId: prj.id,
    description: 'From the API',
    quantityWhole: 245,
    quantityMillionths: 375000,
    uom: 'sqm',
    signedByClient: SIGNATORY,
    measuredOn: '2026-09-26',
  });
  // RPT-B-1 and N-01 both bear on a zero-role write (rule 12): while both are open it is accepted, as today; once either
  // is closed the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written (the wording waits for the fix)
  const refused = async (): Promise<void> => {
    expectForbidden(res);
    if (drawn) await expectFormForbidden(form);
    expect(await measurementsOf(t, prj.id)).toEqual([]);
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01'], {
    symptom: async () => {
      if (!zeroWritesToday()) return refused();
      expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      expect(res.status).toBe(201);
      // the API's row was written after the page's record: the sheet shows it once reloaded
      await expectRecorded(page, form, 1, 2);
      expect((await measurementsOf(t, prj.id)).map((m) => m.description).sort()).toEqual(['From the API', 'From the page']);
    },
    fixed: refused,
  });
});

test('T-SITE-088 · E7: a double click records one measurement', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await fill(form, FULL);
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Recording…', exact: true })).toBeDisabled();
  // Both clicks are dispatched by now. The route has no idempotency key, so a second POST would write a second row of an
  // append-only sheet: that is the defect this row catches, and it fails here by name.
  expect(posts.count(), 'a double click sent two POSTs and the route has no idempotency key, so a double submit wrote two rows: log it').toBe(1);
  await expectRecorded(page, form, 1);
  expect(await measurementsOf(t, prj.id)).toHaveLength(1);
  await open(page, controlsOf(prj.id));
  await expect(sheetRows(page)).toHaveCount(1);
});

test('T-SITE-089 · E8: a refused measurement keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await fill(form, { ...FULL, quantity: '0', location: 'GF, Lab wing A' });
  // a contract-side fix of CF-RG-72 crashes the form while CF-PRJ-12 is open (rule 20): then there is no form left to read
  const crashes = !isOpen('CF-RG-72') && isOpen('CF-PRJ-12');
  await submit(page, form, BUTTON, { crashes });
  await bugOnPage(page, 'CF-RG-72', {
    symptom: async () => {
      await expectServerRefusal(form, 'a measurement must be greater than zero', 'CONFLICT');
    },
    fixed: async () => {
      if (crashes) await expectCrashPage(page);
      else await expectFieldRefused(form, 'Quantity');
    },
  });
  // CF-PO-12's branch is unobserved while the page is the crash page
  if (!crashes) {
    await bugOnPage(page, 'CF-PO-12', {
      symptom: async () => {
        for (const id of ['#description', '#quantity', '#uom', '#measuredOn', '#location', '#signedByClient']) await expect(form.locator(id), id).toHaveValue('');
      },
      fixed: async () => {
        await expect(form.locator('#description')).toHaveValue(FULL.description ?? '');
        await expect(form.locator('#quantity')).toHaveValue('0');
        await expect(form.locator('#uom')).toHaveValue('sqm');
        await expect(form.locator('#signedByClient')).toHaveValue(SIGNATORY);
        await expect(form.locator('#location')).toHaveValue('GF, Lab wing A');
      },
    });
  }
  expect(await measurementsOf(t, prj.id)).toEqual([]);
});

test('T-SITE-090 · A recorded measurement cannot be edited or deleted', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  const made = await measure(site, prj.id);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  const rows = sheetRows(page);
  await expect(rows).toHaveCount(1);
  await expect(rows.getByRole('button')).toHaveCount(0);
  await expect(rows.getByRole('link', { name: /edit|delete|remove/i })).toHaveCount(0);
  await expect(section(page, 'Record a measurement')).toContainText('Append-only. There is no edit and no delete: a measurement the client signed is evidence.');
  // the contract has no update or delete route for measurements
  const routes = Object.entries(API_ROUTES)
    .filter(([, r]) => (r as { path: string }).path.includes('/siteops/measurements'))
    .map(([, r]) => `${(r as { method: string }).method} ${(r as { path: string }).path}`)
    .sort();
  expect(routes).toEqual(['GET /api/v1/siteops/measurements/:projectId', 'POST /api/v1/siteops/measurements']);
  await expectApiNotThrottled();
  const before = await measurementsOf(t, prj.id);
  const url = `${SITEOPS}/measurements/${made.id}`;
  const answers = [await site.put(url, { description: 'Changed' }), await site.patch(url, { description: 'Changed' }), await site.del(url)];
  expect(answers.map((r) => r.status)).toEqual([404, 404, 404]);
  expect(await measurementsOf(t, prj.id)).toEqual(before);
  await expectNotThrottled(page);
});

test('T-SITE-091 · E5: the measurement form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto(controlsOf(prj.id));
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openControls(page, prj);
  await rerouteActionsToDead(page, 'web');
  await fill(form, FULL);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect(await measurementsOf(t, prj.id)).toEqual([]);
  const listed = expectStatus(await asApi(userOf(t, 'site')).get<{ items: unknown[]; count: number }>(`${SITEOPS}/measurements/${prj.id}`), 200, 'the live API still answers');
  expect([listed.items, listed.count]).toEqual([[], 0]);
});
