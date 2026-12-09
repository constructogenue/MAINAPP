import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db, vendorVersion } from '../support/db';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  boqPath,
  boqRows,
  bugOnPage,
  cells,
  fillLine,
  getBoq,
  headerActions,
  lineCount,
  lineRow,
  linesTable,
  openAdd,
  poRows,
  statDelta,
  statValue,
  success,
  waitAnswered,
  type BoqItem,
} from '../boq/_helpers';
import { PO, approve, poLinesDb, poRow, queueTable, paneDecision, h1, statePill, vendorOption, historyOf, expectApiNotThrottled } from '../orders/_helpers';
import { mainNav, navLink, topBar } from '../projects/_helpers';
import {
  ONE_LINE,
  acceptButton,
  acceptanceRows,
  billForm,
  billFormReady,
  billsOfOrder,
  card,
  card as vendorCard,
  expectReturnRefusedBeforeReturning,
  fillBill,
  formConfirmation,
  formRefusal,
  h1 as portalH1,
  openPortal,
  orderIn,
  pill as vendorPill,
  sendBillClick,
} from '../vendor-portal/_helpers';
import { ackButton, fact, fillAck, fillPay, listTable, pane, ready } from '../money/_helpers';
import { captureDownload, csvRecords, parseCsv } from '../support/files';
import { balanceOf, defineItem, fillMovement, formIn, gateRow, gateSection, itemOption, movementsOf, orderLineFor, registerLocation, stockRow, submit as stockSubmit, successOf, wide } from '../stock/_helpers';
import {
  PROVISION,
  asApi,
  bugJoint,
  companySetup,
  journeyTenant,
  makeVendor,
  open,
  projectAt,
  userOf,
  vendorWithLogin,
  type VendorRef,
} from './_helpers';
import {
  AMOUNTS,
  CEILING,
  LED,
  ORDER_FIGURES,
  SUCCESS,
  WIRING,
  bar,
  drawer,
  drawerBoxes,
  drawerForm,
  drawerNotice,
  openDrawer,
  ordersOfBoqLine,
  renderedOrder,
  raiseFromDrawer,
  tickAll,
  tickedNow,
} from './_helpers-j2';
import type { Tenant } from '../support/tenants';
import { settleChain, submittedBeforePayment, vendorAnswerSaid } from '../support/decisions';

/**
 * T-JRN-015 to 044: journey J2, the procure-to-pay chain. One serial block in a tenant of its own (see
 * `_helpers.ts` for why the plan's pool tenant `rg-jrn-p2p` is a tenant provisioned here): the manager builds the
 * BOQ, procurement orders from it, finance approves, the vendor accepts and bills on the vendor portal, and finance
 * acknowledges and pays.
 *
 * Roles that do each step are the plan's: manager (BOQ), proc (orders, stock), finance (approve, acknowledge, pay),
 * vendor (portal). Four reads are made as the director, who holds every module and action (rule 27): the /approvals
 * queue in T-JRN-023 and 024, its chains table in 043 (rule 27: finance holds the purchase_orders module since CF-RG-101's fix, and
 * N-01 and RPT-B-1 still bear on the page) and the BOQ export in 044 (export_data, which the manager lacks: CF-MNY-10, RPT-C-27). Setup runs as admin or as a role the plan allows (rule 7).
 */

test.describe.configure({ mode: 'serial' });

let tenant: Tenant;
let project: { id: string; code: string; name: string };
let ven01: VendorRef;
let vendorEmail: string;
let kanchbharati: VendorRef;
let items: BoqItem[] = [];
/** The order of T-JRN-020: Electrical 1 and 2 to VEN-01. */
let po: { id: string; number: string; version: number };
let company: { gstin: string; pan: string };

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  tenant = await journeyTenant('p2p', ['admin', 'manager', 'proc', 'finance', 'director']);
  company = await companySetup(tenant, '29');
  const p = await projectAt(tenant, { code: 'JAL-01', name: 'Jalahalli data centre fit-out', clientName: 'Sahyadri Datacentres Pvt Ltd', originalValue: '1200000000' });
  project = { id: p.id, code: p.code, name: p.name };
  const login = await vendorWithLogin(tenant);
  ven01 = login.vendor;
  vendorEmail = login.email;
  // the plan's VEN-01 is "a firm, so 194C deducts 2 %": the deduction comes from the vendor's TDS profile, which
  // `vendorWithLogin` does not set (a vendor with no profile is paid in full, with no section on the voucher)
  expectStatus(
    await asApi(userOf(tenant, 'finance')).put(`${PO}/vendors/${ven01.id}/tds-profile`, { expectedVersion: await vendorVersion(ven01.id), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'firm' }),
    200,
    'set the TDS profile of VEN-01',
  );
  kanchbharati = await makeVendor(tenant, 'VEN-02', 'Kanchbharati Glazing');
});

const idOf = (description: string): string => {
  const found = items.find((i) => i.description === description);
  if (found === undefined) throw new Error(`BOQ line "${description}" was not recorded by T-JRN-015`);
  return found.id;
};

async function openBoq(page: Page): Promise<void> {
  await open(page, boqPath(project.id));
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
}

async function checkBoqTotals(page: Page): Promise<void> {
  await expect(statValue(page, 'Client value')).toHaveText('₹5,58,000.00');
  await expect(statDelta(page, 'Client value')).toHaveText('3 lines · 2 trades');
  await expect(statValue(page, 'Cost')).toHaveText('₹4,24,000.00');
  await expect(statValue(page, 'Margin')).toHaveText('₹1,34,000.00');
}

