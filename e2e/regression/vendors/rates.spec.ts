import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { freshTenant, type Tenant } from '../support/tenants';
import { makeProject, pendingOrder } from '../orders/_helpers';
import { openColumns } from '../money/_helpers';
import { addStaff } from '../orders/_helpers';
import {
  CONTRACTS,
  LIBRARY,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  WIDE,
  addTrade,
  asApi,
  NO_PERMISSION_MESSAGE,
  NO_PERMISSION_NOTICE,
  expectPageRefused,
  expectReasonShown,
  watchPosts,
  bug,
  chip,
  chooseFilter,
  columnHeads,
  confirmationOf,
  contractCounts,
  contractNumbers,
  contractsNumbered,
  ductItem,
  elementHydrated,
  emptyState,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  formHydrated,
  goesTo,
  isOpen,
  isoDate,
  itemsOf,
  open,
  ownTenantOnce,
  ownVendor,
  pagerLine,
  plantEvening,
  press,
  rateTable,
  recordContract,
  refusalOf,
  statOf,
  sub,
  uniqueCode,
  userOf,
  type RateItem,
  type VendorRef,
} from './_helpers';

/**
 * T-VEN-078…102: Buying › Agreed rates (`/vendors/rate-contracts`): the library, "Agree a rate", and the contract
 * behind each row.
 *
 * The library lists the items of ACTIVE contracts (`rate-library.ts`, `WHERE c.status = 'active'`), whatever their
 * dates, so the dates only matter to the deviation check; they are relative to today (helpers' header).
 * The main tenant has HVAC, CIVIL and JOINERY as trade packages and no ELEC, which T-VEN-085 and T-VEN-094 name.
 */

test.describe.configure({ mode: 'default' });

const mainOf = ownTenantOnce('vendors-rates', ['admin', 'proc', 'finance', 'sales', 'zero'], async (t) => {
  for (const code of ['HVAC', 'CIVIL', 'JOINERY']) await addTrade(t, code);
});
const emptyOf = ownTenantOnce('vendors-rates-empty', ['admin', 'proc']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await mainOf();
  await emptyOf();
});

const HAS_NAME = 'M/s. Himanil Air Systems Private Limited';

const form = (page: Page): Locator => page.locator('#agree-rate form');
const recordButton = (page: Page): Locator => form(page).getByRole('button', { name: 'Record contract', exact: true });
const rowOf = (page: Page, text: string): Locator => rateTable(page).locator('tbody tr').filter({ hasText: text });

/** The first cell (the item) of every row, its first line: the description. */
const itemNames = async (page: Page): Promise<string[]> => {
  await expect(rateTable(page).or(emptyState(page))).toBeVisible();
  return rateTable(page)
    .locator('tbody tr')
    .evaluateAll((trs) => trs.map((tr) => ((tr.querySelector('td:not(.check)') as HTMLElement).innerText.split('\n')[0] ?? '').trim()));
};

