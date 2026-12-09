import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  BIDISHA,
  PROVISION,
  THREE_LINES,
  accepted,
  card,
  cards,
  demoTenantId,
  h1,
  issued,
  openPortal,
  rupees,
  vendorSide,
  workerTenant,
  type WireLine,
} from './_helpers';
import type { Page } from '@playwright/test';

/**
 * T-VP-032 to 036 and 039: the order-lines drawer (`?lines=<orderId>`, CTL-317 to CTL-319).
 *
 * Plan deviation (T-VP-039): "no request to the lines route leaves the server" is a server-to-API call the
 * browser cannot see. Not testable as planned: what is asserted is the page, which must have rendered and must
 * show nothing of the other vendor's order, and the route's own answer for the same id (T-VP-013).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

function dialog(page: Page) {
  return page.getByRole('dialog');
}

/** The drawer is open and React's: the panel takes focus in an effect. */
async function drawerReady(page: Page, number: string) {
  const d = dialog(page);
  await expect(d).toBeVisible();
  await expect(d.getByRole('heading', { name: `Lines on ${number}` })).toBeVisible();
  await expect(d).toBeFocused();
  return d;
}

test('T-VP-032 · See lines opens the drawer with the order\'s lines', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const po = await accepted(va, THREE_LINES);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await card(page, po.number).getByRole('link', { name: 'See lines' }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?lines=${po.id}$`));
  const d = await drawerReady(page, po.number);
  await expect(d.locator('thead th')).toHaveText(['#', 'Description', 'HSN/SAC', 'Quantity', 'Rate', 'GST']);
  const dbLines = await db.many(
    `SELECT line_no, description, hsn_sac, quantity_micros::text AS quantity_micros, unit_rate::text AS unit_rate
       FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY line_no`,
    [va.tenant.id, po.id],
  );
  expect(dbLines).toHaveLength(3);
  const rows = d.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  // the GST column is CF-PTL-04's (T-VP-034), not compared here
  const expectedQuantity = ['120', '450.5', '6'];
  const expectedRate = ['₹185.00', '₹92.00', '₹4,350.00'];
  for (let i = 0; i < 3; i += 1) {
    const cells = rows.nth(i).locator('td');
    const line = dbLines[i];
    expect(await cells.nth(0).innerText()).toBe(String(line?.['line_no']));
    expect(await cells.nth(1).innerText()).toBe(THREE_LINES[i]?.description);
    expect(await cells.nth(1).innerText()).toBe(String(line?.['description']));
    expect(await cells.nth(2).innerText()).toBe(String(line?.['hsn_sac']));
    expect(await cells.nth(3).innerText()).toBe(expectedQuantity[i]);
    expect(await cells.nth(4).innerText()).toBe(expectedRate[i]);
    expect(await cells.nth(4).innerText()).toBe(rupees(String(line?.['unit_rate'])));
  }
  await expectNotThrottled(page);
});

async function gstCells(page: Page): Promise<string[]> {
  const cells = dialog(page).locator('tbody tr td:nth-child(6)');
  await expect(cells.first()).toBeVisible();
  return (await cells.allTextContents()).map((c) => c.trim());
}

test('T-VP-033 · The drawer\'s GST column prints basis points as a percentage', { tag: ['@bug'] }, async ({ asUser }) => {
  const tenantId = await demoTenantId('bhitarang-interiors');
  const order = await db.one(`SELECT id::text AS id, number FROM procurement.purchase_orders WHERE tenant_id = $1 AND number = 'PO-ANU-MEP-01'`, [tenantId]);
  const rates = (
    await db.many(`SELECT gst_rate_bp FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY line_no`, [tenantId, String(order['id'])])
  ).map((r) => Number(r['gst_rate_bp']));
  expect(rates).toEqual([1800]);
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  // read-only: the drawer needs no answer, only the id among the page's orders
  await openPortal(page, `/?lines=${String(order['id'])}`);
  await drawerReady(page, String(order['number']));
  const shown = await gstCells(page);
  await expectNotThrottled(page);
  await bug('CF-PTL-04', {
    symptom: async () => expect(shown).toEqual(['1800%']),
    fixed: async () => expect(shown).toEqual(['18%']),
  });
});

test('T-VP-034 · The GST column for 5% and 12% lines', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const lines: WireLine[] = [
    { description: 'Cable tray, 100 mm, GI', hsnSac: '7326', quantityWhole: 10, quantityMillionths: 0, unitRate: '150000', gstRate: 500 },
    { description: 'Modular switch plates', hsnSac: '8536', quantityWhole: 20, quantityMillionths: 0, unitRate: '25000', gstRate: 1200 },
  ];
  const po = await accepted(va, lines);
  expect(
    (await db.many(`SELECT gst_rate_bp FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY line_no`, [va.tenant.id, po.id])).map((r) => Number(r['gst_rate_bp'])),
  ).toEqual([500, 1200]);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, `/?lines=${po.id}`);
  await drawerReady(page, po.number);
  const shown = await gstCells(page);
  await expectNotThrottled(page);
  await bug('CF-PTL-04', {
    symptom: async () => expect(shown).toEqual(['500%', '1200%']),
    fixed: async () => expect(shown).toEqual(['5%', '12%']),
  });
});

test('T-VP-035 · An unanswered order offers no way to read its lines', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // its own order: the seed answers every order it bills, which is all of this seeded vendor's approved ones
  const va = await vendorSide(testId);
  const po = await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = cards(page).filter({ has: page.getByRole('button', { name: 'Accept', exact: true }) }).first();
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  const links = await one.getByRole('link', { name: 'See lines' }).count();
  const number = (await one.locator('.top b').innerText()).trim();
  const firstLine = String(
    await db.value(
      `SELECT l.description FROM procurement.purchase_order_lines l JOIN procurement.purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.purchase_order_id
        WHERE o.tenant_id = $1 AND o.number = $2 ORDER BY l.line_no LIMIT 1`,
      [va.tenant.id, number],
    ),
  );
  await expectNotThrottled(page);
  await bug('CF-PTL-05', {
    symptom: async () => {
      expect(links).toBe(0);
      await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
    },
    // the lines are readable before answering: "See lines" is on the card, and it opens them
    fixed: async () => {
      expect(links).toBe(1);
      await one.getByRole('link', { name: 'See lines' }).click();
      await expect(page).toHaveURL(new RegExp(`\\?lines=${po.id}$`));
      const d = await drawerReady(page, number);
      await expect(d).toContainText(firstLine);
    },
  });
});

test('T-VP-036 · Closing the drawer', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const po = await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const open = async () => {
    await card(page, po.number).getByRole('link', { name: 'See lines' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?lines=${po.id}$`));
    return drawerReady(page, po.number);
  };
  const closed = async () => {
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/^http:\/\/localhost:3002\/$/);
  };
  const d = await open();
  await d.getByRole('button', { name: 'Close' }).click();
  await closed();
  await open();
  await page.keyboard.press('Escape');
  await closed();
  await expectNotThrottled(page);
});

test('T-VP-039 · ?lines= with another vendor\'s order id opens nothing', async ({ asUser, testId }) => {
  const va = await vendorSide(testId, 'a');
  const vb = await vendorSide(testId, 'b', 1);
  const theirs = await issued(vb);
  await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, `/?lines=${theirs.id}`);
  // the page rendered: its title and the vendor's own order are there
  await expect(h1(page)).toHaveText('Your orders');
  await expect(cards(page)).toHaveCount(1);
  await expect(dialog(page)).toHaveCount(0);
  const text = await page.locator('body').innerText();
  expect(text).not.toContain(theirs.number);
  await expectNotThrottled(page);
});