test('T-JRN-015 · J2.1 The estimator builds the BOQ', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'manager'));
  for (const line of [LED, WIRING, CEILING]) {
    const form = await openAdd(page, project.id);
    await fillLine(form, line);
    await form.getByRole('button', { name: 'Add line' }).click();
    await waitAnswered(page, form);
    await expect(success(form)).toHaveText(`Line ${line.itemNo} added.`);
  }
  await expectNotThrottled(page);
  for (const pass of ['straight away', 'after a reload']) {
    await openBoq(page);
    await checkBoqTotals(page);
    await expect(cells(lineRow(page, LED.description)).amount, pass).toHaveText('₹1,28,000.00');
    await expect(cells(lineRow(page, WIRING.description)).amount, pass).toHaveText('₹1,11,000.00');
    await expect(cells(lineRow(page, CEILING.description)).amount, pass).toHaveText('₹3,19,000.00');
  }
  const stored = await boqRows(project.id);
  expect(stored.map((r) => [r['section'], r['item_no'], r['description']])).toEqual([
    ['Civil', '3', CEILING.description],
    ['Electrical', '1', LED.description],
    ['Electrical', '2', WIRING.description],
  ]);
  const boq = await getBoq(asApi(userOf(tenant, 'manager')), project.id);
  items = boq.items;
  const amount = (d: string): string => items.find((i) => i.description === d)?.amount ?? '';
  expect([amount(LED.description), amount(WIRING.description), amount(CEILING.description)]).toEqual([AMOUNTS.led, AMOUNTS.wiring, AMOUNTS.ceiling]);
  expect(boq.totals).toMatchObject({ lineCount: 3, value: '55800000', cost: '42400000', margin: '13400000' });
  // J-12: nothing can be ordered against them until finance has approved them on Approvals. The next step orders against them
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 AND awaiting_approval`, [tenant.id, project.id]))).toBe(3);
  const finance = await asUser(userOf(tenant, 'finance'));
  await open(finance, '/approvals');
  const queued = queueTable(finance).locator('tbody tr').filter({ hasText: 'BOQ' });
  await expect(queued).toHaveCount(1);
  await queued.click();
  // first a no, with why: the lines stay as they are, the estimator reads it on the BOQ, and it leaves the queue until they change something
  const refuse = paneDecision(finance).getByRole('button', { name: 'Decline', exact: true });
  await elementHydrated(refuse);
  await paneDecision(finance).locator('textarea[name="remarks"]').fill('Check the wiring quantity.');
  await refuse.click();
  await expect(queued).toHaveCount(0);
  await page.goto(`/projects/${project.id}/boq`);
  await expect(page.locator('main')).toContainText('Check the wiring quantity.');
  await page.reload();
  await expect(page.locator('main')).toContainText('Check the wiring quantity.');
  await open(finance, '/approvals');
  await expect(queued).toHaveCount(0);
  // the estimator answers it: the same line saved again is a change, and starts a new pass
  const manager = asApi(userOf(tenant, 'manager'));
  const held = expectStatus(await manager.get<{ items: Array<{ id: string; section: string; itemNo: string; description: string; uom: string; quantityMicros: string; rate: string; costRate: string | null; version: number }> }>(`/api/v1/projects/${project.id}/boq`), 200, 'read the BOQ');
  const line = held.items.find((i) => i.description === WIRING.description);
  if (line === undefined) throw new Error('the wiring line was not stored');
  const micros = BigInt(line.quantityMicros);
  expectStatus(
    await manager.patch(`/api/v1/projects/${project.id}/boq/${line.id}`, {
      section: line.section,
      itemNo: line.itemNo,
      description: line.description,
      uom: line.uom,
      quantityWhole: Number(micros / 1_000_000n),
      quantityMillionths: Number(micros % 1_000_000n),
      rate: line.rate,
      ...(line.costRate === null ? {} : { costRate: line.costRate }),
      expectedVersion: line.version,
    }),
    200,
    'the estimator answers it',
  );
  await open(finance, '/approvals');
  await expect(queued).toHaveCount(1);
  await queued.click();
  const approve = paneDecision(finance).getByRole('button', { name: 'Approve', exact: true });
  await elementHydrated(approve);
  await approve.click();
  await expect.poll(async () => Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 AND awaiting_approval`, [tenant.id, project.id]))).toBe(0);
  // both on the record: the no, and the yes of the pass after it
  expect((await db.many(`SELECT decision, approval_round FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = 'boq_schedule' AND entity_id = $2 ORDER BY occurred_at`, [tenant.id, project.id])).map((r) => r['decision'])).toEqual(['rejected', 'approved']);
});

test('T-JRN-016 · J2.2 BOQ item numbers like E-01 or 1.1 are refused', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'manager'));
  const titles: string[] = [];
  // a fresh form per attempt, so each answer read is that attempt's
  for (const itemNo of ['E-01', '1.1']) {
    const form = await openAdd(page, project.id);
    await fillLine(form, { ...LED, itemNo, description: `${LED.description} · ${itemNo}` });
    await form.getByRole('button', { name: 'Add line' }).click();
    await waitAnswered(page, form);
    titles.push((await form.getByRole('alert').locator('strong.t').allTextContents()).join(''));
  }
  await bugOnPage(page, 'J-15-NO', {
    symptom: async () => {
      expect(titles).toEqual(['Item number: "E-01" is not a number', 'Item number: "1.1" has more precision than this field holds (0 decimal places)']);
      expect(await lineCount(project.id)).toBe(3);
    },
    fixed: async () => {
      expect(titles).toEqual(['', '']);
      expect(await lineCount(project.id)).toBe(5);
      // the two lines are removed again, so the rest of the journey orders against the plan's three
      const admin = asApi(userOf(tenant, 'admin'));
      for (const r of await boqRows(project.id)) {
        if (String(r['description']).startsWith(`${LED.description} · `)) {
          expectStatus(await admin.del(`/api/v1/projects/${project.id}/boq/${String(r['id'])}`), 204, 'remove the extra line');
        }
      }
      expect(await lineCount(project.id)).toBe(3);
    },
  });
});

test('T-JRN-017 · J2.3 Hand-off: procurement sees the same BOQ', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'straight away') await openBoq(page);
    else await page.reload();
    await expect(linesTable(page).locator('tbody tr.row-link'), pass).toHaveCount(3);
    await checkBoqTotals(page);
    await expect(cells(lineRow(page, LED.description)).amount, pass).toHaveText('₹1,28,000.00');
    await expect(cells(lineRow(page, WIRING.description)).amount, pass).toHaveText('₹1,11,000.00');
    await expect(cells(lineRow(page, CEILING.description)).amount, pass).toHaveText('₹3,19,000.00');
  }
  await expectNotThrottled(page);
});

test('T-JRN-018 · J2.4 No per-line "Raise an order"', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  await openBoq(page);
  const row = lineRow(page, LED.description);
  const actionCell = await cells(row).actions.locator('a, button').allTextContents();
  const kebab = await cells(row).kebab.locator('.row-acts').locator('a, button').allTextContents();
  await bugOnPage(page, 'CF-TST-04', {
    symptom: async () => {
      expect(actionCell).toEqual(['Edit', 'Delete']);
      expect(kebab).toEqual(['Edit', 'Delete']);
      // "Raise an order" exists only in the bulk bar, which is drawn only after a tick
      await expect(bar(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Raise an order' })).toHaveCount(0);
    },
    fixed: async () => {
      expect([...actionCell, ...kebab]).toContain('Raise an order');
    },
  });
});

test('T-JRN-019 · J2.5 The order drawer arrives with the chosen lines unticked', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  await openBoq(page);
  await openDrawer(page, [LED.description, WIRING.description]);
  const ticked = await tickedNow(page);
  await expect(drawer(page).locator('h5.ct')).toHaveText('Raise an order from 2 lines');
  await bugOnPage(page, 'CF-PRJ-11', {
    symptom: async () => {
      expect(ticked).toEqual([false, false]);
    },
    fixed: async () => {
      expect(ticked).toEqual([true, true]);
    },
  });
});

