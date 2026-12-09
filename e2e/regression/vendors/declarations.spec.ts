import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { financialYear, todayIST } from '../support/ids';
import { principalId } from '../orders/_helpers';
import {
  DECLARATIONS,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  acknowledgedBill,
  asApi,
  NO_PERMISSION_MESSAGE,
  isOpen,
  watchPosts,
  bug,
  confirmationOf,
  declarationForm,
  declarationsOf,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  formHydrated,
  h1,
  open,
  ownTenantOnce,
  ownVendor,
  payBill,
  payTenantOf,
  paymentOfBill,
  press,
  refusalOf,
  section,
  setTds,
  transporter,
  userOf,
  vaultDoc,
} from './_helpers';

/**
 * T-VEN-063…077 and 105: the 194C(6) transporter declarations on `/vendors/[id]`.
 *
 * The financial year is today's (`financialYear(todayIST())`, the form's default), so a declaration recorded here is
 * always for the year in force; the plan's literal `2026-27` and its dates are that year's while 2026-27 is current,
 * and are built from the year's first day otherwise. Statutory rules are provisional until the CA sign-off (ADR-0014).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('vendors-declarations', ['admin', 'proc', 'finance', 'accountant', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const FY = financialYear(todayIST());
/** The calendar year the financial year starts in: 2026 for 2026-27. */
const Y = Number(FY.slice(0, 4));
/** The financial year's first day: inside the year and never in the future, whatever day the suite runs on. */
const ON = `${String(Y)}-04-01`;

const form = declarationForm;
const record = (page: Page): Locator => form(page).getByRole('button', { name: 'Record declaration', exact: true });
const box = (page: Page): Locator => form(page).locator('input[name="goodsCarriageConfirmed"]');
const evidenceSelect = (page: Page): Locator => form(page).getByLabel('Evidence', { exact: true });
const dated = (page: Page): Locator => form(page).getByLabel('Dated', { exact: true });
const yearField = (page: Page): Locator => form(page).getByLabel('Financial year', { exact: true });

async function openRecord(page: Page, id: string): Promise<void> {
  await open(page, `/vendors/${id}`);
  await expect(h1(page)).toBeVisible();
}

async function openForm(page: Page, id: string): Promise<void> {
  await openRecord(page, id);
  await expect(form(page)).toBeVisible();
  await formHydrated(record(page));
}

async function fill(page: Page, v: { year?: string; on?: string; evidence: string; confirm: boolean }): Promise<void> {
  if (v.year !== undefined) await yearField(page).fill(v.year);
  if (v.on !== undefined) await dated(page).fill(v.on);
  await evidenceSelect(page).selectOption({ label: v.evidence });
  if (v.confirm) await box(page).check();
}

