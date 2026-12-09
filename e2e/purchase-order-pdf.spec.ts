import { createHash, randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { DEMO } from './routes.js';

/**
 * An order's PDF, end to end (later-list item 13): the API takes a snapshot of
 * an order and adds a job in the same transaction; the worker, through pg-boss,
 * renders it with Typst and archives the PDF and the snapshot under the
 * tenant's prefix in the stack's MinIO; the API then hands out short-lived
 * links, and this reads both back.
 *
 * A NEW order every run, so the render is new and the worker has to do it: a
 * database kept between runs already holds the renders of the seeded orders,
 * and asking for one of those again is answered from its row without a job.
 * Raised by the second tenant's procurement login (raising needs `create_po`,
 * which no administrator holds: RPT-B-1), so the first tenant's shape — which
 * most suites read — is not touched.
 *
 * The real renderer: the isolation suite proves the tenant boundary with a
 * stand-in, and this is where Typst itself runs.
 */
const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';
const auth = { authorization: `Bearer ${DEMO.procB}`, 'content-type': 'application/json' };

type Render = { id: string; state: string; templateVersion: string; checksum: string | null; attempts: number };
type Answer = { render: Render | null; pdf: { url: string } | null; snapshot: { url: string } | null };

test('an order renders to a PDF through the worker, archived with its inputs, and reads back', async () => {
  test.setTimeout(120_000);
  const vendors = await fetch(`${API}/api/v1/purchase-orders/vendors`, { headers: auth });
  expect(vendors.status).toBe(200);
  const vendor = ((await vendors.json()) as { items: { id: string }[] }).items[0];
  if (vendor === undefined) throw new Error('the second tenant has no seeded vendor — run the seed first');

  const probe = `PDF probe ${randomUUID()}`;
  const raised = await fetch(`${API}/api/v1/purchase-orders`, {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': `pdf-probe-${randomUUID()}` },
    body: JSON.stringify({
      vendorId: vendor.id,
      lines: [{ description: probe, hsnSac: '9403', quantityWhole: 2, quantityMillionths: 500000, unitRate: '150000', gstRate: 1800 }],
    }),
  });
  expect(raised.status, await raised.clone().text()).toBe(201);
  const order = (await raised.json()) as { id: string; number: string };

  const asked = await fetch(`${API}/api/v1/purchase-orders/${order.id}/document`, { method: 'POST', headers: auth });
  expect(asked.status, await asked.clone().text()).toBe(202);
  const first = (await asked.json()) as Answer;
  expect(first.render?.state).toBe('queued');
  const renderId = first.render?.id;

  // Asked again unchanged: the same render, not a second one.
  const again = (await (await fetch(`${API}/api/v1/purchase-orders/${order.id}/document`, { method: 'POST', headers: auth })).json()) as Answer;
  expect(again.render?.id).toBe(renderId);

  let answer: Answer = { render: null, pdf: null, snapshot: null };
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    answer = (await (await fetch(`${API}/api/v1/purchase-orders/${order.id}/document`, { headers: auth })).json()) as Answer;
    if (answer.render?.state === 'rendered' || answer.render?.state === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  expect(answer.render?.state, `render ${String(renderId)} after ${String(answer.render?.attempts)} attempts — is the worker running?`).toBe('rendered');
  expect(answer.render?.id).toBe(renderId);
  if (answer.pdf === null || answer.snapshot === null) throw new Error('a rendered render came back without its links');

  const pdf = Buffer.from(await (await fetch(answer.pdf.url)).arrayBuffer());
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(createHash('sha256').update(pdf).digest('hex')).toBe(answer.render?.checksum);

  const snapshot = (await (await fetch(answer.snapshot.url)).json()) as {
    renderId: string;
    template: string;
    templateVersion: string;
    checksum: string;
    inputs: Record<string, string>;
  };
  expect(snapshot.renderId).toBe(renderId);
  expect(snapshot.template).toBe('purchase-order');
  expect(snapshot.templateVersion).toBe(answer.render?.templateVersion);
  expect(snapshot.checksum).toBe(answer.render?.checksum);
  // The inputs are this order's, as the server priced it: 2.5 at ₹1,500.00, GST on top.
  expect(snapshot.inputs['number']).toBe(order.number);
  expect(snapshot.inputs['line_count']).toBe('1');
  expect(snapshot.inputs['l1_desc']).toBe(probe);
  expect(snapshot.inputs['l1_qty']).toBe('2.5');
  expect(snapshot.inputs['l1_amount']).toBe('3,750.00');

  // A link is to this tenant's prefix, and nobody else's.
  expect(new URL(answer.pdf.url).pathname).toMatch(/\/tenants\/[0-9a-f-]{36}\/renders\/[0-9a-f-]{36}\.pdf$/);
});