test('T-JRN-020 · J2.6 Proc raises a draft order from the BOQ', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  await openBoq(page);
  await openDrawer(page, [LED.description, WIRING.description]);
  // ticked again, whatever the drawer arrived with (CF-PRJ-11)
  await tickAll(page);
  await raiseFromDrawer(page, vendorOption(ven01), '18');
  const [made] = await poRows(project.id);
  expect(await poRows(project.id)).toHaveLength(1);
  const number = String(made?.['number']);
  await expect(drawerNotice(page)).toHaveText(SUCCESS(number, 2));
  po = { id: String(made?.['id']), number, version: 1 };
  expect(await poRow(tenant, po.id)).toMatchObject({
    state: 'draft',
    vendorId: ven01.id,
    projectId: project.id,
    taxable: ORDER_FIGURES.taxable,
    gst: ORDER_FIGURES.gst,
    gross: ORDER_FIGURES.gross,
    version: 1,
  });
  expect((await poLinesDb(tenant, po.id)).map((l) => [l['description'], l['boq_item_id']])).toEqual([
    [LED.description, idOf(LED.description)],
    [WIRING.description, idOf(WIRING.description)],
  ]);
  for (const pass of ['straight away', 'after a reload']) {
    await open(page, `/purchase-orders/${po.id}`);
    await expect(h1(page), pass).toHaveText(number);
    await expect(page.locator('main .notice.info'), pass).toContainText(`Raised from the ${project.code} BOQ — lines Electrical 1 and Electrical 2.`);
    await expect(statePill(page), pass).toHaveText('Draft');
  }
  await expectNotThrottled(page);
});

test('T-JRN-021 · J2.7 The same BOQ line can be ordered again in full', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  await openBoq(page);
  const heads = (await linesTable(page).locator('thead th').allTextContents()).map((h) => h.trim());
  const orderedCell = (await cells(lineRow(page, LED.description)).ordered.innerText()).trim();
  await openDrawer(page, [LED.description]);
  const drawerText = await drawer(page).innerText();
  // once the line is on order the drawer holds no second raise to press (J-04, RPT-D-15): the press is made only where it can be
  const raiseAgain = async (): Promise<{ notice: string; orders: Awaited<ReturnType<typeof poRows>>; onLed: Awaited<ReturnType<typeof ordersOfBoqLine>>; ordered: bigint }> => {
    await tickAll(page);
    await raiseFromDrawer(page, vendorOption(kanchbharati), '18');
    const notice = ((await drawerNotice(page).textContent()) ?? '').trim();
    const orders = await poRows(project.id);
    const onLed = await ordersOfBoqLine(tenant, idOf(LED.description));
    await expectNotThrottled(page);
    return { notice, orders, onLed, ordered: onLed.reduce((sum, o) => sum + BigInt(o.quantityMicros), 0n) };
  };
  // J-04 (the BOQ and the drawer show nothing ordered; Expected "refuses or warns") and RPT-D-15 (nothing caps the cumulative
  // quantity) bear on ONE answer, whether the second order is taken: today's exact answer while both are open; once either
  // is closed, only what every fix shares (the line is not on order beyond its 40, and a refusal leaves one order and no
  // success sentence); the wording waits for the fix (rule 24).
  await bugJoint(['J-04', 'RPT-D-15'], {
    today: async () => {
      const { notice, orders, onLed } = await raiseAgain();
      expect(drawerText).not.toContain('already on order');
      expect(heads).toEqual(['Select', '#', 'Item', 'Quantity', 'Client rate', 'Cost rate', 'Amount', '']);
      expect(orders).toHaveLength(2);
      expect(notice).toBe(SUCCESS(String(orders[1]?.['number']), 1));
      expect(onLed.map((o) => o.quantityMicros)).toEqual(['40000000', '40000000']);
      expect(new Set(onLed.map((o) => o.orderId))).toEqual(new Set([po.id, String(orders[1]?.['id'])]));
    },
    shared: async () => {
      const { notice, orders, onLed, ordered } = await raiseAgain();
      // what both fixes share: J-04's (refuse, or warn "already on order") and RPT-D-15's (order only the remainder). A
      // warn-only J-04 fix with RPT-D-15 still open can let the second order through, so the cap holds OR the drawer warned.
      expect(ordered <= 40000000n || drawerText.includes('already on order'), 'over-ordered without a warning').toBe(true);
      if (orders.length === 1) {
        // the second order was refused: no draft was raised, and the notice is not the success sentence
        expect(notice).not.toMatch(/raised as a DRAFT/);
        expect(onLed).toHaveLength(1);
      }
    },
    fixed: async () => {
      // the whole 40 are on order, so the drawer lists no line to raise and its submit is disabled (RPT-D-15); one order holds the line
      expect(drawerText).toContain('Electrical · 1: 40 of 40 nos already on order, so nothing is left to order on it.');
      await expect(drawerBoxes(page)).toHaveCount(0);
      await expect(drawerForm(page).getByRole('button', { name: 'Raise a draft order' })).toBeDisabled();
      expect(heads).toEqual(['Select', '#', 'Item', 'Quantity', 'Ordered', 'Client rate', 'Cost rate', 'Amount', '']);
      expect(orderedCell).toBe('40 nos');
      expect(await poRows(project.id)).toHaveLength(1);
      expect((await ordersOfBoqLine(tenant, idOf(LED.description))).map((o) => o.quantityMicros)).toEqual(['40000000']);
    },
  });
});

test('T-JRN-022 · J2.8 Buying › Orders › create is no longer a crash', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'proc'));
  const before = (await poRows(project.id)).map((r) => String(r['id']));
  await open(page, '/purchase-orders?new=1');
  const form = page.locator('#raise-order form');
  await expect(form).toBeVisible();
  const create = form.getByRole('button', { name: 'Create a draft order' });
  await formHydrated(create);
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(ven01) });
  await form.locator('select[name="projectId"]').selectOption({ label: `${project.code} — ${project.name}` });
  await form.getByLabel('Line 1 description', { exact: true }).fill('Cable tray, GI 100 mm');
  await form.getByLabel('Line 1 HSN or SAC', { exact: true }).fill('7326');
  await form.getByLabel('Line 1 quantity', { exact: true }).fill('10');
  await form.getByLabel('Line 1 unit of measure', { exact: true }).fill('m');
  await form.getByLabel('Line 1 unit rate', { exact: true }).fill('1500.00');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await create.click();
  await answered;
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toBeVisible();
      expect((await poRows(project.id)).map((r) => String(r['id']))).toEqual(before);
    },
    fixed: async () => {
      const added = (await poRows(project.id)).filter((r) => !before.includes(String(r['id'])));
      expect(added).toHaveLength(1);
      const row = await poRow(tenant, String(added[0]?.['id']));
      await expect(form.locator('.notice:not(.refused) p')).toHaveText(`${row.number} created as a draft.`);
      expect(row).toMatchObject({ state: 'draft', vendorId: ven01.id, projectId: project.id, taxable: '1500000', gst: '270000', gross: '1770000' });
      // the unit typed is the line's (O-01), in the row and on the order, straight away and after a reload
      expect(await db.value(`SELECT uom FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2`, [tenant.id, row.id])).toBe('m');
      await open(page, `/purchase-orders/${row.id}`);
      for (const pass of ['now', 'after a reload'] as const) {
        if (pass === 'after a reload') await page.reload();
        await expect(page.locator('main table tbody tr').filter({ hasText: 'Cable tray, GI 100 mm' }).first(), pass).toContainText('10 m');
      }
    },
  });
});