const recorded = (year: string): string => `Recorded the ${year} declaration.`;
const sentence = (year: string): string => `A declaration for ${year} is dated within that financial year, 1 April to 31 March.`;
const withRequest = (message: string): RegExp => new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(CONFLICT, request [^)]+\\)$`);

test('T-VEN-063 · Declarations: a vendor not at 194C gets no form', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await ownVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'finance'));
  await openRecord(page, v.id);
  await expectNotThrottled(page);
  const declarations = section(page, '194C\\(6\\) transporter declarations');
  await expect(declarations.locator('p.showing')).toHaveText('0 declarations on record');
  await expect(declarations.locator('p.muted')).toHaveText('A declaration applies only to a vendor deducted under 194C.');
  await expect(form(page)).toHaveCount(0);
});

test('T-VEN-064 · Declarations: 194C with no evidence in the vault points to Documents', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId, { evidence: false });
  const page = await asUser(userOf(t, 'finance'));
  await openRecord(page, v.id);
  await expectNotThrottled(page);
  const declarations = section(page, '194C\\(6\\) transporter declarations');
  await expect(declarations.locator('p.muted')).toHaveText(`Register the signed declaration under Documents, in the folder vendor with this vendor’s id, ${v.id}, and it can be recorded here.`);
  await expect(declarations.getByRole('link', { name: 'Documents' })).toHaveAttribute('href', '/documents');
  await expect(form(page)).toHaveCount(0);
  const listed = expectStatus(await asApi(userOf(t, 'finance')).get<{ evidence: unknown[]; count: number }>(DECLARATIONS(v.id)), 200, 'list declarations');
  expect([listed.evidence, listed.count]).toEqual([[], 0]);
});

test('T-VEN-065 · Record a 194C(6) declaration with its evidence', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const file = v.evidence?.fileName ?? '';
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await expect(yearField(page)).toHaveValue(FY);
  await fill(page, { on: ON, evidence: file, confirm: true });
  await press(page, record(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(form(page))).toHaveText(recorded(FY));
  const declared = section(page, '194C\\(6\\) transporter declarations');
  await expect(declared.locator('p.showing')).toHaveText('1 declaration on record');
  await expect(declared.locator('tbody tr td')).toHaveText([FY, ON, v.pan ?? '', file]);
  const rows = await declarationsOf(t, v.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ pan: v.pan, financialYear: FY, goodsCarriageConfirmed: true, declaredOn: ON, evidenceDocumentId: v.evidence?.id, recordedBy: await principalId(t, userOf(t, 'finance')), vendorName: v.name });
  await page.reload();
  const declarations = section(page, '194C\\(6\\) transporter declarations');
  await expect(declarations.locator('p.showing')).toHaveText('1 declaration on record');
  await expect(declarations.locator('tbody tr')).toHaveCount(1);
  await expect(declarations.locator('tbody tr td')).toHaveText([FY, ON, v.pan ?? '', file]);
});

test('T-VEN-066 · E1: an unticked confirmation is refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await fill(page, { on: ON, evidence: v.evidence?.fileName ?? '', confirm: false });
  await press(page, record(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText('The declaration has to confirm the goods-carriage condition of s.194C(6).');
  await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
  expect(await declarationsOf(t, v.id)).toEqual([]);
});

test('T-VEN-067 · E2: a malformed financial year crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await fill(page, { year: `${String(Y)}/${String(Y + 1).slice(-2)}`, on: ON, evidence: v.evidence?.fileName ?? '', confirm: true });
  await press(page, record(page));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
      // the contract's own literal (`recordTransporterDeclarationInput`), not built from the year
      await expectFieldRefused(form(page), 'Financial year', 'a financial year, as 2026-27');
    },
  });
  expect(await declarationsOf(t, v.id)).toEqual([]);
  // the server says so in the same words
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'finance')).post<{ code: string; message: string }>(DECLARATIONS(v.id), {
    financialYear: `${String(Y)}/${String(Y + 1).slice(-2)}`,
    declaredOn: ON,
    goodsCarriageConfirmed: true,
    evidenceDocumentId: v.evidence?.id,
  });
  expect([res.status, res.body.code, res.body.message]).toEqual([400, 'VALIDATION_FAILED', 'a financial year, as 2026-27']);
  expect(await declarationsOf(t, v.id)).toEqual([]);
});

test('T-VEN-068 · E2: a date outside the financial year is refused in words', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await fill(page, { on: `${String(Y + 1)}-04-02`, evidence: v.evidence?.fileName ?? '', confirm: true });
  await press(page, record(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText(withRequest(sentence(FY)));
  await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
  expect(await declarationsOf(t, v.id)).toEqual([]);
});

test('T-VEN-069 · E3: the year\'s first and last days are accepted, the day before is refused', async ({ testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const finance = asApi(userOf(t, 'finance'));
  await expectApiNotThrottled();
  // all in the past: the previous financial year (Y-1 to Y) and the one before it (Y-2 to Y-1), Y being the year today's
  // financial year starts in. For 2026-27 that is 2025-26 and 2024-25.
  const PREV = `${String(Y - 1)}-${String(Y).slice(-2)}`;
  const PREV2 = `${String(Y - 2)}-${String(Y - 1).slice(-2)}`;
  const body = (year: string, on: string) => ({ financialYear: year, declaredOn: on, goodsCarriageConfirmed: true, evidenceDocumentId: v.evidence?.id });
  // the day before PREV begins: refused
  const before = await finance.post<{ code: string; message: string }>(DECLARATIONS(v.id), body(PREV, `${String(Y - 1)}-03-31`));
  expect([before.status, before.body.code, before.body.message]).toEqual([409, 'CONFLICT', sentence(PREV)]);
  expect(await declarationsOf(t, v.id)).toEqual([]);
  // PREV's first day, and PREV2's last day (31 March of Y-1): accepted
  const first = await finance.post<{ financialYear: string; declaredOn: string }>(DECLARATIONS(v.id), body(PREV, `${String(Y - 1)}-04-01`));
  expect([first.status, first.body.financialYear, first.body.declaredOn]).toEqual([201, PREV, `${String(Y - 1)}-04-01`]);
  const last = await finance.post<{ financialYear: string; declaredOn: string }>(DECLARATIONS(v.id), body(PREV2, `${String(Y - 1)}-03-31`));
  expect([last.status, last.body.financialYear, last.body.declaredOn]).toEqual([201, PREV2, `${String(Y - 1)}-03-31`]);
  expect((await declarationsOf(t, v.id)).map((d) => [d.financialYear, d.declaredOn])).toEqual([
    [PREV2, `${String(Y - 1)}-03-31`],
    [PREV, `${String(Y - 1)}-04-01`],
  ]);
});

test('T-VEN-070 · A second declaration for the same year is refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  expectStatus(
    await asApi(userOf(t, 'finance')).post(DECLARATIONS(v.id), { financialYear: FY, declaredOn: ON, goodsCarriageConfirmed: true, evidenceDocumentId: v.evidence?.id }),
    201,
    'record the first declaration',
  );
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await fill(page, { on: `${String(Y)}-04-02`, evidence: v.evidence?.fileName ?? '', confirm: true });
  await press(page, record(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText(withRequest(`A declaration for ${FY} is already on record for this vendor.`));
  const rows = await declarationsOf(t, v.id);
  expect(rows.map((d) => [d.financialYear, d.declaredOn])).toEqual([[FY, ON]]);
});

test('T-VEN-071 · A vendor with no PAN, or not at 194C, is refused a declaration', async ({ testId }) => {
  const t = await tenantOf();
  // a 194C vendor with no PAN, and a vendor with no section, each with evidence in the vault
  const noPan = await ownVendor(t, testId, 'Kishore Roadlines', { key: 'nopan', bare: true });
  await setTds(asApi(userOf(t, 'finance')), noPan.id, { tdsSection: '194C', constitution: 'individual' });
  const noPanEvidence = await vaultDoc(t, noPan.id, `no-pan-${noPan.code}.pdf`);
  const noSection = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'nosec' });
  const noSectionEvidence = await vaultDoc(t, noSection.id, `no-section-${noSection.code}.pdf`);
  const finance = asApi(userOf(t, 'finance'));
  await expectApiNotThrottled();
  const body = (evidence: string) => ({ financialYear: FY, declaredOn: ON, goodsCarriageConfirmed: true, evidenceDocumentId: evidence });
  const a = await finance.post<{ code: string; message: string }>(DECLARATIONS(noPan.id), body(noPanEvidence.id));
  expect([a.status, a.body.code, a.body.message]).toEqual([409, 'CONFLICT', 'A 194C(6) declaration is furnished with a PAN, and this vendor has none on record.']);
  const b = await finance.post<{ code: string; message: string }>(DECLARATIONS(noSection.id), body(noSectionEvidence.id));
  expect([b.status, b.body.code, b.body.message]).toEqual([409, 'CONFLICT', 'A transporter declaration applies only to a vendor deducted under 194C — set its section first.']);
  expect(await declarationsOf(t, noPan.id)).toEqual([]);
  expect(await declarationsOf(t, noSection.id)).toEqual([]);
});

test('T-VEN-072 · Evidence registered against another vendor is refused', async ({ testId }) => {
  const t = await tenantOf();
  const krl = await transporter(t, testId, { evidence: false });
  const sfb = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const theirs = await vaultDoc(t, sfb.id, `sfb-${sfb.code}.pdf`);
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'finance')).post<{ code: string; message: string }>(DECLARATIONS(krl.id), { financialYear: FY, declaredOn: ON, goodsCarriageConfirmed: true, evidenceDocumentId: theirs.id });
  expect([res.status, res.body.code, res.body.message]).toEqual([
    409,
    'CONFLICT',
    "The evidence has to be a document registered in the vault against this vendor — register it under Documents with the vendor's id.",
  ]);
  expect(await declarationsOf(t, krl.id)).toEqual([]);
});

test('T-VEN-073 · A declaration exempts every 194C payment for the year, and cannot be withdrawn', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await payTenantOf();
  const v = await transporter(t, testId);
  const finance = asApi(userOf(t, 'finance'));
  const made = expectStatus(
    await finance.post<{ id: string }>(DECLARATIONS(v.id), { financialYear: FY, declaredOn: ON, goodsCarriageConfirmed: true, evidenceDocumentId: v.evidence?.id }),
    201,
    'record the declaration',
  );
  // an approved order for site cleaning (not transport), a bill of ₹59,000.00 acknowledged
  const bill = await acknowledgedBill(t, v, { description: 'Site cleaning, labour', taxable: '5000000', gst: '900000', billNumber: `KB/${testId}/1` });
  await expectApiNotThrottled();
  const paid = await payBill(t, bill.id, `UTR ${testId}`);
  expect(paid.status, paid.text).toBe(201);
  const row = await paymentOfBill(t, bill.id);
  // no route withdraws or edits a declaration, and the table grants the API's role only SELECT and INSERT
  const withdraw = await finance.del<{ code?: string }>(`${DECLARATIONS(v.id)}/${made.id}`);
  const grants = await db.one(
    `SELECT has_table_privilege('app_runtime', 'procurement.transporter_declarations', 'SELECT') AS s,
            has_table_privilege('app_runtime', 'procurement.transporter_declarations', 'INSERT') AS i,
            has_table_privilege('app_runtime', 'procurement.transporter_declarations', 'UPDATE') AS u,
            has_table_privilege('app_runtime', 'procurement.transporter_declarations', 'DELETE') AS d`,
  );
  await bug('RPT-D-19', {
    symptom: async () => {
      expect([row?.tds, row?.reason, row?.section]).toEqual(['0', 'transporter_declaration', '194C']);
      expect(withdraw.status).toBe(404);
      expect([grants['s'], grants['i'], grants['u'], grants['d']]).toEqual([true, true, false, false]);
      expect(await declarationsOf(t, v.id)).toHaveLength(1);
    },
    fixed: async () => {
      // the CA's M2.5 rule is not written yet: what can be asserted is that the exemption no longer covers a non-transport payment
      expect(row?.reason).not.toBe('transporter_declaration');
      expect(row?.tds).not.toBe('0');
      // The plan's second half, "a declaration can be withdrawn with a trail", is asserted once RPT-D-19's fix names its
      // route or record: until then any assertion here (a DELETE route, a grant) would fail a fix that withdraws another way.
      // The symptom above holds that half today (no DELETE or UPDATE grant, no route).
    },
  });
});

test('T-VEN-074 · E4: any staff login can record a declaration', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  await expectApiNotThrottled();
  for (const role of ['sales', 'zero'] as const) {
    const v = await transporter(t, testId, { key: role });
    const res = await asApi(userOf(t, role)).post<{ id?: string; code?: string; message?: string }>(DECLARATIONS(v.id), {
      financialYear: FY,
      declaredOn: ON,
      goodsCarriageConfirmed: true,
      evidenceDocumentId: v.evidence?.id,
    });
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect(await declarationsOf(t, v.id), role).toEqual([]);
    };
    await bug('RPT-B-1', {
      symptom: async () => {
        // N-01's Expected also refuses writes in a module not held: if N-01 closes first these roles are refused
        // here already. That branch is unobserved (N-01 is open).
        if (!isOpen('N-01')) {
          await refused();
          return;
        }
        expect(res.status, role).toBe(201);
        expect((await declarationsOf(t, v.id)).map((d) => d.financialYear), role).toEqual([FY]);
      },
      fixed: refused,
    });
  }
});

test('T-VEN-075 · E5: the declaration form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'), 'web', { dead: true });
  await page.goto(`/vendors/${v.id}`);
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(form(page)).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-VEN-076 · E7: a double click records one declaration', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  await fill(page, { on: ON, evidence: v.evidence?.fileName ?? '', confirm: true });
  const posts = watchPosts(page);
  await page.route(
    (url) => url.pathname === `/vendors/${v.id}`,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await record(page).dblclick();
  await expect(form(page).getByRole('button', { name: 'Recording…' })).toBeDisabled();
  await posts.settled();
  await expectNotThrottled(page);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  // one POST: "Recorded…". Two (the second click got through before the button was disabled): the year is on record,
  // so the second is refused and that refusal is the form's last word. Either way there is one declaration.
  if (posts.count() === 1) {
    await expect(confirmationOf(form(page))).toHaveText(recorded(FY));
  } else {
    expect(posts.count()).toBe(2);
    await expect(refusalOf(form(page)).locator('.t')).toHaveText(withRequest(`A declaration for ${FY} is already on record for this vendor.`));
  }
  expect(await declarationsOf(t, v.id)).toHaveLength(1);
});

test('T-VEN-077 · E8: a refused declaration keeps the typed date and evidence', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await openForm(page, v.id);
  const outside = `${String(Y + 1)}-04-02`;
  await fill(page, { on: outside, evidence: v.evidence?.fileName ?? '', confirm: true });
  await press(page, record(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText(withRequest(sentence(FY)));
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(dated(page)).toHaveValue('');
      await expect(box(page)).not.toBeChecked();
      await expect(evidenceSelect(page)).toHaveValue('');
    },
    fixed: async () => {
      await expect(dated(page)).toHaveValue(outside);
      await expect(box(page)).toBeChecked();
      // a select is not re-seeded from the typed value while CF-MNY-03 (the Choice reset) is open
      if (!isOpen('CF-MNY-03')) await expect(evidenceSelect(page)).toHaveValue(v.evidence?.id ?? '');
    },
  });
  expect(await declarationsOf(t, v.id)).toEqual([]);
});

test('T-VEN-105 · At 375 px, the vendor record\'s forms stack and stay usable', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = await transporter(t, testId);
  const page = await asUser(userOf(t, 'finance'));
  await page.setViewportSize({ width: 375, height: 812 });
  await openForm(page, v.id);
  await expectNotThrottled(page);
  // the page does not scroll sideways
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
  // the fields stack, each as wide as the form
  const f = await form(page).boundingBox();
  const y = await yearField(page).boundingBox();
  const d = await dated(page).boundingBox();
  const e = await evidenceSelect(page).boundingBox();
  if (f === null || y === null || d === null || e === null) throw new Error('a field of the declaration form has no box');
  expect(d.y).toBeGreaterThan(y.y + y.height - 1);
  expect(e.y).toBeGreaterThan(d.y + d.height - 1);
  for (const [name, b] of [['Financial year', y], ['Dated', d], ['Evidence', e]] as const) {
    expect(b.width, name).toBeGreaterThanOrEqual(f.width - 4);
    expect(b.x, name).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width, name).toBeLessThanOrEqual(375);
  }
  // the checkbox and the button are reachable
  await box(page).scrollIntoViewIfNeeded();
  await record(page).scrollIntoViewIfNeeded();
  for (const control of [box(page), record(page)]) {
    await expect(control).toBeVisible();
    const b = await control.boundingBox();
    expect(b === null ? -1 : b.x + b.width).toBeLessThanOrEqual(375);
  }
  await fill(page, { on: ON, evidence: v.evidence?.fileName ?? '', confirm: true });
  await press(page, record(page));
  await expect(confirmationOf(form(page))).toHaveText(recorded(FY));
  expect((await declarationsOf(t, v.id)).map((x) => x.financialYear)).toEqual([FY]);
});