interface Contract {
  vendor?: VendorRef | undefined;
  number?: string | undefined;
  title?: string | undefined;
  status?: 'draft' | 'active' | undefined;
  terms?: string | undefined;
  trade?: string | undefined;
  unit?: string | undefined;
  description?: string | undefined;
  rate?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

async function openAgree(page: Page): Promise<void> {
  await open(page, '/vendors/rate-contracts?new=1');
  await expect(form(page)).toBeVisible();
  await formHydrated(recordButton(page));
}

const vendorLabel = (v: VendorRef): string => `${v.name} · ${v.code}`;

async function fillContract(page: Page, c: Contract): Promise<void> {
  const f = form(page);
  if (c.vendor !== undefined) await f.locator('select[name="vendorId"]').selectOption({ label: vendorLabel(c.vendor) });
  if (c.number !== undefined) await f.getByLabel('Contract number', { exact: true }).fill(c.number);
  if (c.title !== undefined) await f.getByLabel('Title', { exact: true }).fill(c.title);
  if (c.status !== undefined) await f.getByLabel('Status', { exact: true }).selectOption(c.status);
  if (c.terms !== undefined) await f.getByLabel('Payment terms', { exact: true }).fill(c.terms);
  if (c.trade !== undefined) await f.getByLabel('Trade', { exact: true }).fill(c.trade);
  if (c.unit !== undefined) await f.getByLabel('Unit', { exact: true }).fill(c.unit);
  if (c.description !== undefined) await f.getByLabel('What is contracted', { exact: true }).fill(c.description);
  if (c.rate !== undefined) await f.getByLabel('Contracted rate', { exact: true }).fill(c.rate);
  if (c.from !== undefined) await f.getByLabel('Valid from', { exact: true }).fill(c.from);
  if (c.to !== undefined) await f.getByLabel('Valid to', { exact: true }).fill(c.to);
}

/** The plan's usual contract: HVAC ducting at ₹850.00 per m, in force today. */
function duct(vendor: VendorRef, number: string, over: Contract = {}): Contract {
  return {
    vendor,
    number,
    title: 'HVAC ducting 2026-27',
    status: 'active',
    trade: 'HVAC',
    unit: 'm',
    description: 'GI rectangular duct, 24 gauge',
    rate: '850.00',
    from: isoDate(-30),
    to: isoDate(300),
    ...over,
  };
}

const recordedText = (number: string, v: VendorRef, trade: string): string => `Recorded ${number} for ${v.name}. Every purchase-order line naming ${trade} for this vendor is now measured against it.`;

const mainVendor = async (testId: string, key = '', base = HAS_NAME): Promise<{ t: Tenant; v: VendorRef }> => {
  const t = await mainOf();
  return { t, v: await ownVendor(t, testId, base, { key, state: '29' }) };
};

const numberOf = (testId: string, key = ''): string => uniqueCode('RC', `${testId}${key}`, 40);

test('T-VEN-078 · Agreed rates renders its library, stats and "Agree a rate"', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  await addTrade(t, 'HVAC');
  const has = await ownVendor(t, testId, HAS_NAME);
  const validTo = isoDate(300);
  await recordContract(t, has.id, 'RC-HVAC-01', [ductItem({ validTo })]);
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All agreed rates');
  await expect(sub(page)).toHaveText('agreed rate against what was last ordered and what the BOQ carries · 1 item');
  await expect(statOf(page, 'Items ordered above the agreed rate').locator('.v')).toHaveText('0');
  await expect(statOf(page, 'Items ordered above the agreed rate').locator('.n')).toHaveText('every order at or under its agreed rate');
  await expect(statOf(page, 'Agreed rates on file').locator('.v')).toHaveText('1');
  await expect(statOf(page, 'Agreed rates on file').locator('.n')).toHaveText('1 contract · 1 vendor');
  await expect(statOf(page, 'Agreed rates never ordered against').locator('.v')).toHaveText('1');
  await expect(statOf(page, 'Agreed rates never ordered against').locator('.n')).toHaveText('GI rectangular duct');
  expect(await columnHeads(page)).toEqual(['Item', 'BOQ rate', 'Agreed rate', 'Last ordered', 'Check']);
  const row = rowOf(page, 'RC-HVAC-01');
  await expect(rateTable(page).locator('tbody tr')).toHaveCount(1);
  await expect(row.locator('td:not(.check)').nth(0)).toContainText('GI rectangular duct, 24 gauge');
  await expect(row.locator('td:not(.check)').nth(0).locator('.sub:not(.alt)')).toHaveText(`HVAC · per m · RC-HVAC-01 · to ${validTo}`);
  await expect(row.locator('td:not(.check)').nth(2)).toContainText('₹850.00');
  await expect(row.locator('td:not(.check)').nth(2).locator('.sub')).toHaveText(has.name);
  await expect(row.locator('td:not(.check)').nth(4)).toHaveText('Not ordered yet');
  await expect(page.locator('main').getByText('How a rate is checked')).toBeVisible();
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Agree a rate' })).toHaveAttribute('href', '/vendors/rate-contracts?new=1#agree-rate');
  const lib = expectStatus(await asApi(userOf(t, 'proc')).get<{ summary: { items: number } }>(`${LIBRARY}?limit=5`), 200, 'rate library');
  expect(lib.summary.items).toBe(1);
});

test('T-VEN-079 · L1: the empty library', async ({ asUser }) => {
  const t = await emptyOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All agreed rates');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No agreed rate on file');
  await expect(emptyState(page).getByRole('link', { name: 'Agree a rate' })).toHaveAttribute('href', '/vendors/rate-contracts?new=1#agree-rate');
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
  await expect(page.locator('main details.fwrap')).toHaveCount(0);
});

test('T-VEN-080 · "Agree a rate" form: picker, fields and the Draft default', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v: has } = await mainVendor(testId, 'has');
  const sfb = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors/rate-contracts');
  await page.locator('main header.pgh').getByRole('link', { name: 'Agree a rate' }).click();
  await expect(page).toHaveURL(/\/vendors\/rate-contracts\?new=1#agree-rate$/);
  await expect(form(page)).toBeVisible();
  const options = await form(page).locator('select[name="vendorId"] option').allTextContents();
  expect(options[0]).toBe('—');
  expect(options).toContain(vendorLabel(has));
  expect(options).toContain(vendorLabel(sfb));
  const status = form(page).getByLabel('Status', { exact: true });
  await bug('CF-PO-09', {
    symptom: async () => {
      // the default is Draft, the very default that makes a plain save a contract that prices nothing
      await expect(status).toHaveValue('draft');
      await expect(status.locator('option:checked')).toHaveText('Draft — not yet in force, prices nothing');
    },
    fixed: async () => {
      // CF-PO-09's Expected allows an Active default: what both readings share is a Status control holding one of the two
      expect(['draft', 'active']).toContain(await status.inputValue());
    },
  });
  for (const label of ['Vendor', 'Contract number', 'Title', 'Payment terms', 'Trade', 'Unit', 'What is contracted', 'Contracted rate', 'Valid from', 'Valid to']) {
    await expect(form(page).locator('label', { hasText: new RegExp(`^${label}$`) }), label).toHaveCount(1);
  }
});