test('T-JRN-023 · J2.9 A draft cannot be sent for approval', { tag: ['@bug'] }, async ({ asUser }) => {
  const proc = await asUser(userOf(tenant, 'proc'));
  await open(proc, `/purchase-orders/${po.id}`);
  await expect(h1(proc)).toHaveText(po.number);
  const names = (await proc.locator('main').getByRole('button').allTextContents()).map((n) => n.trim()).filter((n) => !/^(help|more)/i.test(n));
  // the queue is read as the director (rule 27): N-01 and RPT-B-1 still bear on what finance's view of it shows
  const director = await asUser(userOf(tenant, 'director'));
  await open(director, '/approvals');
  await expect(director.locator('main header.pgh h1.pt')).toHaveText('Approvals');
  await expectNotThrottled(director);
  await bug('CF-PO-01', {
    symptom: async () => {
      expect(names).toEqual(['Rename']);
      expect((await poRow(tenant, po.id)).state).toBe('draft');
      await expect(director.locator('main .empty .es-h')).toHaveText('Nothing is waiting');
    },
    fixed: async () => {
      // the control is drawn; T-JRN-024 presses it
      expect(names).toContain('Send for approval');
    },
  });
});

test('T-JRN-024 · J2.10 Workaround: submit through the API; finance sees it', async ({ asUser }) => {
  const procApi = asApi(userOf(tenant, 'proc'));
  if (isOpen('CF-PO-01')) {
    const res = await procApi.post<{ id: string; state: string; version: number }>(`${PO}/${po.id}/submit`, { expectedVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: po.id, state: 'pending_approval', version: 2 });
  } else {
    // CF-PO-01 is fixed: the blocked step now opens the control, and the end state is the same
    const proc = await asUser(userOf(tenant, 'proc'));
    await open(proc, `/purchase-orders/${po.id}`);
    const send = proc.getByRole('button', { name: 'Send for approval' });
    await elementHydrated(send);
    const answered = proc.waitForResponse((r) => r.request().method() === 'POST');
    await send.click();
    await answered;
    await expect(statePill(proc)).toHaveText('Waiting for approval');
  }
  expect(await poRow(tenant, po.id)).toMatchObject({ state: 'pending_approval', version: 2 });
  po = { ...po, version: 2 };

  // the queue as the director (the purchase_orders module; rule 27): finance's own view of it waits on N-01
  const director = await asUser(userOf(tenant, 'director'));
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'straight away') await open(director, '/approvals');
    else await director.reload();
    const row = queueTable(director).locator('tbody tr').filter({ hasText: po.number });
    await expect(row, pass).toHaveCount(1);
    await expect(row.locator('td').nth(4), pass).toHaveText('Pending Approval');
    await expect(director.locator('main aside.pane h2.pane-t'), pass).toContainText(po.number);
    await expect(director.locator('main aside.pane .fig'), pass).toHaveText('₹2,14,760.00');
    await expect(director.locator('main aside.pane dl.kv dd').first(), pass).toContainText(`proc ${tenant.slug}`);
  }
  await expectNotThrottled(director);
});

test('T-JRN-025 · J2.11 Finance, the approver, has no Approvals entry in the menu', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/');
  await expect(mainNav(page)).toBeVisible();
  await expectNotThrottled(page);
  // Finance's half of N-02 was its missing `purchase_orders` module (Approvals is drawn for that module,
  // `apps/web/lib/routes.ts`), which CF-RG-101's grant closed; N-02 stays open for admin and proc (T-SHELL-033).
  await bug('CF-RG-101', {
    symptom: async () => {
      await expect(navLink(page, 'Approvals')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(navLink(page, 'Approvals')).toHaveCount(1);
    },
  });
});

test('T-JRN-026 · J2.12 Finance approves; proc is told', async ({ asUser }) => {
  // Only finance is entitled to this stage (a director is not, `isEntitled`), and since CF-RG-101's fix finance holds both
  // `approve_po` and the Orders module, so its decision goes through whether or not RPT-B-1 and N-01 are open. The guard
  // below names the one ordering that would wedge the journey (CF-RG-101 reopened while RPT-B-1 is fixed).
  if (isOpen('CF-RG-101') && !isOpen('RPT-B-1')) {
    throw new Error('CF-RG-101 is open and RPT-B-1 is fixed: no one the default chain names can approve an order, so the journey cannot continue');
  }
  // the pane is pressed where finance may open /approvals (N-01 open, or CF-RG-101 fixed); with N-01 fixed first, the same
  // decision goes through the route the pane calls
  if (isOpen('N-01') || !isOpen('CF-RG-101')) {
    const finance = await asUser(userOf(tenant, 'finance'));
    await open(finance, `/approvals?order=${po.id}`);
    const approveButton = paneDecision(finance).getByRole('button', { name: 'Approve', exact: true });
    await elementHydrated(approveButton);
    const answered = finance.waitForResponse((r) => r.request().method() === 'POST');
    await approveButton.click();
    await answered;
    await expectNotThrottled(finance);
  } else {
    await approve(asApi(userOf(tenant, 'finance')), po.id);
    await expectApiNotThrottled();
  }
  expect(await poRow(tenant, po.id)).toMatchObject({ state: 'approved', version: 3 });
  po = { ...po, version: 3 };
  const history = await historyOf(tenant, po.id);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ decision: 'approved', stageName: 'Pending Approval' });

  const proc = await asUser(userOf(tenant, 'proc'));
  for (const pass of ['straight away', 'after a reload']) {
    await open(proc, '/');
    await topBar(proc).getByRole('button', { name: /^Notifications, \d+ unread$/ }).click();
    await expect(topBar(proc).locator('.bell-pop li.n'), pass).toContainText('Your purchase order was approved.');
    await open(proc, `/purchase-orders/${po.id}`);
    await expect(h1(proc), pass).toHaveText(po.number);
    await expect(statePill(proc), pass).toHaveText('Approved');
  }
  await expectNotThrottled(proc);
});

test('T-JRN-027 · J2.13 No PDF control for the order', { tag: ['@bug'] }, async ({ asUser }) => {
  const proc = await asUser(userOf(tenant, 'proc'));
  await open(proc, `/purchase-orders/${po.id}`);
  await expect(h1(proc)).toHaveText(po.number);
  await expect(statePill(proc)).toHaveText('Approved');
  await expectNotThrottled(proc);
  const pdf = proc.locator('main').getByRole('button', { name: /^(pdf|print|download)/i }).or(proc.locator('main').getByRole('link', { name: /^(pdf|print|download)/i }));
  await bug('CF-PO-04', {
    symptom: async () => {
      await expect(pdf).toHaveCount(0);
    },
    fixed: async () => {
      await expect(pdf.first()).toBeVisible();
    },
  });
});

