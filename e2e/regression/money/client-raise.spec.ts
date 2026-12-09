import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { rerouteActionsToDead } from '../support/dead-api';
import { db, companyVersion } from '../support/db';
import { expectStatus } from '../support/api';
import { gstin, isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  ownWorld,
  BEFORE_CATALOGUE,
  freshWorld,
  refusedBeforeCatalogue,
  as,
  userOf,
  formDrawnForRole,
  reachesModule,
  listCard,
  refusedInput,
  open,
  pane,
  fact,
  inr,
  stripRequired,
  refusalOf,
  expectNoCrash,
  waitAnswered,
  openRaiseForm,
  fillRaise,
  raiseButton,
  w6Fields,
  raiseViaUi,
  invoiceById,
  invoiceCount,
  invoiceSeries,
  nextNumber,
} from './_helpers';

/**
 * T-MNY-121 to -139: raising a tax invoice (Money › Client billing › Raise an
 * invoice, `money/client-billing/forms.tsx`). W6 to W8 are the plan's worked
 * figures: GST heads kept to the paise (CA-02), Sec 170 on the total.
 * Provisional until the CA sign-off (ADR-0014).
 *
 * Own tenant per worker; one worker runs its tests one at a time, so NEXT(INV)
 * read before a raise is the number the raise takes.
 */

const world = ownWorld('raise');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();

async function expectNoNewInvoice(w: Awaited<ReturnType<typeof world>>, before: { invoices: number; last: number }): Promise<void> {
  expect(await invoiceCount(w)).toBe(before.invoices);
  expect((await invoiceSeries(w)).last).toBe(before.last);
}

async function snapshot(w: Awaited<ReturnType<typeof world>>): Promise<{ invoices: number; last: number }> {
  return { invoices: await invoiceCount(w), last: (await invoiceSeries(w)).last };
}