test('T-VEN-081 · A rate saved at the default status is claimed as in force, and is never shown or used', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { status: undefined, title: 'HVAC ducting 2026-27' }));
  const defaultShown = await form(page).getByLabel('Status', { exact: true }).inputValue();
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  const notice = confirmationOf(form(page));
  await expect(notice).toBeVisible();
  const said = (await notice.innerText()).trim();
  const stored = (await contractsNumbered(t, number)).map((c) => c.status);
  await open(page, '/vendors/rate-contracts');
  await bug('CF-PO-09', {
    symptom: async () => {
      // the default is Draft, so the contract is stored as a draft; the message claims it is in force, and it is never listed
      expect(defaultShown).toBe('draft');
      expect(stored).toEqual(['draft']);
      expect(said).toBe(recordedText(number, v, 'HVAC'));
      await expect(rateTable(page).or(emptyState(page)).first()).toBeVisible();
      await expect(page.getByText(number)).toHaveCount(0);
    },
    fixed: async () => {
      // the plan gives no exact wording: the message must still say a contract was recorded, and must no longer claim
      // that the draft is already measuring orders
      expect(said).toContain(`Recorded ${number}`);
      // what both readings of the fix share: the contract is saved and listed, and the message promises pricing only if
      // the contract is in force (a draft default, or an Active one)
      expect(stored).toHaveLength(1);
      if (stored[0] === 'draft') {
        expect(said).not.toContain('now measured against it');
        await expect(rowOf(page, number)).toContainText(/draft/i);
      }
      await expect(rowOf(page, number)).toHaveCount(1);
    },
  });
});

test('T-VEN-082 · An Active contract is recorded and listed', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const from = isoDate(-30);
  const to = isoDate(300);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { from, to }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(form(page))).toHaveText(recordedText(number, v, 'HVAC'));
  const [contract] = await contractsNumbered(t, number);
  expect(contract).toMatchObject({ status: 'active', vendorId: v.id, title: 'HVAC ducting 2026-27' });
  expect(await itemsOf(t, contract?.id ?? '')).toEqual([{ tradeCode: 'HVAC', description: 'GI rectangular duct, 24 gauge', uom: 'm', contractRate: '85000', validFrom: from, validTo: to }]);
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expect(rowOf(page, number)).toHaveCount(1);
  await expect(rowOf(page, number).locator('td:not(.check)').nth(2)).toContainText('₹850.00');
  await page.reload();
  await expect(rowOf(page, number).locator('td:not(.check)').nth(2)).toContainText('₹850.00');
});

test('T-VEN-083 · A lower-case trade is upper-cased', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { trade: 'hvac' }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(form(page))).toHaveText(recordedText(number, v, 'HVAC'));
  const [contract] = await contractsNumbered(t, number);
  expect((await itemsOf(t, contract?.id ?? '')).map((i) => i.tradeCode)).toEqual(['HVAC']);
});

test('T-VEN-084 · E1: no vendor, no number or title, no trade or dates', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const before = (await contractNumbers(t)).length;
  const page = await asUser(userOf(t, 'proc'));
  const submit = async (c: Contract): Promise<void> => {
    await openAgree(page);
    await fillContract(page, c);
    await form(page).evaluate((f: HTMLFormElement) => {
      f.noValidate = true;
      f.querySelectorAll('[required]').forEach((el) => {
        el.removeAttribute('required');
      });
    });
    await press(page, recordButton(page));
    await expectNotThrottled(page);
  };
  const refusal = async (): Promise<Locator> => refusalOf(form(page)).locator('.t');
  await submit(duct(v, number, { vendor: undefined }));
  await expect(await refusal()).toHaveText('Choose the vendor this contract is with.');
  await submit(duct(v, '', { title: '' }));
  await expect(await refusal()).toHaveText('A contract needs a number and a title.');
  await submit(duct(v, number, { title: '' }));
  await expect(await refusal()).toHaveText('A contract needs a number and a title.');
  const noTrade = 'A contracted rate needs a trade, and the dates it is valid between.';
  await submit(duct(v, number, { trade: '' }));
  await expect(await refusal()).toHaveText(noTrade);
  await submit(duct(v, number, { from: '' }));
  await expect(await refusal()).toHaveText(noTrade);
  await submit(duct(v, number, { to: '' }));
  await expect(await refusal()).toHaveText(noTrade);
  await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
  expect((await contractNumbers(t)).length).toBe(before);
  expect(await contractsNumbered(t, number)).toEqual([]);
});

test('T-VEN-085 · E2: an unknown trade is refused by name', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { trade: 'ELEC' }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText(/^No trade package is coded "ELEC"\. Add it under Settings › Trade packages, or correct the code\. \(VALIDATION_FAILED, request [^)]+\)$/);
  await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
  expect(await contractsNumbered(t, number)).toEqual([]);
});

test('T-VEN-086 · E2: a three-decimal rate is refused with a field key and a machine count', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { rate: '4500.125' }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await bug('D-16', {
    symptom: async () => {
      await expect(refusalOf(form(page)).locator('.t')).toHaveText('contracted rate: "4500.125" has more precision than this field holds (2 decimal places)');
    },
    fixed: async () => {
      // the value and what the field holds, both: the plan's "Contracted rate is rupees and paise" dropped which value was wrong
      await expect(refusalOf(form(page)).locator('.t')).toHaveText('Contracted rate: "4500.125" has more precision than this field holds: rupees and paise, like 4500.13');
    },
  });
  expect(await contractsNumbered(t, number)).toEqual([]);
});