test('T-JRN-028 · J2.14 Workaround: the API renders the PDF', async () => {
  const doc = await renderedOrder(asApi(userOf(tenant, 'proc')), po.id, 202);
  await expectApiNotThrottled();
  expect(doc.status).toBe(202);
  expect(doc.contentType).toBe('application/pdf');
  expect(doc.pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  // the words the PDF prints (see the header of _helpers-j2.ts)
  for (const word of [po.number, LED.description, WIRING.description, '2,14,760.00']) expect(doc.inputs, word).toContain(word);
  expect(await db.value(`SELECT state FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [tenant.id, po.id])).toBe('rendered');
});

test('T-JRN-029 · J2.15 The PO PDF lacks the registrations and the GST split', { tag: ['@bug'] }, async () => {
  const { printed } = await renderedOrder(asApi(userOf(tenant, 'proc')), po.id, 200);
  await expectApiNotThrottled();
  // O-01's built half: both registrations, the terms and a signatory
  expect(printed).toContain(po.number);
  for (const present of [company.gstin, ven01.gstin]) expect(printed, present).toContain(present);
  expect(printed).toMatch(/terms/i);
  expect(printed).toContain('Rates are before GST');
  expect(printed).toMatch(/signator/i);
  // what O-01 holds: the split by head needs the supply's place (CA-25); both parties are in Karnataka, so CGST and SGST
  await bug('O-01', {
    symptom: async () => {
      for (const absent of ['CGST', 'SGST', 'IGST']) expect(printed, absent).not.toContain(absent);
    },
    fixed: async () => {
      for (const present of ['CGST', 'SGST']) expect(printed, present).toContain(present);
    },
  });
});

test('T-JRN-030 · J2.16 Hand-off: the vendor portal also lists drafts and pending orders', { tag: ['@bug'] }, async ({ asUser }) => {
  const draft = await orderIn(tenant, 'draft', { vendorId: ven01.id, lines: ONE_LINE });
  const pending = await orderIn(tenant, 'pending_approval', { vendorId: ven01.id, lines: ONE_LINE });
  const page = await asUser(vendorEmail, 'vendor-portal');
  await openPortal(page, '/');
  await expect(portalH1(page)).toHaveText('Your orders');
  const approved = card(page, po.number);
  await expect(approved).toHaveCount(1);
  await expect(approved.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  await expect(approved.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
  const shown = [await card(page, draft.number).count(), await card(page, pending.number).count()];
  await expectNotThrottled(page);
  await bug('CF-PTL-02', {
    symptom: async () => {
      expect(shown).toEqual([1, 1]);
      for (const n of [draft.number, pending.number]) {
        await expect(card(page, n).getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
        await expect(card(page, n).getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
      }
    },
    fixed: async () => {
      expect(shown).toEqual([0, 0]);
    },
  });
});

test('T-JRN-031 · J2.17 The vendor must decide without seeing the lines', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(vendorEmail, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  const links = await one.getByRole('link', { name: 'See lines' }).count();
  const text = await one.innerText();
  await expectNotThrottled(page);
  await bug('CF-PTL-05', {
    symptom: async () => {
      expect(links).toBe(0);
      for (const absent of [LED.description, WIRING.description, project.code]) expect(text, absent).not.toContain(absent);
    },
    // the lines are readable before answering: "See lines" is on the card, and it opens them
    fixed: async () => {
      expect(links).toBe(1);
      await one.getByRole('link', { name: 'See lines' }).click();
      await expect(page).toHaveURL(new RegExp(`\\?lines=${po.id}$`));
      const lines = page.getByRole('dialog');
      await expect(lines.getByRole('heading', { name: `Lines on ${po.number}` })).toBeVisible();
      for (const description of [LED.description, WIRING.description]) await expect(lines).toContainText(description);
    },
  });
});

test('T-JRN-032 · J2.18 The vendor accepts; staff cannot see it', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(vendorEmail, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  const accept = await acceptButton(one);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/');
  await accept.click();
  await answered;
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(card(page, po.number).locator('.row .pill'), pass).toHaveText('Accepted');
    await expect(card(page, po.number).getByRole('link', { name: 'See lines' }), pass).toHaveCount(1);
  }
  const rows = await acceptanceRows(tenant, po.id);
  expect(rows.map((r) => [r.decision, r.vendorId])).toEqual([['accepted', ven01.id]]);

  const proc = await asUser(userOf(tenant, 'proc'));
  await open(proc, `/purchase-orders/${po.id}`);
  await expect(h1(proc)).toHaveText(po.number);
  await expect(statePill(proc)).toHaveText('Approved');
  const pageText = ((await proc.locator('main').textContent()) ?? '').replace(/\s+/g, ' ');
  const order = await asApi(userOf(tenant, 'proc')).get<Record<string, unknown>>(`${PO}/${po.id}`);
  expect(order.status).toBe(200);
  const hasField = Object.keys(order.body).some((k) => /accept|vendorResponse|vendorDecision/i.test(k));
  await expectNotThrottled(proc);
  await bug('CF-PO-07', {
    symptom: async () => {
      expect(pageText).not.toMatch(/(Accepted|Declined|Rejected) by the vendor|by Prakashvahini/);
      expect(hasField).toBe(false);
    },
    fixed: async () => {
      // the whole sentence, naming the vendor, on the order's page straight away and after a reload
      const said = await vendorAnswerSaid(tenant.id, po.id);
      expect(said).toMatch(/^Accepted by .*Prakashvahini.* on \d{4}-\d{2}-\d{2}$/);
      expect(pageText).toContain(said);
      await open(proc, `/purchase-orders/${po.id}`);
      await proc.reload();
      await expect(proc.locator('main')).toContainText(said);
      expect(order.body['vendorAcceptance']).toMatchObject({ decision: 'accepted' });
    },
  });
});

const CABLE = 'Cable, 2.5 sqmm FRLS';
const RECEIPT_REFERENCE = (): string => `${po.number} / Prakashvahini DC 4471`;
let cable: { id: string; name: string };

test('T-JRN-033 · J2.19 A goods receipt cannot be recorded against an order', { tag: ['@bug'] }, async ({ asUser }) => {
  // the catalogue item the receipt of T-JRN-034 is for: the form's Item list is the stock catalogue only
  const proc = asApi(userOf(tenant, 'proc'));
  cable = { id: await defineItem(proc, CABLE, 'coil'), name: CABLE };
  // the Receive form is drawn only when a store is registered and an approved order's line has something left (CF-PO-16, J-05)
  await registerLocation(asApi(userOf(tenant, 'admin')), 'Site store', 'store');
  await orderLineFor(proc, 6);
  const page = await asUser(userOf(tenant, 'proc'));
  await wide(page);
  await open(page, '/inventory?do=receive');
  const form = formIn(page, 'receive');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Record receipt', exact: true }));
  const labels = await form.locator('label').allTextContents();
  const options = await form.locator('#stockItemId option').allTextContents();
  const columns = (await db.many(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'procurement' AND table_name = 'stock_movements'`)).map((r) => String(r['column_name']));
  await expectNotThrottled(page);
  await bug('J-05', {
    symptom: async () => {
      expect(labels).toEqual(['Item', 'Warehouse', 'Quantity', 'Reference', 'Counted into the store?']);
      expect(options).toContain(itemOption(CABLE, 'coil'));
      for (const line of [LED.description, WIRING.description]) expect(options.join('|'), line).not.toContain(line);
      expect(columns.filter((c) => /order|po_/.test(c))).toEqual([]);
    },
    fixed: async () => {
      // the form takes the order's line first (`ReceiveForm`, J-05)
      expect(labels).toEqual(['Order line', 'Item', 'Warehouse', 'Quantity', 'Reference', 'Counted into the store?']);
    },
  });
});

test('T-JRN-034 · J2.20 Workaround: receive stock with the PO in the reference', async ({ asUser }) => {
  // J-05: the Receive form takes the order's line with the item, the store, the quantity and the reference, and the PO's number goes in the reference
  // the form offers a registered store and an approved order's line that holds the 6 coils (J-05)
  await registerLocation(asApi(userOf(tenant, 'admin')), 'Site store', 'store');
  const orderLine = await orderLineFor(asApi(userOf(tenant, 'proc')), 6);
  const page = await asUser(userOf(tenant, 'proc'));
  await wide(page);
  await open(page, '/inventory?do=receive');
  const form = formIn(page, 'receive');
  await formHydrated(form.getByRole('button', { name: 'Record receipt', exact: true }));
  await fillMovement(form, { item: itemOption(CABLE, 'coil'), orderLine, warehouse: 'Site store', quantity: '6', reference: RECEIPT_REFERENCE(), counted: 'no' });
  await stockSubmit(page, form, 'Record receipt');
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  await expect(gateRow(page, CABLE)).toHaveCount(1);
  const check = gateRow(page, CABLE).getByRole('button', { name: 'Check in', exact: true });
  await elementHydrated(check);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await check.click();
  await answered;
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(gateSection(page), pass).toHaveCount(0);
    await expect(stockRow(page, CABLE, 'Site store').locator('td:not(.check)').nth(1), pass).toHaveText('6 coil');
  }
  const moves = await movementsOf(tenant, cable.id);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ kind: 'receipt', micros: '6000000', warehouse: 'Site store', reference: RECEIPT_REFERENCE(), checkedIn: true });
  expect((await balanceOf(asApi(userOf(tenant, 'proc')), CABLE, 'Site store'))?.quantityMicros).toBe('6000000');
  await expectNotThrottled(page);
});

