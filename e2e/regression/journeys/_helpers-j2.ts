import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import type { Api } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { cells, lineRow } from '../boq/_helpers';
import { PO } from '../orders/_helpers';
import type { Tenant } from '../support/tenants';

/**
 * Helpers for journey J2 (T-JRN-015 to 044): BOQ to order to vendor to bill to payment.
 *
 * **Plan deviation (T-JRN-028, 029).** The plan parses the PO PDF's text. Typst writes the text as glyph ids behind a
 * font, which no reader here can turn back into words, so the PDF is fetched and checked to be one (`%PDF-`), and the
 * words it prints are read from the two things it is made of: the archived render inputs (`key=value;…`) and the
 * literal text of the template in `services/worker/src/templates/purchase-order.typ`. This is how
 * `orders/order-document.spec.ts` reads it too.
 */

/** The BOQ lines of the journey, as a person types them (the plan's "Electrical 1 … Civil 3"). */
interface JourneyLine {
  readonly section: string;
  readonly itemNo: string;
  readonly uom: string;
  readonly description: string;
  readonly quantity: string;
  readonly rate: string;
  readonly costRate: string;
}

export const LED: JourneyLine = { section: 'Electrical', itemNo: '1', uom: 'nos', description: 'LED panel', quantity: '40', rate: '3,200', costRate: '2,450' };
export const WIRING: JourneyLine = { section: 'Electrical', itemNo: '2', uom: 'm', description: 'FR wiring', quantity: '600', rate: '185', costRate: '140' };
export const CEILING: JourneyLine = { section: 'Civil', itemNo: '3', uom: 'sqm', description: 'gypsum ceiling', quantity: '220', rate: '1,450', costRate: '1,100' };

/** Paise of each line's client amount, as the server computes it (the plan's 128000, 111000 and 319000 rupees). */
export const AMOUNTS = { led: '12800000', wiring: '11100000', ceiling: '31900000' } as const;

/** The draft order for Electrical 1 and 2 at 18 %: cost 98,000 + 84,000 = taxable 1,82,000 (the plan's figures). */
export const ORDER_FIGURES = { taxable: '18200000', gst: '3276000', gross: '21476000' } as const;

export const SUCCESS = (number: string, lines: number): string =>
  `${number} raised as a DRAFT for ${String(lines)} line(s). It has to go through the approval chain like any other order.`;

// ------------------------------------------------------------ the BOQ --

export function bar(page: Page): Locator {
  return page.locator('.bulkbar[role="region"]');
}

export function drawer(page: Page): Locator {
  return page.getByRole('dialog', { name: /^Raise an order from/ });
}

export function drawerForm(page: Page): Locator {
  return drawer(page).locator('form');
}

export function drawerBoxes(page: Page): Locator {
  return drawerForm(page).locator('input[type="checkbox"][name="boqItemId"]');
}

/** Tick lines on the table by description, then open the bar's "Raise an order" drawer, once it is React's. */
export async function openDrawer(page: Page, descriptions: readonly string[]): Promise<void> {
  for (const d of descriptions) await cells(lineRow(page, d)).check.check();
  await bar(page).getByRole('button', { name: 'Raise an order' }).click();
  await expect(drawer(page)).toBeVisible();
  await formHydrated(drawerForm(page));
}

/** Every box the drawer lists, as ticked now. */
export async function tickedNow(page: Page): Promise<boolean[]> {
  return drawerBoxes(page).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked));
}

/** Tick every line the drawer lists (idempotent, so it holds before and after CF-PRJ-11's fix). */
export async function tickAll(page: Page): Promise<void> {
  const boxes = drawerBoxes(page);
  for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).check();
}

/** Choose the vendor by its option text, set the GST and press "Raise a draft order"; resolves once the action has answered. */
export async function raiseFromDrawer(page: Page, vendorOption: string, gst: string): Promise<void> {
  const form = drawerForm(page);
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption });
  await form.locator('input[name="gstPct"]').fill(gst);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await form.getByRole('button', { name: 'Raise a draft order' }).click();
  await answered;
}

export function drawerNotice(page: Page): Locator {
  return drawerForm(page).locator('.notice').first();
}

// ---------------------------------------------------------- DB reads --

/** Every order line that came from one BOQ line, with its order. */
export async function ordersOfBoqLine(tenant: Tenant, boqItemId: string): Promise<Array<{ orderId: string; quantityMicros: string }>> {
  const rows = await db.many(
    `SELECT purchase_order_id::text AS order_id, quantity_micros::text AS q FROM procurement.purchase_order_lines
      WHERE tenant_id = $1 AND boq_item_id = $2 ORDER BY purchase_order_id`,
    [tenant.id, boqItemId],
  );
  return rows.map((r) => ({ orderId: String(r['order_id']), quantityMicros: String(r['q']) }));
}

// -------------------------------------------------------- the PO document --

const TEMPLATE = readFileSync(join(process.cwd(), 'services', 'worker', 'src', 'templates', 'purchase-order.typ'), 'utf8');

interface Doc {
  readonly render: { id: string; state: string } | null;
  readonly pdf: { url: string } | null;
  readonly snapshot: { url: string } | null;
}

/**
 * `POST /purchase-orders/:id/document` (202 while the render is queued, 200 when this order's render is already done:
 * `expectedStatus`), then `GET` it until the render is done, then the PDF itself and the inputs it was rendered from.
 * `printed` is the inputs plus the template's literal text: every word the PDF can print.
 */
export async function renderedOrder(
  proc: Api,
  orderId: string,
  expectedStatus: 200 | 202,
): Promise<{ status: number; pdf: Buffer; contentType: string | null; inputs: string; printed: string }> {
  const first = await proc.post<Doc>(`${PO}/${orderId}/document`);
  expect(first.status).toBe(expectedStatus);
  // The render is a job on the worker (pg-boss), polled once a second for the suite's own expect timeout (15 s, the config's):
  // no raise. A run that needs longer is a slow worker to be measured, not a bound to lift. It ends as soon as the render is
  // done or has failed.
  const stateOf = async (): Promise<Doc> => {
    const got = await proc.get<Doc>(`${PO}/${orderId}/document`);
    expect(got.status).toBe(200);
    return got.body;
  };
  await expect
    .poll(async () => (await stateOf()).render?.state, { message: 'the PO render did not finish', intervals: [1_000] })
    .toMatch(/^(rendered|failed)$/);
  const doc = await stateOf();
  expect(doc.render?.state, 'the PO render').toBe('rendered');
  const pdfRes = await fetch(doc.pdf?.url ?? '');
  expect(pdfRes.status).toBe(200);
  const snapRes = await fetch(doc.snapshot?.url ?? '');
  expect(snapRes.status).toBe(200);
  const snapshot = JSON.parse(await snapRes.text()) as { inputs: Record<string, string> };
  // unescaped as the template's `field()` prints each value (reports/po-document.spec.ts reads it so too)
  const inputs = Object.entries(snapshot.inputs)
    .map(([k, v]) => `${k}=${v.replace(/\\(.)/g, '$1')}`)
    .join(';');
  return { status: first.status, pdf: Buffer.from(await pdfRes.arrayBuffer()), contentType: pdfRes.headers.get('content-type'), inputs, printed: `${inputs}
${TEMPLATE}` };
}