test('T-VEN-087 · E3: Valid to before Valid from is refused in words', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { from: isoDate(300), to: isoDate(-30) }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  const shown = refusalOf(form(page)).locator('.t');
  // only the database CHECK `rate_contract_items_validity_check` stops it: a 400 that names no field (CF-RG-56), not a 500
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'proc')).post<{ code: string; message: string; details?: Array<{ path: string }> }>(CONTRACTS, {
    vendorId: v.id,
    number,
    title: 'HVAC ducting',
    status: 'active',
    items: [ductItem({ validFrom: isoDate(300), validTo: isoDate(-30) })],
  });
  expect([res.status, res.body.code, res.body.message]).toEqual([400, 'VALIDATION_FAILED', 'Some of the submitted values are not valid.']);
  await bug('CF-RG-56', {
    symptom: async () => {
      await expect(shown).toHaveText(/^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/);
      await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      // a contract-side rule is parsed by the client first, so while CF-PRJ-12 is open the page crashes instead
      if (isOpen('CF-PRJ-12')) await expectCrashPage(page);
      else {
        await expectReasonShown(form(page), /valid to|valid from|before/i);
        await expect(refusalOf(form(page))).toContainText('Nothing was saved.');
      }
      // exactly one path under the item, naming validFrom or validTo (a refinement "the end is not before the start" would
      // attach to the later field, validTo, but the plan does not say which)
      expect(res.body.details).toHaveLength(1);
      expect(res.body.details?.[0]?.path).toMatch(/^items\.0\.valid(From|To)$/);
    },
  });
  expect(await contractsNumbered(t, number)).toEqual([]);
});

test('T-VEN-088 · E3: overlapping periods are refused; the adjacent day is accepted', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const base = numberOf(testId);
  await recordContract(t, v.id, `${base}-A`, [ductItem({ validFrom: isoDate(-30), validTo: isoDate(300) })]);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, `${base}-B`, { from: isoDate(290), to: isoDate(390) }));
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toHaveText(
    new RegExp(`^HVAC already has a contracted rate for this vendor covering ${isoDate(290)} to ${isoDate(390)}\\. Close the existing period first — two rates for one vendor, trade and day would make "the contracted rate" ambiguous\\. \\(VALIDATION_FAILED, request [^)]+\\)$`),
  );
  expect(await contractsNumbered(t, `${base}-B`)).toEqual([]);
  expect((await contractCounts(t, v.id)).items).toBe(1);
  // the next day is not an overlap
  await openAgree(page);
  await fillContract(page, duct(v, `${base}-C`, { from: isoDate(301), to: isoDate(600) }));
  await press(page, recordButton(page));
  await expect(confirmationOf(form(page))).toHaveText(recordedText(`${base}-C`, v, 'HVAC'));
  expect(await contractCounts(t, v.id)).toEqual({ contracts: 2, items: 2 });
});

test('T-VEN-089 · E3: a ₹0.00 rate is stored exactly; ₹0.01 too', async ({ testId }) => {
  const { t, v } = await mainVendor(testId);
  await expectApiNotThrottled();
  const base = numberOf(testId);
  for (const [trade, rate] of [
    ['HVAC', '0'],
    ['CIVIL', '1'],
  ] as const) {
    const made = await recordContract(t, v.id, `${base}-${trade}`, [ductItem({ tradeCode: trade, contractRate: rate })]);
    expect((await itemsOf(t, made.id)).map((i) => [i.tradeCode, i.contractRate]), trade).toEqual([[trade, rate]]);
  }
});

test('T-VEN-090 · E3: over-long number, unit or description crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const before = (await contractNumbers(t)).length;
  const page = await asUser(userOf(t, 'proc'));
  const over: Array<[string, Contract, string]> = [
    ['number 41', { number: 'N'.repeat(41) }, 'Contract number'],
    ['unit 25', { unit: 'u'.repeat(25) }, 'Unit'],
    ['description 501', { description: 'd'.repeat(501) }, 'What is contracted'],
  ];
  for (const [what, change, field] of over) {
    await openAgree(page);
    await fillContract(page, duct(v, numberOf(testId, what), change));
    await press(page, recordButton(page));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), what).toHaveCount(0);
        await expectFieldRefused(form(page), field);
      },
    });
  }
  expect((await contractNumbers(t)).length).toBe(before);
});

test('T-VEN-091 · E4: any staff login can agree a rate', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await mainOf();
  for (const role of ['sales', 'zero'] as const) {
    const v = await ownVendor(t, testId, HAS_NAME, { key: role, state: '29' });
    const page = await asUser(userOf(t, role));
    await open(page, '/vendors/rate-contracts?new=1');
    await expectNotThrottled(page);
    await bug('N-01', {
      symptom: async () => {
        await expect(form(page), role).toBeVisible();
      },
      fixed: async () => {
        await expectPageRefused(page, role);
        await expect(form(page), role).toHaveCount(0);
      },
    });
    const viaUi = numberOf(testId, `${role}ui`);
    if (isOpen('N-01')) {
      await formHydrated(recordButton(page));
      await fillContract(page, duct(v, viaUi));
      await press(page, recordButton(page));
      await bug('RPT-B-1', {
        symptom: async () => {
          await expect(confirmationOf(form(page)), role).toHaveText(recordedText(viaUi, v, 'HVAC'));
          expect((await contractsNumbered(t, viaUi)).length, role).toBe(1);
        },
        fixed: async () => {
          await expect(refusalOf(form(page)).locator('.t'), role).toHaveText(NO_PERMISSION_NOTICE);
          expect(await contractsNumbered(t, viaUi), role).toEqual([]);
        },
      });
    }
    await expectApiNotThrottled();
    const viaApi = numberOf(testId, `${role}api`);
    const other = await ownVendor(t, testId, HAS_NAME, { key: `${role}x`, state: '29' });
    const res = await asApi(userOf(t, role)).post<{ id?: string; code?: string; message?: string }>(CONTRACTS, { vendorId: other.id, number: viaApi, title: 'HVAC ducting', status: 'active', items: [ductItem()] });
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect(await contractsNumbered(t, viaApi), role).toEqual([]);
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
        expect((await contractsNumbered(t, viaApi)).length, role).toBe(1);
      },
      fixed: refused,
    });
  }
});