interface BillIds {
  readonly id: string;
  readonly number: string;
}
let bill19: BillIds;
let bill20: BillIds | null = null;

/** The bill's pane on Money › Bills, opened from the view the plan names. */
async function openBillPane(page: Page, bill: BillIds, view: string): Promise<Locator> {
  await open(page, `/money/bills?view=${view}&q=${encodeURIComponent(bill.number)}&bill=${bill.id}`);
  const p = pane(page);
  await expect(p).toBeVisible();
  return p;
}

async function sendBill(page: Page, number: string, amount: string, period?: { from: string; to: string }): Promise<void> {
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  await fillBill(form, { order: po.number, number, amount, ...(period === undefined ? {} : period) });
  await sendBillClick(page, form);
}

test('T-JRN-035 · J2.21 The vendor bills the order; finance sees it', async ({ asUser }) => {
  const vendor = await asUser(vendorEmail, 'vendor-portal');
  await sendBill(vendor, 'PEC-TI-0419', '2,14,760', { from: '2026-09-20', to: '2026-09-28' });
  await expect(formConfirmation(billForm(vendor))).toHaveText('PEC-TI-0419 submitted.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await vendor.reload();
    const one = vendorCard(vendor, 'PEC-TI-0419');
    await expect(vendorPill(one), pass).toHaveText('Sent');
    await expect(one.locator('.amt .num'), pass).toHaveText('₹2,14,760.00');
    await expect(one.locator('.top small'), pass).toHaveText('2026-09-20 to 2026-09-28');
  }
  const [row] = await billsOfOrder(tenant, po.id);
  expect(await billsOfOrder(tenant, po.id)).toHaveLength(1);
  expect(row).toMatchObject({ billNumber: 'PEC-TI-0419', amountClaimed: '21476000', periodFrom: '2026-09-20', periodTo: '2026-09-28', state: 'submitted', vendorId: ven01.id, purchaseOrderId: po.id });
  bill19 = { id: String(row?.id), number: 'PEC-TI-0419' };
  await expectNotThrottled(vendor);

  const finance = await asUser(userOf(tenant, 'finance'));
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'straight away') await open(finance, '/money/bills?view=to_acknowledge');
    else await finance.reload();
    await expect(listTable(finance).locator('tbody tr').filter({ hasText: 'PEC-TI-0419' }), pass).toHaveCount(1);
  }
  await expectNotThrottled(finance);
});

test('T-JRN-036 · J2.22 A second bill for more than the order is accepted', { tag: ['@bug'] }, async ({ asUser }) => {
  const vendor = await asUser(vendorEmail, 'vendor-portal');
  await sendBill(vendor, 'PEC-TI-0420', '5,00,000');
  const form = billForm(vendor);
  await expect(formRefusal(form).or(formConfirmation(form))).toBeVisible();
  const refused = await formRefusal(form).count();
  const answer = ((await form.innerText()) ?? '').replace(/\s+/g, ' ');
  const stored = (await billsOfOrder(tenant, po.id)).find((b) => b.billNumber === 'PEC-TI-0420');
  bill20 = stored === undefined ? null : { id: stored.id, number: 'PEC-TI-0420' };
  const total = String(await db.value(`SELECT coalesce(sum(amount_claimed), 0)::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`, [tenant.id, po.id]));
  const finance = await asUser(userOf(tenant, 'finance'));
  let paneText = '';
  if (bill20 !== null) paneText = ((await (await openBillPane(finance, bill20, 'to_acknowledge')).innerText()) ?? '').replace(/\s+/g, ' ');
  await expectNotThrottled(vendor);
  await expectNotThrottled(finance);
  // J-06 and RPT-F-6 (the same missing ceiling, in the audit report) both bear on this step: while both are open the
  // answer is today's exact one; once either is fixed only what every fix shares is asserted, and the wording waits
  // for the fix (rule 24)
  await bugJoint(['J-06', 'RPT-F-6'], {
    today: async () => {
      expect(refused).toBe(0);
      expect(answer).toContain('PEC-TI-0420 submitted.');
      expect(total).toBe('71476000');
      expect(paneText).toContain(`Order ${po.number}`);
      expect(paneText).not.toMatch(/billed against|exceeds|above the order/i);
    },
    shared: async () => {
      if (bill20 === null) {
        // the over-bill was refused: nothing was stored, and the order's billed total is still the first bill alone
        expect(refused).toBe(1);
        expect(total).toBe(ORDER_FIGURES.gross);
      } else if (BigInt(total) > BigInt(ORDER_FIGURES.gross)) {
        expect(paneText).toContain('7,14,760');
        expect(paneText).toContain('2,14,760');
      }
    },
    // both fixed: the over-bill is refused (a cap on the order's billed total), so nothing but the first bill is stored
    fixed: async () => {
      expect(bill20).toBeNull();
      expect(refused).toBe(1);
      expect(total).toBe(ORDER_FIGURES.gross);
    },
  });
});