test('T-MNY-121 · Raise an invoice within the state: CGST + SGST and Sec 170 round-off (W6)', async ({ asUser }) => {
  const w = await world();
  const number = await nextNumber(w, 'tax_invoice');
  const page = await asUser(userOf(w.tenant, 'finance'));
  // the recipient's address the invoice is issued with (O-03): typed here, kept on the invoice, shown on it
  const address = 'Plot 4, Baner Road, Pune 411045';
  const id = await raiseViaUi(page, w, { address });
  await expectNotThrottled(page);
  await expect(page).toHaveURL(new RegExp(`/money/client-billing\\?invoice=${id}$`));
  const check = async (): Promise<void> => {
    const p = pane(page);
    await expect(p.locator('h2.pane-t')).toContainText(`Tax invoice ${number}`);
    await expect(fact(p, 'Billed to')).toContainText(address);
    await expect(p.locator('h2.pane-t .pill')).toHaveText('Draft');
    await expect(p.getByText('Draft: provisional rates', { exact: true })).toBeVisible();
    await expect(fact(p, 'Place of supply')).toHaveText('27 · within the state');
    await expect(fact(p, 'Taxable value')).toHaveText('₹10,000.50');
    await expect(fact(p, 'GST at 18%')).toContainText('₹900.05 + ₹900.05');
    await expect(fact(p, 'GST at 18%').locator('.pill')).toHaveText('Provisional');
    await expect(fact(p, 'Round off')).toHaveText('₹0.40');
    await expect(fact(p, 'Invoice total')).toHaveText('₹11,801.00');
    await expect(fact(p, 'Due')).toContainText('₹11,801.00');
  };
  await check();
  await page.reload();
  await check();
  const row = await invoiceById(w, id);
  expect([row.taxable, row.gstRateBp, row.cgst, row.sgst, row.igst, row.roundOff, row.total]).toEqual(['1000050', 1800, '90005', '90005', '0', '40', '1180100']);
  expect([row.supplyType, row.provisional, row.state, row.number]).toEqual(['intra_state', true, 'issued', number]);
  expect(row.clientGstin).toBe(gstin(`client:${w.tenant.slug}`, '27'));
  expect(await db.value(`SELECT client_address FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, id])).toBe(address);
});

test('T-MNY-122 · Raise across states: IGST (W7)', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await raiseViaUi(page, w, { state: '29' });
  const p = pane(page);
  await expect(fact(p, 'Place of supply')).toHaveText('29 · across states');
  await expect(fact(p, 'GST at 18%')).toContainText('IGST — the site is in another state');
  await expect(fact(p, 'GST at 18%')).toContainText('₹1,800.09');
  await expect(fact(p, 'Round off')).toHaveText('₹0.41');
  await expect(fact(p, 'Invoice total')).toHaveText('₹11,801.00');
  const row = await invoiceById(w, id);
  expect([row.igst, row.cgst, row.sgst, row.roundOff, row.total, row.supplyType]).toEqual(['180009', '0', '0', '41', '1180100', 'inter_state']);
});

test('T-MNY-123 · Raise: Sec 170 rounds down below fifty paise (W8)', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await raiseViaUi(page, w, { taxable: '10,000.20' });
  const p = pane(page);
  await expect(fact(p, 'Round off')).toHaveText(inr('-24'));
  await expect(fact(p, 'Invoice total')).toHaveText('₹11,800.00');
  const row = await invoiceById(w, id);
  expect([row.cgst, row.sgst, row.roundOff, row.total]).toEqual(['90002', '90002', '-24', '1180000']);
});

test('T-MNY-124 · Raise E1: no project', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await stripRequired(form.locator('select[name="projectId"]'));
  await fillRaise(form, w6Fields(w, { project: undefined }));
  await form.locator('select[name="projectId"]').selectOption({ index: 0 });
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Choose the project this invoice bills.');
  await expectNoNewInvoice(w, before);
});

test('T-MNY-125 · Raise E1: missing dates', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await stripRequired(form.locator('input[name="invoiceDate"]'));
  await fillRaise(form, w6Fields(w, { dated: '' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('The invoice date and the date payment is expected are both required.');
  await expectNoNewInvoice(w, before);
});

test('T-MNY-126 · Raise E1: missing taxable value', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await stripRequired(form.locator('input[name="taxableAmount"]'));
  await fillRaise(form, w6Fields(w, { taxable: '' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Taxable value: nothing was entered');
  await expectNoNewInvoice(w, before);
});

test('T-MNY-127 · Raise E2: a place of supply in letters', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { state: 'MH' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await waitAnswered(page, form);
  await refusedInput(page, form, 'A place of supply is a two-digit state code, the way a GSTIN begins.', async () => {
    await expect(form.locator('input[name="placeOfSupply"]')).toHaveValue('MH');
  });
  await expectNoNewInvoice(w, before);
});

test('T-MNY-128 · Raise E2: a malformed client GSTIN', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { gstin: '27AABCU9603R1Z' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await waitAnswered(page, form);
  await refusedInput(page, form, 'not a valid GSTIN', async () => {
    await expect(form.locator('input[name="clientGstin"]')).toHaveValue('27AABCU9603R1Z');
  });
  await expectNoNewInvoice(w, before);
});

test('T-MNY-129 · Raise E2: a decimal comma multiplies the invoice', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { taxable: '3850,50' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
      const id = new URL(page.url()).searchParams.get('invoice') ?? '';
      expect((await invoiceById(w, id)).taxable).toBe('38505000');
    },
    fixed: async () => {
      await expect(refusalOf(form).or(page.locator('main aside.pane')).first()).toBeVisible();
      if (page.url().includes('invoice=')) {
        const id = new URL(page.url()).searchParams.get('invoice') ?? '';
        expect((await invoiceById(w, id)).taxable).toBe('385050');
      } else {
        await expect(refusalOf(form)).toContainText('use a point for decimals');
        await expectNoNewInvoice(w, before);
      }
    },
  });
});

test('T-MNY-130 · Raise E2: `3,85,000/-` is read, or the message says what is accepted', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { taxable: '3,85,000/-' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusalOf(form)).toContainText('Taxable value: "3,85,000/-" is not a number');
      await expect(refusalOf(form)).not.toContainText('for example');
      await expectNoNewInvoice(w, before);
    },
    fixed: async () => {
      await expect(refusalOf(form).or(page.locator('main aside.pane')).first()).toBeVisible();
      if (page.url().includes('invoice=')) {
        const id = new URL(page.url()).searchParams.get('invoice') ?? '';
        expect((await invoiceById(w, id)).taxable).toBe('38500000');
      } else {
        await expect(refusalOf(form)).toContainText('for example');
      }
    },
  });
});

test('T-MNY-131 · Raise E3: a taxable value of zero', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { taxable: '0' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await waitAnswered(page, form);
  await refusedInput(page, form, 'An invoice needs a taxable value above nothing.', async () => {
    await expect(form.locator('input[name="taxableAmount"]')).toHaveValue('0');
  });
  await expectNoNewInvoice(w, before);
});

test('T-MNY-132 · Raise E3: payment expected before the invoice date', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { dated: T, expected: isoDate(-1) }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Payment cannot be expected before the invoice is dated.');
  await expectNoNewInvoice(w, before);
});

test('T-MNY-133 · Raise E3: an invoice dated before the catalogue', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { dated: BEFORE_CATALOGUE, expected: '2026-04-30', certified: '' }));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText(refusedBeforeCatalogue('no rate for gst_works_contract in force on 2026-03-31. The rates here begin on 2026-04-01, so a document this early has no rate to compute with.', 'A tax invoice'));
  await expectNoNewInvoice(w, before);
});

test('T-MNY-134 · Raise E3: without the firm\'s GSTIN, no tax invoice', async ({ asUser }, testInfo) => {
  const fw = await freshWorld(testInfo, 'nogstin', ['admin', 'finance']);
  expectStatus(await as(fw, 'admin').put('/api/v1/settings/company', { expectedVersion: await companyVersion(fw.tenant.id), gstin: '' }), [200, 204], 'clear the GSTIN');
  const before = await snapshot(fw);
  const page = await asUser(userOf(fw.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(fw));
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText("A tax invoice carries the organisation's GSTIN, and none is recorded — Settings › Company.");
  await expectNoNewInvoice(fw, before);
});

test('T-MNY-135 · Raise E4: roles without `approve_payment`', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  // both hold Client billing without `approve_payment` (sales no longer holds the module: N-06)
  for (const role of ['proc', 'site'] as const) {
    const before = await snapshot(w);
    const body = { projectId: w.project.id, invoiceDate: T, expectedOn: isoDate(30), certifiedOn: null, description: 'x', taxableAmount: '1000050', placeOfSupply: '27', clientGstin: null };
    const res = await as(w, role).post('/api/v1/money/client-invoices', body);
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot raise invoices.' });
    await expectNoNewInvoice(w, before);
    const page = await asUser(userOf(w.tenant, role));
    await open(page, '/money/client-billing?new=1');
    await expectNotThrottled(page);
    await formDrawnForRole(page.locator('#raise form'), role, { card: listCard(page), reaches: await reachesModule(w, role, 'client_billing') });
  }
});

test('T-MNY-136 · Raise E5: API unreachable', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w));
  await rerouteActionsToDead(page, 'web');
  await raiseButton(form).click();
  await expect(refusalOf(form)).toContainText('The API is not reachable. Nothing was saved.');
  await expectNoCrash(page);
  await expectNoNewInvoice(w, before);
});

test('T-MNY-137 · Raise E7: a double click raises one invoice', async ({ asUser }) => {
  const w = await world();
  const before = await snapshot(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w));
  await raiseButton(form).dblclick();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  expect(await invoiceCount(w)).toBe(before.invoices + 1);
  expect((await invoiceSeries(w)).last).toBe(before.last + 1);
});

test('T-MNY-138 · Raise E8: a refusal keeps all eight fields', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRaiseForm(page);
  const fields = w6Fields(w, { dated: T, expected: isoDate(-1) });
  await fillRaise(form, fields);
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Payment cannot be expected before the invoice is dated.');
  const names = ['taxableAmount', 'placeOfSupply', 'invoiceDate', 'expectedOn', 'certifiedOn', 'clientGstin'] as const;
  await bug('CF-PO-12', {
    symptom: async () => {
      for (const n of names) await expect(form.locator(`input[name="${n}"]`), n).toHaveValue('');
      await expect(form.locator('textarea[name="description"]')).toHaveValue('');
      await expect(form.locator('select[name="projectId"]')).not.toHaveValue(w.project.id);
    },
    fixed: async () => {
      await expect(form.locator('input[name="taxableAmount"]')).toHaveValue('10,000.50');
      await expect(form.locator('input[name="placeOfSupply"]')).toHaveValue('27');
      await expect(form.locator('input[name="invoiceDate"]')).toHaveValue(T);
      await expect(form.locator('input[name="expectedOn"]')).toHaveValue(isoDate(-1));
      await expect(form.locator('input[name="certifiedOn"]')).toHaveValue(String(fields.certified));
      await expect(form.locator('input[name="clientGstin"]')).toHaveValue(String(fields.gstin));
      await expect(form.locator('textarea[name="description"]')).toHaveValue(String(fields.description));
      await expect(form.locator('select[name="projectId"]')).toHaveValue(w.project.id);
    },
  });
});

test('T-MNY-139 · Raising from a project\'s Client billing stays in the project', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const base = `/projects/${w.project.id}/client-billing`;
  const form = await openRaiseForm(page, base);
  await expect(form.locator('select[name="projectId"] option:not([value=""])')).toHaveCount(1);
  await fillRaise(form, w6Fields(w));
  await raiseButton(form).click();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const id = new URL(page.url()).searchParams.get('invoice') ?? '';
  expect((await db.value(`SELECT project_id::text FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, id]))).toBe(w.project.id);
  await bug('CF-MNY-13', {
    symptom: async () => {
      expect(new URL(page.url()).pathname).toBe('/money/client-billing');
    },
    fixed: async () => {
      expect(new URL(page.url()).pathname).toBe(`/projects/${w.project.id}/client-billing`);
    },
  });
});