test('T-VEN-092 · E5: "Agree a rate" with the API down', async ({ asUser }) => {
  const t = await mainOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/vendors/rate-contracts?new=1');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(form(page)).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-VEN-093 · E7: a double click records one contract', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number));
  const posts = watchPosts(page);
  await page.route(
    (url) => url.pathname === '/vendors/rate-contracts',
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await recordButton(page).dblclick();
  await expect(form(page).getByRole('button', { name: 'Recording…' })).toBeDisabled();
  await posts.settled();
  await expectNotThrottled(page);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  // one POST: the success. Two (the second click got through before the button was disabled): the number is taken, so
  // the second is refused and that refusal is the form's last word. Either way there is one contract and one rate.
  if (posts.count() === 1) {
    await expect(confirmationOf(form(page))).toHaveText(recordedText(number, v, 'HVAC'));
  } else {
    expect(posts.count()).toBe(2);
    await expect(refusalOf(form(page)).locator('.t')).toHaveText(new RegExp(`^A rate contract numbered "${number}" already exists\\. \\(VALIDATION_FAILED, request [^)]+\\)$`));
  }
  expect(await contractsNumbered(t, number)).toHaveLength(1);
  expect((await contractCounts(t, v.id)).items).toBe(1);
});

test('T-VEN-094 · E8: a refused contract keeps every typed field', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const c = duct(v, number, { trade: 'ELEC', status: 'active', terms: '45 days from the bill' });
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, c);
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(refusalOf(form(page)).locator('.t')).toContainText('No trade package is coded "ELEC".');
  const f = form(page);
  const read = async (): Promise<Record<string, string>> => ({
    vendorId: await f.locator('select[name="vendorId"]').inputValue(),
    number: await f.getByLabel('Contract number', { exact: true }).inputValue(),
    title: await f.getByLabel('Title', { exact: true }).inputValue(),
    status: await f.getByLabel('Status', { exact: true }).inputValue(),
    terms: await f.getByLabel('Payment terms', { exact: true }).inputValue(),
    trade: await f.getByLabel('Trade', { exact: true }).inputValue(),
    unit: await f.getByLabel('Unit', { exact: true }).inputValue(),
    description: await f.getByLabel('What is contracted', { exact: true }).inputValue(),
    rate: await f.getByLabel('Contracted rate', { exact: true }).inputValue(),
    from: await f.getByLabel('Valid from', { exact: true }).inputValue(),
    to: await f.getByLabel('Valid to', { exact: true }).inputValue(),
  });
  await bug('CF-PO-12', {
    symptom: async () => {
      expect(await read()).toEqual({ vendorId: '', number: '', title: '', status: 'draft', terms: '', trade: '', unit: '', description: '', rate: '', from: '', to: '' });
    },
    fixed: async () => {
      const { vendorId, status, ...typed } = await read();
      expect(typed).toEqual({ number, title: 'HVAC ducting 2026-27', terms: '45 days from the bill', trade: 'ELEC', unit: 'm', description: 'GI rectangular duct, 24 gauge', rate: '850.00', from: c.from ?? '', to: c.to ?? '' });
      // the two selects are not re-seeded from the typed values while CF-MNY-03 (the select reset) is open
      if (!isOpen('CF-MNY-03')) expect({ vendorId, status }).toEqual({ vendorId: v.id, status: 'active' });
    },
  });
  expect(await contractsNumbered(t, number)).toEqual([]);
});