test('T-JRN-037 · J2.23 Finance cannot return the over-bill', { tag: ['@bug'] }, async ({ asUser }) => {
  // PEC-TI-0420 when the over-bill was stored; had J-06's fix refused it, the bill that is still waiting
  const target = bill20 ?? bill19;
  const finance = await asUser(userOf(tenant, 'finance'));
  const p = await openBillPane(finance, target, 'to_acknowledge');
  await ready(p, 'Acknowledge the bill');
  await expectNotThrottled(finance);
  const returnAction = p.getByRole('button', { name: /Return to vendor/i });
  await bug('J-07', {
    symptom: async () => {
      await expect(returnAction).toHaveCount(0);
      await expect(ackButton(p)).toHaveCount(1);
      expect(await billState(target.id)).toBe('submitted');
    },
    fixed: async () => {
      await expect(returnAction).toHaveCount(1);
      // the refusals, through the API and without returning the bill (T-JRN-038 acknowledges it next): no reason, and a login without
      // `approve_payment`. The return itself, its stored reason and the vendor's page are read in T-MNY-049 and T-PO-116, which may
      // spend a bill; this order's cap leaves none to spare
      await expectReturnRefusedBeforeReturning(asApi(userOf(tenant, 'finance')), asApi(userOf(tenant, 'proc')), target.id);
    },
  });
});

async function billState(id: string): Promise<string> {
  return String(await db.value(`SELECT state FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
}

test('T-JRN-038 · J2.24 Finance acknowledges the right bill with no confirmation', { tag: ['@bug'] }, async ({ asUser }) => {
  const finance = await asUser(userOf(tenant, 'finance'));
  const p = await openBillPane(finance, bill19, 'to_acknowledge');
  await ready(p, 'Acknowledge the bill');
  await fillAck(p, '1,82,000', '32,760', '2026-10-15');
  await ackButton(p).click();
  await expect.poll(() => billState(bill19.id)).toBe('acknowledged');
  await expectNotThrottled(finance);
  const sentence = finance.getByText(`${bill19.number} is payable on 2026-10-15.`, { exact: true });
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(finance)).toHaveCount(0);
      await expect(finance.getByText(`${bill19.number} is payable on`)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the pane stays open on the acknowledged bill, and the answer of the removed form is kept at the top
      await expect(pane(finance)).toBeVisible();
      await expect(pane(finance).locator('h2.pane-t')).toContainText(bill19.number);
      await expect(sentence).toHaveCount(1);
      // after a reload the pane is still open on the bill; the answer kept at the top was the page's memory, not stored
      await finance.reload();
      await expect(pane(finance)).toBeVisible();
      await expect(pane(finance).locator('h2.pane-t')).toContainText(bill19.number);
      await expect(sentence).toHaveCount(0);
    },
  });
  const row = await db.one(
    `SELECT state, taxable_amount::text AS taxable, gst_amount::text AS gst, to_char(due_on, 'YYYY-MM-DD') AS due_on FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, bill19.id],
  );
  expect(row).toEqual({ state: 'acknowledged', taxable: '18200000', gst: '3276000', due_on: '2026-10-15' });
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'straight away') await open(finance, `/money/bills?view=due&q=${encodeURIComponent(bill19.number)}`);
    else await finance.reload();
    await expect(listTable(finance).locator('tbody tr').filter({ hasText: bill19.number }), pass).toHaveCount(1);
  }
});

/** The voucher of T-JRN-039. */
let voucher: { id: string; number: string } | null = null;

async function paymentIdOf(billId: string): Promise<string> {
  const id = await db.value(`SELECT id::text FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [tenant.id, billId]);
  return id === null || id === undefined ? '' : String(id);
}

/** A step after the payment when J-12's fix holds it for its chain: the bill is still waiting, unpaid. */
async function expectUnpaid(): Promise<void> {
  expect(await db.one(`SELECT state, payment_id::text AS payment_id FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, bill19.id])).toEqual({
    state: 'acknowledged',
    payment_id: null,
  });
}

test('T-JRN-039 · J2.25 Finance pays; TDS and net are right', async ({ asUser }) => {
  const finance = await asUser(userOf(tenant, 'finance'));
  // J-12: held for "Payment approval": nothing to press, the pane says who it waits for, nothing is paid
  const p = await openBillPane(finance, bill19, 'due');
  await expect(p.getByRole('button', { name: 'Pay this bill', exact: true })).toHaveCount(0);
  await expect(p).toContainText('Waiting for approval at Pending Procurement');
  await expectUnpaid();
  // both steps approve (Pending Procurement by proc, then Pending Finance by finance), and the press is there
  await settleChain(tenant, 'payment_request', bill19.id);
  const paying = await openBillPane(finance, bill19, 'due');
  const pay = await ready(paying, 'Pay this bill');
  // a bill is paid on or after the day it was sent (D-07): this one was sent today, for a payment dated in September
  await submittedBeforePayment(bill19.id, '2026-09-29');
  await fillPay(paying, '2026-09-29', 'UTIB0000123456');
  await pay.click();
  await expect(finance).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
  const id = new URL(finance.url()).searchParams.get('payment') ?? '';
  await expectNotThrottled(finance);
  const row = await db.one(
    `SELECT number, gross_amount::text AS gross, taxable_amount::text AS taxable, tds_section, tds_rate_bp, tds_amount::text AS tds,
            retention_withheld::text AS retention, net_paid::text AS net, provisional, reference, to_char(paid_on, 'YYYY-MM-DD') AS paid_on
       FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  voucher = { id, number: String(row['number']) };
  expect(row).toMatchObject({ gross: '21476000', taxable: '18200000', tds_section: '194C', tds_rate_bp: 200, tds: '364000', retention: '0', net: '21112000', provisional: true, reference: 'UTIB0000123456', paid_on: '2026-09-29' });
  expect(voucher.number).toMatch(/^PV\/2026-27\/\d{4}$/);
  // a bill has no `paid` state (the contract's states are submitted, acknowledged and returned): it is paid when it carries its payment
  expect(await db.one(`SELECT state, payment_id::text AS payment_id, to_char(paid_on, 'YYYY-MM-DD') AS paid_on FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, bill19.id])).toEqual({
    state: 'acknowledged',
    payment_id: id,
    paid_on: '2026-09-29',
  });
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await finance.reload();
    const v = pane(finance);
    await expect(v, pass).toContainText(`Payment voucher ${voucher.number}`);
    await expect(fact(v, 'Gross'), pass).toHaveText('₹2,14,760.00');
    await expect(fact(v, 'Taxable value'), pass).toHaveText('₹1,82,000.00');
    await expect(fact(v, 'Tax deducted'), pass).toHaveText(/^₹3,640\.00 · 194C at 2%\s*Provisional\s*Deducted$/);
    await expect(fact(v, 'Net paid'), pass).toHaveText('₹2,11,120.00');
  }
});

test('T-JRN-040 · J2.26 Hand-off: the vendor sees the payment', async ({ asUser }) => {
  if (voucher === null) throw new Error('T-JRN-039 left no voucher');
  const page = await asUser(vendorEmail, 'vendor-portal');
  await openPortal(page, '/payments');
  const one = vendorCard(page, 'PEC-TI-0419');
  await expect(one).toHaveCount(1);
  await expect(one.locator('.amt .num')).toHaveText('₹2,11,120.00');
  await expect(one.locator('.amt small')).toHaveText('reached you');
  const facts = one.locator('dl.kv dd');
  await expect(facts.nth(0)).toHaveText('₹2,14,760.00');
  await expect(facts.nth(1)).toHaveText('₹3,640.00 · 194C at 2% Provisional');
  await openPortal(page, '/bills');
  const bill = vendorCard(page, 'PEC-TI-0419');
  await expect(vendorPill(bill)).toHaveText('Paid');
  await expect(bill.locator('p.muted')).toHaveText('Paid on 2026-09-29 — Payments shows what was deducted.');
  await page.reload();
  await expect(vendorPill(vendorCard(page, 'PEC-TI-0419'))).toHaveText('Paid');
  await expectNotThrottled(page);
});