test('T-VEN-095 · A contract cannot be listed, activated, edited, withdrawn or deleted from the app', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const number = numberOf(testId);
  const draft = await recordContract(t, v.id, number, [ductItem()], { status: 'draft' });
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  await expect(rateTable(page).or(emptyState(page)).first()).toBeVisible();
  // the controls on the contract's own entry in a contracts list, by name; the rate library's rows are not that list
  const entry = () => page.locator('main tr:not(table[aria-label="Agreed rates"] tr), main li, main article').filter({ hasText: number }).first();
  const offers = async (name: string): Promise<number> => entry().getByRole('button', { name: new RegExp(`^${name}`, 'i') }).or(entry().getByRole('link', { name: new RegExp(`^${name}`, 'i') })).count();
  const NAMES = ['Activate', 'Edit', 'Withdraw', 'Delete'] as const;
  const draftListed = await page.getByText(number).count();
  const onDraft = Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, await offers(n)] as const)));
  // the API can activate it: replace the contract with status active
  const activated = await asApi(userOf(t, 'proc')).put<{ status?: string }>(`${CONTRACTS}/${draft.id}`, { number, title: 'HVAC ducting', status: 'active', items: [ductItem()] });
  expect(activated.status, activated.text).toBe(200);
  await page.reload();
  await expect(rateTable(page).or(emptyState(page)).first()).toBeVisible();
  const onActive = Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, await offers(n)] as const)));
  await bug('CF-PO-09', {
    symptom: async () => {
      expect(draftListed).toBe(0);
      expect(onDraft).toEqual({ Activate: 0, Edit: 0, Withdraw: 0, Delete: 0 });
      expect(onActive).toEqual({ Activate: 0, Edit: 0, Withdraw: 0, Delete: 0 });
      expect((await contractsNumbered(t, number)).map((c) => c.status)).toEqual(['active']);
      await expect(rowOf(page, number)).toHaveCount(1);
    },
    fixed: async () => {
      // the plan names the list's four controls; the draft's entry offers each of them once. (What an active contract
      // offers is not named by the plan, so it is not asserted.)
      expect(onDraft).toEqual({ Activate: 1, Edit: 1, Withdraw: 1, Delete: 1 });
      // and each does what it says, on a second draft. Saved untouched, the rate is the rate: a form holds rupees and the wire paise
      const second = numberOf(testId, 'pressed');
      // a period of its own: a vendor's rates may not overlap, in force or not
      await recordContract(t, v.id, second, [ductItem({ validFrom: isoDate(400), validTo: isoDate(500) })], { status: 'draft' });
      const held = async (): Promise<{ status: string; rate: string }> => {
        const row = await db.one(
          `SELECT c.status, i.contract_rate::text AS rate FROM procurement.rate_contracts c JOIN procurement.rate_contract_items i ON i.contract_id = c.id WHERE c.tenant_id = $1 AND c.number = $2`,
          [t.id, second],
        );
        return { status: String(row['status']), rate: String(row['rate']) };
      };
      const before = await held();
      const line = () => page.locator('main li').filter({ hasText: second });
      await page.reload();
      await elementHydrated(line().getByRole('button', { name: 'Activate' }));
      await line().getByRole('button', { name: 'Edit' }).click();
      await expect(page).toHaveURL(/edit=/);
      const editing = page.locator('#agree-rate form');
      await elementHydrated(editing.getByRole('button', { name: 'Save contract' }));
      await editing.locator('input[name="title"]').fill('Retitled');
      await editing.getByRole('button', { name: 'Save contract' }).click();
      await expect.poll(async () => String((await db.one(`SELECT title FROM procurement.rate_contracts WHERE tenant_id = $1 AND number = $2`, [t.id, second]))['title'])).toBe('Retitled');
      expect(await held(), 'saved untouched, the rate is unchanged').toEqual(before);
      await open(page, '/vendors/rate-contracts');
      await elementHydrated(line().getByRole('button', { name: 'Activate' }));
      await line().getByRole('button', { name: 'Activate' }).click();
      await expect.poll(held).toEqual({ ...before, status: 'active' });
      await expect(line().locator('.pill')).toHaveText('In force');
      await line().getByRole('button', { name: 'Withdraw' }).click();
      await expect.poll(held).toEqual({ ...before, status: 'withdrawn' });
      await page.reload();
      await expect(line().locator('.pill')).toHaveText('Withdrawn');
      await elementHydrated(line().getByRole('button', { name: 'Delete' }));
      await line().getByRole('button', { name: 'Delete' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(line()).toHaveCount(0);
      expect(await contractsNumbered(t, second)).toEqual([]);
    },
  });
});

test('T-VEN-096 · A rate per "sq.ft" does not match a BOQ line in "sqft"', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId, '', 'Sahyadri Fabricators');
  const admin = asApi(userOf(t, 'admin'));
  const prj = await makeProject(t, testId);
  expectStatus(
    await admin.post<{ items: Array<{ uom: string }> }>(`/api/v1/projects/${prj.id}/boq`, {
      lines: [{ section: 'J', itemNo: 1, description: 'Modular wardrobe, laminate finish', uom: 'sqft', quantityWhole: 120, quantityMillionths: 0, rate: '260000', costRate: '210000' }],
    }),
    201,
    'add a BOQ line in sqft',
  );
  const boqUnits = async (): Promise<string[]> =>
    expectStatus(await admin.get<{ items: Array<{ uom: string }> }>(`/api/v1/projects/${prj.id}/boq`), 200, 'read the BOQ').items.map((i) => i.uom);
  const number = numberOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openAgree(page);
  await fillContract(page, duct(v, number, { trade: 'JOINERY', unit: undefined, description: 'Modular wardrobe, laminate finish', rate: '2600.00' }));
  // the unit is typed as free text today; a fix that offers a list is asked for the same unit, "sq.ft"
  const unit = form(page).getByLabel('Unit', { exact: true });
  const control = await unit.evaluate((el) => el.tagName);
  if (control === 'SELECT') {
    // a unit list offers its own spelling for square feet
    const offered = (await unit.locator('option').allTextContents()).find((o) => /sq\.?\s*ft|square\s*f(ee|oo)t/i.test(o));
    expect(offered, 'the unit list offers square feet').toBeDefined();
    await unit.selectOption({ label: offered ?? '' });
  } else await unit.fill('sq.ft');
  await press(page, recordButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(form(page))).toHaveText(recordedText(number, v, 'JOINERY'));
  const [contract] = await contractsNumbered(t, number);
  const stored = (await itemsOf(t, contract?.id ?? ''))[0]?.uom;
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  const subline = await rowOf(page, number).locator('td:not(.check)').nth(0).locator('.sub:not(.alt)').innerText();
  await bug('D-17', {
    symptom: async () => {
      // no unit list, and the unit is stored as typed
      expect(control).toBe('INPUT');
      expect(stored).toBe('sq.ft');
      expect(subline).toContain('per sq.ft');
      // the BOQ line is in the other spelling
      expect(await boqUnits()).toEqual(['sqft']);
      // There is no further observable consequence on this screen: the library matches an order to a rate by vendor and
      // trade, not by unit, so the BOQ rate cell does not change with the spelling. What is observable is the spelling
      // itself, "per sq.ft" beside a BOQ line in "sqft", asserted above.
    },
    fixed: async () => {
      // one unit for both spellings: the rate and the BOQ line carry the same unit (the plan names no canonical spelling)
      expect([stored]).toEqual(await boqUnits());
    },
  });
});