test('T-JRN-041 · J2.27 The vendor portal contradicts itself on TDS', { tag: ['@bug'] }, async ({ asUser }) => {
  if (voucher === null) throw new Error('T-JRN-039 left no voucher');
  const page = await asUser(vendorEmail, 'vendor-portal');
  await openPortal(page, '/');
  await expect(portalH1(page)).toHaveText('Your orders');
  // the loading skeleton carries the same heading: the count under it says the list has been read
  await expect(page.locator('div.pgh p.ps')).toBeVisible();
  const orders = (await page.locator('.p-body').innerText()).replace(/\s+/g, ' ');
  await openPortal(page, '/payments');
  await expect(portalH1(page)).toHaveText('Payments');
  const payments = (await page.locator('.p-body').innerText()).replace(/\s+/g, ' ');
  await expectNotThrottled(page);
  await bug('J-10', {
    symptom: async () => {
      expect(orders).toContain('No TDS figure and no retention figure appears on this portal');
      expect(payments).toContain('Tax deducted ₹3,640.00 · 194C at 2% Provisional');
    },
    fixed: async () => {
      // the tabs stop contradicting: the notice is gone while the figures are shown, or the notice stays while the figures are not
      expect(orders.includes('No TDS figure and no retention figure appears') !== /Tax deducted ₹[\d,]+\.\d{2}/.test(payments)).toBe(true);
    },
  });
});

test('T-JRN-042 · J2.28 Tally: a provisional voucher is held back by design', async ({ asUser }) => {
  if (voucher === null) throw new Error('T-JRN-039 left no voucher');
  const finance = await asUser(userOf(tenant, 'finance'));
  await open(finance, `/money/payments?payment=${voucher.id}`);
  await expect(pane(finance)).toContainText(`Payment voucher ${voucher.number}`);
  await expect(fact(pane(finance), 'Tally')).toHaveText('Not sent — a voucher resting on a provisional rate never is');
  await finance.reload();
  await expect(fact(pane(finance), 'Tally')).toHaveText('Not sent — a voucher resting on a provisional rate never is');
  expect(await db.value(`SELECT count(*)::int FROM finance.tally_vouchers WHERE tenant_id = $1`, [tenant.id])).toBe(0);
  await expectNotThrottled(finance);
});

test('T-JRN-043 · J2.29 The payment approval chain is never consulted', { tag: ['@bug'] }, async ({ asUser }) => {
  // the chains table on /approvals, read as the director (the purchase_orders module; rule 27)
  const director = await asUser(userOf(tenant, 'director'));
  await open(director, '/approvals');
  await expect(director.locator('main header.pgh h1.pt')).toHaveText('Approvals');
  const chain = director.locator('main table.tbl tbody tr').filter({ hasText: 'Payment approval' });
  await expect(chain).toHaveCount(1);
  await expect(chain.locator('td').nth(2)).toHaveText('Active');
  await expect(chain.locator('td').nth(3)).toHaveText('1. Pending Procurement — proc ×1 · 2. Pending Finance — finance ×1');
  await expectNotThrottled(director);
  // approval rows of the bill or of its payment, whatever the chain's entity type is called
  const subjects = [bill19.id, ...(voucher === null ? [] : [voucher.id])];
  const rows = Number(await db.value(`SELECT count(*)::int FROM workflow.approval_history WHERE tenant_id = $1 AND entity_id = ANY($2::text[])`, [tenant.id, subjects]));
  const payments = Number(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [tenant.id, bill19.id]));
  await bug('J-12', {
    symptom: async () => {
      expect(payments).toBe(1);
      expect(rows).toBe(0);
    },
    fixed: async () => {
      // 039 went through the chain and then paid: the approvals stand behind the one payment
      expect(payments).toBe(1);
      expect(rows).toBeGreaterThanOrEqual(1);
    },
  });
});

test('T-JRN-044 · J2.30 The BOQ export sent to a client is a bare CSV and leaks cost', { tag: ['@bug'] }, async ({ asUser }) => {
  // the export needs export_data, which the manager does not hold (CF-MNY-10, RPT-C-27): the director exports (rule 27)
  const page = await asUser(userOf(tenant, 'director'));
  await openBoq(page);
  const file = await captureDownload(page, () => headerActions(page).getByRole('link', { name: 'Export' }).click());
  const text = file.bytes.toString('utf8');
  const rows = parseCsv(text);
  const { header, records } = csvRecords(text);
  await bugOnPage(page, 'CF-TST-03', {
    symptom: async () => {
      expect(header).toEqual(['Section', 'Item', 'Description', 'Unit', 'Quantity', 'Rate', 'Cost rate', 'Amount']);
      expect(records.map((r) => [r['Section'], r['Item'], r['Cost rate']])).toEqual([
        ['Civil', '3', '1,100.00'],
        ['Electrical', '1', '2,450.00'],
        ['Electrical', '2', '140.00'],
      ]);
      // nothing but the header and the three lines: no letterhead, details, totals, GST or terms
      expect(rows).toHaveLength(4);
      for (const absent of [tenant.name, 'Sahyadri Datacentres', project.code, 'GSTIN', 'GST', 'Total', '5,58,000.00', 'Terms']) expect(text, absent).not.toContain(absent);
    },
    fixed: async () => {
      // the table's own header, under the letterhead (the file's first line is the firm's name): no cost rate
      const lines = text.replace(/^\uFEFF/, '').split('\r\n');
      const at = lines.indexOf('Section,Item,Description,Unit,Quantity,Rate,Amount');
      expect(at, 'the table under the letterhead').toBeGreaterThan(0);
      for (const cost of ['2,450.00', '1,100.00']) expect(text, cost).not.toContain(cost);
      for (const present of ['Sahyadri Datacentres', `Reference,${project.code}`]) expect(text, present).toContain(present);
      // Electrical's two lines (1,28,000.00 and 1,11,000.00) close on the server's subtotal
      expect(lines).toContain('Electrical,,"Subtotal, Electrical",,,,"2,39,000.00"');
      // and the document's totals: finance's GST at the provisional works-contract rate (18%, the CA call, CA-06), which on
      // ₹5,58,000.00 rounds nothing
      expect(lines.slice(at)).toEqual(
        expect.arrayContaining([
          ',,Total before GST,,,,"5,58,000.00"',
          ',,GST at 18% (provisional rate),,,,"1,00,440.00"',
          ',,Grand total,,,,"6,58,440.00"',
          ',,In words: Rupees Six Lakh Fifty-Eight Thousand Four Hundred Forty Only',
          ',,Draft: provisional rates. A chartered accountant has not yet verified this GST rate.',
          'Terms',
        ]),
      );
    },
  });
});