test('T-VEN-097 · After an order at ₹900.00, the library shows the last order and 5.88% above', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  await addTrade(t, 'HVAC');
  const has = await ownVendor(t, testId, HAS_NAME);
  await recordContract(t, has.id, 'RC-HVAC-01', [ductItem()]);
  const po = await pendingOrder(t, { vendorId: has.id, lines: [{ description: 'GI rectangular duct, 24 gauge', hsnSac: '7306', quantityWhole: 15, quantityMillionths: 0, unitRate: '90000', gstRate: 1800, tradeCode: 'HVAC' }] });
  const days = await plantEvening(t, po.id);
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  const row = rowOf(page, 'RC-HVAC-01');
  await expect(row.locator('td:not(.check)').nth(3)).toContainText('₹900.00');
  await expect(row.locator('td:not(.check)').nth(3).locator('a')).toHaveText(po.number);
  await expect(row.locator('td:not(.check)').nth(3).locator('a')).toHaveAttribute('href', `/purchase-orders/${po.id}`);
  const dayShown = (await row.locator('td:not(.check)').nth(3).locator('.sub').innerText()).split(' · ')[1];
  // the order is dated 20:00 UTC the evening before (01:30 IST today); the library prints `created_at::date`, the UTC day
  // (`rate-library.ts:80`), a screen O-14 (exports and the vault) does not cover
  await bug('CF-RG-64', {
    symptom: async () => {
      expect(dayShown).toBe(days.utc);
    },
    fixed: async () => {
      expect(dayShown).toBe(days.ist);
    },
  });
  await expect(row.locator('td:not(.check)').nth(4)).toHaveText('5.88% above');
  await expect(statOf(page, 'Items ordered above the agreed rate').locator('.v')).toHaveText('1');
  await expect(statOf(page, 'Items ordered above the agreed rate').locator('.n')).toHaveText('GI rectangular duct 5.88%');
  await expect(statOf(page, 'Agreed rates never ordered against').locator('.v')).toHaveText('0');
  const lib = expectStatus(await asApi(userOf(t, 'proc')).get<{ items: Array<{ excessBp: number | null }> }>(`${LIBRARY}?limit=5`), 200, 'rate library');
  expect(lib.items.map((i) => i.excessBp)).toEqual([588]);
});

test('T-VEN-098 · L3: Trade and Vendor filters, singly and combined', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  for (const code of ['HVAC', 'CIVIL', 'JOINERY']) await addTrade(t, code);
  const has = await ownVendor(t, testId, HAS_NAME, { key: 'has' });
  const sfb = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  await recordContract(t, has.id, 'RC-HVAC-01', [ductItem()]);
  await recordContract(t, sfb.id, 'RC-CIVIL-01', [ductItem({ tradeCode: 'CIVIL', description: 'Brick masonry, 230 mm', uom: 'cum', contractRate: '620000' })]);
  await recordContract(t, sfb.id, 'RC-JOIN-01', [ductItem({ tradeCode: 'JOINERY', description: 'Modular wardrobe', uom: 'sqft', contractRate: '260000' })]);
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  const tradeOptions = await page.locator('#f-rtrade option').allTextContents();
  const vendorOptions = await page.locator('#f-rvendor option').allTextContents();
  expect(tradeOptions).toEqual(['All', 'CIVIL (1)', 'HVAC (1)', 'JOINERY (1)']);
  expect(vendorOptions).toEqual(['All', `${has.name} (1)`, `${sfb.name} (2)`]);
  const shown = (): Promise<string[]> => itemNames(page);
  await chooseFilter(page, 'Trade', 'HVAC');
  expect(await shown()).toEqual(['GI rectangular duct, 24 gauge']);
  await expect(chip(page, 'Trade')).toHaveText('TradeHVAC');
  await open(page, '/vendors/rate-contracts');
  await chooseFilter(page, 'Vendor', { label: `${sfb.name} (2)` });
  expect(await shown()).toEqual(['Brick masonry, 230 mm', 'Modular wardrobe']);
  await chooseFilter(page, 'Trade', 'CIVIL');
  expect(await shown()).toEqual(['Brick masonry, 230 mm']);
  await chooseFilter(page, 'Trade', 'HVAC');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No item matches these filters');
  await expect(emptyState(page).getByRole('link', { name: 'Clear the filters', exact: true })).toBeVisible();
  const proc = asApi(userOf(t, 'proc'));
  expect(expectStatus(await proc.get<{ count: number }>(`${LIBRARY}?tradeCode=HVAC`), 200, 'trade').count).toBe(1);
  expect(expectStatus(await proc.get<{ count: number }>(`${LIBRARY}?vendorId=${sfb.id}`), 200, 'vendor').count).toBe(2);
  expect(expectStatus(await proc.get<{ count: number }>(`${LIBRARY}?vendorId=${sfb.id}&tradeCode=HVAC`), 200, 'both').count).toBe(0);
});

test('T-VEN-099 · L5: the library pager', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  await addTrade(t, 'HVAC');
  const has = await ownVendor(t, testId, HAS_NAME);
  // 30 active items under one contract: one trade, thirty disjoint periods
  const items: RateItem[] = Array.from({ length: 30 }, (_, i) => ductItem({ description: `Duct size ${String(i + 1).padStart(2, '0')}`, validFrom: isoDate(i * 10), validTo: isoDate(i * 10 + 9) }));
  await recordContract(t, has.id, 'RC-HVAC-30', items);
  const names = items.map((i) => i.description);
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts?limit=12');
  await expectNotThrottled(page);
  const shown = (): Promise<string[]> => itemNames(page);
  expect(await pagerLine(page)).toBe('Total 30 items · 12 per page · 1–12');
  expect(await shown()).toEqual(names.slice(0, 12));
  await goesTo(page, () => page.getByRole('link', { name: 'Next page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 items · 12 per page · 13–24');
  expect(await shown()).toEqual(names.slice(12, 24));
  await goesTo(page, () => page.getByRole('link', { name: 'Previous page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 items · 12 per page · 1–12');
  await page.locator('main .pager details.per-wrap summary').click();
  await goesTo(page, () => page.locator('main .per-pop').getByRole('link', { name: '25 per page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 items · 25 per page · 1–25');
  expect(await shown()).toEqual(names.slice(0, 25));
});

test('T-VEN-100 · L6: a new active rate appears and is counted; a draft is listed but not counted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  const onFile = async (page: Page): Promise<number> => Number(await statOf(page, 'Agreed rates on file').locator('.v').innerText());
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  const start = await onFile(page);
  const active = numberOf(testId, 'a');
  const draft = numberOf(testId, 'd');
  await openAgree(page);
  await fillContract(page, duct(v, active, { description: 'Active duct', trade: 'HVAC' }));
  await press(page, recordButton(page));
  await expect(confirmationOf(form(page))).toHaveText(recordedText(active, v, 'HVAC'));
  await open(page, '/vendors/rate-contracts');
  await expect(rowOf(page, active)).toHaveCount(1);
  expect(await onFile(page)).toBe(start + 1);
  await openAgree(page);
  await fillContract(page, duct(v, draft, { status: 'draft', description: 'Draft duct', trade: 'CIVIL' }));
  await press(page, recordButton(page));
  const notice = confirmationOf(form(page));
  await expect(notice).toBeVisible();
  const said = (await notice.innerText()).trim();
  await open(page, '/vendors/rate-contracts');
  await expect(rowOf(page, active)).toHaveCount(1);
  expect((await contractsNumbered(t, draft)).map((c) => c.status)).toEqual(['draft']);
  await bug('CF-PO-09', {
    symptom: async () => {
      // the draft is claimed as in force and is not listed; "on file" still counts the active rate once
      expect(said).toBe(recordedText(draft, v, 'CIVIL'));
      await expect(rowOf(page, draft)).toHaveCount(0);
      expect(await onFile(page)).toBe(start + 1);
    },
    fixed: async () => {
      // the draft is listed, as a draft, and the active rate is still listed once (the plan gives no wording for the message)
      expect(said).not.toContain('now measured against it');
      await expect(rowOf(page, draft)).toHaveCount(1);
      await expect(rowOf(page, draft)).toContainText(/draft/i);
      await expect(rowOf(page, active)).toHaveCount(1);
      // the draft is listed but not counted: "on file" still counts the active rate once
      expect(await onFile(page)).toBe(start + 1);
    },
  });
});

test('T-VEN-101 · L7: a read failure is not shown as "No agreed rate on file"', async ({ asUser }) => {
  const t = await mainOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/vendors/rate-contracts');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(page.getByText('No agreed rate on file')).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

async function columnsOf(login: string, list: string): Promise<string[] | undefined> {
  return expectStatus(await asApi(login).get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences').columns[list];
}

test('T-VEN-102 · Column chooser on the library', async ({ asUser, testId }) => {
  const { t, v } = await mainVendor(testId);
  await recordContract(t, v.id, numberOf(testId), [ductItem()]);
  const mine = await addStaff(t, `rates.${testId.toLowerCase()}`, ['proc']);
  expectStatus(await asApi(mine).patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
  const page = await asUser(mine);
  await page.setViewportSize(WIDE);
  await open(page, '/vendors/rate-contracts');
  await expectNotThrottled(page);
  expect(await columnHeads(page)).toEqual(['Item', 'BOQ rate', 'Agreed rate', 'Last ordered', 'Check']);
  const pop = await openColumns(page);
  await expect(pop.locator('input[name="column"][value="item"]')).toBeDisabled();
  await expect(pop.locator('input[name="column"][value="agreed"]')).toBeDisabled();
  await pop.getByLabel('BOQ rate').uncheck();
  await pop.getByLabel('Last ordered').uncheck();
  const apply = pop.getByRole('button', { name: 'Apply' });
  await elementHydrated(apply);
  await apply.click();
  await expect.poll(() => columnHeads(page)).toEqual(['Item', 'Agreed rate', 'Check']);
  expect(await columnsOf(mine, 'rates')).toEqual(['check']);
  await page.reload();
  expect(await columnHeads(page)).toEqual(['Item', 'Agreed rate', 'Check']);
  expectStatus(await asApi(mine).patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
});
