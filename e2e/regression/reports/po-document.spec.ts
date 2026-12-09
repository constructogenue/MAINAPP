import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db, seriesFormatVersion, sqlFixture } from '../support/db';
import { expectStatus, type Api } from '../support/api';
import { financialYear } from '../support/ids';
import { approvedOrder, L1, L2, L3, makeVendor as makeOrdersVendor, pendingOrder, poRow, raise as raiseDraft, statePill } from '../orders/_helpers';
import {
  PROVISION,
  asApi,
  csvMoney,
  expectApiNotThrottled,
  expectNotThrottled,
  holding,
  open,
  ownWorld,
  todayIST,
  userOf,
  world,
  type RptWorld,
} from './_helpers';

/**
 * T-RPT-074 to -077: the purchase order PDF and its render snapshot (`POST|GET /purchase-orders/:id/document`,
 * OUT-023, OUT-024). The order PDFs of T-PO-097 to -104 (`orders/order-document.spec.ts`) are the same output from the
 * Orders side; these rows are the reports plan's, in this worker's world.
 *
 * Plan deviation (the same as T-PO-098's, with the same cause): Typst writes the PDF's text as glyph ids behind a
 * font, so the PDF's text cannot be read back. What the PDF prints is what the archived render inputs hold, plus the
 * template's own code (its comments stripped: a word in a comment prints nothing); a word is "in the document" when
 * either has it, because a correct fix may add it to the template or to the inputs. A fixed branch also requires the
 * template to reference every input key a fix adds, so the inputs cannot change without the PDF changing. The PDF
 * is fetched and checked to be a PDF of one A4 page.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const TEMPLATE = readFileSync(join(process.cwd(), 'services', 'worker', 'src', 'templates', 'purchase-order.typ'), 'utf8');
/** The template as Typst reads it: no block comments, no line comments. */
const CODE = TEMPLATE.replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((l) => l.replace(/(^|\s)\/\/.*$/, ''))
  .join('\n');
const PO = '/api/v1/purchase-orders';

/** The input keys the render carries today: the order head, the firm's terminology words (`term_*`), its totals, and each line's cells. */
const BASELINE = /^(number|vendor|term_[a-z_]+|date|state|taxable|gst|gross|line_count|l\d+_(desc|hsn|qty|rate|amount|gst))$/;

interface Doc {
  readonly render: { id: string; state: string; checksum: string | null } | null;
  readonly pdf: { url: string } | null;
  readonly snapshot: { url: string } | null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Ask for the render (a new one answers 202, one that already stands 200; null asks nothing, the caller already did) and wait for it. */
async function rendered(who: Api, id: string, first: readonly number[] | null = [202]): Promise<Doc> {
  if (first !== null) {
    const asked = await who.post<Doc>(`${PO}/${id}/document`);
    expect(first, `the render is asked for (answered ${String(asked.status)})`).toContain(asked.status);
  }
  for (let i = 0; i < 60; i += 1) {
    const got = await who.get<Doc>(`${PO}/${id}/document`);
    expect(got.status).toBe(200);
    if (got.body.render?.state === 'rendered') return got.body;
    if (got.body.render?.state === 'failed') throw new Error('the render failed');
    await sleep(1_000);
  }
  throw new Error('the PO document was not rendered within 60 s');
}

async function fetchBytes(url: string): Promise<{ bytes: Buffer; headers: Headers }> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  return { bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

/** The render's archived snapshot: the template it names and the inputs it was rendered from. */
async function snapshotOf(who: Api, id: string, first: readonly number[] | null = [202]): Promise<{ template: string; inputs: Record<string, string> }> {
  const doc = await rendered(who, id, first);
  return JSON.parse((await fetchBytes(doc.snapshot?.url ?? '')).bytes.toString('utf8')) as { template: string; inputs: Record<string, string> };
}

/** The PDF fetched, and what it prints: the render inputs and the template's code. */
async function printed(who: Api, id: string, first: readonly number[] | null = [202]): Promise<{ inputs: Record<string, string>; text: string; pdf: Buffer }> {
  const doc = await rendered(who, id, first);
  const pdf = (await fetchBytes(doc.pdf?.url ?? '')).bytes;
  const snapshot = JSON.parse((await fetchBytes(doc.snapshot?.url ?? '')).bytes.toString('utf8')) as { inputs: Record<string, string> };
  // the archive holds each value as bound, escaped for Typst (`5\%`); the PDF prints it as the template's `field()` reads
  // it, a backslash and the character after it becoming that character
  const inputs = Object.fromEntries(Object.entries(snapshot.inputs).map(([k, v]) => [k, v.replace(/\\(.)/g, '$1')]));
  return { inputs, text: `${Object.entries(inputs).map(([k, v]) => `${k}=${v}`).join(';')}\n${CODE}`, pdf };
}

/** An input a fix adds is only printed if the template reads it: so a changed input without a changed template prints nothing. */
function expectKeysRead(keys: readonly string[], what: string): void {
  for (const key of keys) expect(CODE, `${what}: the template reads the input "${key}"`).toContain(`"${key}"`);
}

/** A vendor whose GSTIN is of state 27, as the buyer's is, so the supply is within the state. */
async function intraStateVendor(w: RptWorld, testId: string): Promise<{ id: string; name: string; gstin: string }> {
  return makeOrdersVendor(w.tenant, testId, 'Kaveri Buildcon Pvt Ltd', { state: '27', address: 'Plot 9, Hadapsar Industrial Estate, Pune 411013' });
}

test('T-RPT-074 · The purchase order PDF is a PO a vendor can act on', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await intraStateVendor(w, testId);
  const po = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L2, L3] });
  await holding(w, po.id, 500);
  const reader = asApi(userOf(w.tenant, 'director'));
  await expectApiNotThrottled();
  const { inputs, text, pdf } = await printed(reader, po.id);
  // a PDF 1.7 of one A4 page
  expect(pdf.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
  const body = pdf.toString('latin1');
  expect([...body.matchAll(/\/Type\s*\/Page(?![s\w])/g)]).toHaveLength(1);
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([0-9.]+)\s+([0-9.]+)\s*\]/.exec(body);
  expect([Math.round(Number(box?.[1])), Math.round(Number(box?.[2]))]).toEqual([595, 842]);

  // O-01's built half, which nothing holds: the buyer as registered, the vendor's registration and address, the terms with
  // the retention held under the order, and a signatory
  for (const present of [w.tenant.name, w.company.gstin, w.address, vendor.name, vendor.gstin, 'Plot 9, Hadapsar Industrial Estate, Pune 411013']) expect(text, present).toContain(present);
  expect(text).toMatch(/signatory/i);
  expect(text).toMatch(/retention/i);
  expect(inputs['retention']).toBe('5%');
  // every input a fix adds is read by the template, or the PDF would not change with it
  expectKeysRead(Object.keys(inputs).filter((k) => !BASELINE.test(k)), 'O-01');
  // What O-01 still holds: the GST split by head. Whether a vendor's supply is CGST and SGST or IGST is its place of
  // supply, which no order or project records (CA-25, a statutory rule): one GST figure until it is answered
  await bug('O-01', {
    symptom: async () => {
      for (const absent of ['CGST', 'SGST', 'IGST']) expect(text, absent).not.toContain(absent);
    },
    fixed: async () => {
      for (const present of ['CGST', 'SGST', '9%', '10,440.00']) expect(text, present).toContain(present);
      // A unit beside each quantity is T-PO-100's (`l1_qty=15 m`); this order's lines are raised by the API with none.
    },
  });

  // CF-PO-04: nothing on the order page asks for it
  const page = await asUser(userOf(w.tenant, 'admin'));
  await open(page, `/purchase-orders/${po.id}`);
  await expectNotThrottled(page);
  await expect(statePill(page)).toHaveText('Approved');
  const control = page.locator('main').getByRole('button', { name: /^(pdf|print|download)/i }).or(page.locator('main').getByRole('link', { name: /^(pdf|print|download)/i }));
  await bug('CF-PO-04', {
    symptom: async () => {
      await expect(control).toHaveCount(0);
    },
    fixed: async () => {
      await expect(control.first()).toBeVisible();
    },
  });
});

test('T-RPT-075 · A draft order does not render as a clean PO', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const vendor = await intraStateVendor(w, testId);
  // Setup is by the roles that raise and approve an order. The approval is the shared `approvedOrder`, which decides as
  // finance (the default chain's stage, which the standing decision on CF-RG-101 keeps on finance, granting finance what
  // deciding needs). A tenant whose chain named another role would fail loudly at the helper's `expectStatus`
  // (`orders/_helpers.ts`), not quietly. The document is asked for by a login that holds every
  // module and action.
  const proc = asApi(userOf(w.tenant, 'proc'));
  const reader = asApi(userOf(w.tenant, 'director'));
  await expectApiNotThrottled();
  // the control: an approved order with the same vendor and lines
  const approved = await approvedOrder(w.tenant, { vendorId: vendor.id, lines: [L2, L3] });
  const draft = await raiseDraft(proc, { vendorId: vendor.id, lines: [L2, L3] });
  const pending = await pendingOrder(w.tenant, { vendorId: vendor.id, lines: [L2, L3] });
  const control = await snapshotOf(reader, approved.id);
  const WORDS = /draft|not for issue/i;
  // "in the document" is this file's own definition: present in the render's inputs, or in the template's code with its
  // comments stripped (the PDF's text is not read back, and no extractor is installed for it)
  const inCode = WORDS.test(CODE) || /"(draft|pending_approval|approved)"/.test(CODE);
  // the template reads the order's state once, in the grid that prints it (purchase-order.typ, the Date and State grid); every input read is
  // `sys.inputs.at(<literal>)` or field()'s own `key`, and `sys.inputs.<name>` dot access counts as a read too
  const stateReads = (CODE.match(/"state"/g) ?? []).length;
  const atArgs = [...CODE.matchAll(/sys\.inputs\.at\(\s*([^,)]*)/g)].map((m) => (m[1] ?? '').trim());
  const dotReads = [...CODE.matchAll(/sys\.inputs\.(?!at\b)([A-Za-z_]\w*)/g)].map((m) => m[1] ?? '');
  const otherInputReads = [
    ...atArgs.filter((arg) => arg !== 'key' && (!/^"[^"]*"$/.test(arg) || arg === '"state"')),
    ...dotReads.filter((name) => name === 'state'),
  ];
  for (const [name, po] of [['draft', draft], ['pending', pending]] as const) {
    const first = await reader.post<Doc>(`${PO}/${po.id}/document`);
    await bug('O-02', {
      symptom: async () => {
        expect(first.status, name).toBe(202);
        const snap = await snapshotOf(reader, po.id, null);
        expect(snap.inputs['number'], name).toBe(po.number);
        expect(snap.inputs['gross'], name).toBe('1,36,880.00');
        // (1) what differs between this render and the approved order's is the order's number and its state word (and the
        // day, only if the two were made on different days). Values are compared, on the keys both renders carry; while O-01
        // is open the key sets are the same, and once it is fixed the approved render may carry more (a signatory filled
        // from the approval), which is not what is compared.
        const shared = Object.keys(snap.inputs).filter((k) => k in control.inputs);
        if (isOpen('O-01')) expect(Object.keys(snap.inputs).sort(), `${name}: the same keys as the approved order's`).toEqual(Object.keys(control.inputs).sort());
        const differ = shared.filter((k) => snap.inputs[k] !== control.inputs[k] && k !== 'date').sort();
        expect(differ, `${name}: only the number and the state differ from the approved order's render`).toEqual(['number', 'state']);
        // (2) the template has neither the wording nor a state name to branch on
        expect(inCode, 'the template prints no draft wording and names no state').toBe(false);
        expect(stateReads, 'the template reads "state" once: the grid print').toBe(1);
        expect(otherInputReads, 'the template reads no other input, and not "state" by another path').toEqual([]);
        // (3) no input but the state word carries the wording
        expect(Object.entries(snap.inputs).filter(([k, v]) => k !== 'state' && WORDS.test(v)), `${name}: no input but the state carries it`).toEqual([]);
        // (4) the same template
        expect([snap.template, control.template], `${name}: the same template`).toEqual(['purchase-order', 'purchase-order']);
      },
      fixed: async () => {
        // the fix O-02 took: a draft or a pending order still renders (asked and queued), on the same template, and its
        // document says it is not for issue, in an input of its own (`issue_note`, services/worker/src/domain/purchase-order.ts);
        // the approved control carries the same key, empty
        expect(first.status, name).toBe(202);
        const snap = await snapshotOf(reader, po.id, null);
        expect(snap.template, name).toBe(control.template);
        expect(snap.inputs['issue_note'], `${name}: the document says it is not for issue`).toBe('DRAFT — NOT FOR ISSUE');
        expect(control.inputs['issue_note'], 'an approved order says nothing of the kind').toBe('');
        // and the template prints it, so the input cannot change without the PDF changing
        expect(CODE, 'the template reads the note').toMatch(/field\("issue_note"\)/);
      },
    });
  }
});

test('T-RPT-076 · The PO render snapshot matches the order', async ({ testId }) => {
  const w = await world();
  const vendor = await intraStateVendor(w, testId);
  const po = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L1] });
  const reader = asApi(userOf(w.tenant, 'director'));
  await expectApiNotThrottled();
  const doc = await rendered(reader, po.id);
  const snapshot = JSON.parse((await fetchBytes(doc.snapshot?.url ?? '')).bytes.toString('utf8')) as { inputs: Record<string, string> };
  const row = await poRow(w.tenant, po.id);
  // number, vendor and totals, from the database's paise (the snapshot holds them as the page prints them)
  expect({ number: snapshot.inputs['number'], vendor: snapshot.inputs['vendor'], taxable: snapshot.inputs['taxable'], gst: snapshot.inputs['gst'], gross: snapshot.inputs['gross'] }).toEqual({
    number: row.number,
    vendor: vendor.name,
    taxable: csvMoney(row.taxable),
    gst: csvMoney(row.gst),
    gross: csvMoney(row.gross),
  });
  expect([row.taxable, row.gst, row.gross]).toEqual(['131199990', '23615998', '154815988']);
  expect(doc.render?.checksum).toBe(String(await db.value(`SELECT checksum FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [w.tenant.id, po.id])));
  // asking again is the same render
  const again = await reader.post<Doc>(`${PO}/${po.id}/document`);
  expect(again.status).toBe(200);
  expect(again.body.render?.id).toBe(doc.render?.id);
});

test('T-RPT-077 · The PO PDF\'s date is the IST date', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  // a tenant of its own, whose order numbers carry the financial year (PO/<FY>/<n>), so the number has a year to agree with
  const w = await ownWorld(testInfo, ['admin', 'proc', 'finance', 'director']);
  expectStatus(
    await asApi(userOf(w.tenant, 'admin')).put('/api/v1/settings/number-series/purchase_order', { expectedFormatVersion: await seriesFormatVersion(w.tenant.id, 'purchase_order'), prefix: 'PO', separator: '/', padding: 4, includeFy: true, fyFormat: 'YYYY-YY', resetEachFy: true, startingNumber: 0 }),
    200,
    'number the orders by financial year',
  );
  const vendor = await intraStateVendor(w, testId);
  const po = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L2] });
  // the IST day the order was really created on, before anything is moved
  const real = String((await db.one(`SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, po.id]))['d']);
  // Plan deviation: the plan selects an order created between 00:00 and 05:30 IST from the database and skips when
  // there is none. That would skip on every run outside those hours, so one is made: the order's creation time is
  // moved to 20:00 UTC of IST-yesterday (01:30 IST today), where the two calendars always name different days.
  await sqlFixture(
    'no route back-dates an order; a fixed 20:00 UTC instant makes its UTC and IST days differ (RPT-D-14)',
    w.tenant.id,
    `UPDATE procurement.purchase_orders SET created_at = (((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::timestamp + interval '20 hours') AT TIME ZONE 'UTC' WHERE tenant_id = $1 AND id = $2::uuid`,
    [po.id],
  );
  const days = await db.one(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
    [w.tenant.id, po.id],
  );
  expect(days['ist']).toBe(todayIST());
  expect(days['utc']).not.toBe(days['ist']);
  const reader = asApi(userOf(w.tenant, 'director'));
  await expectApiNotThrottled();
  const { inputs } = await printed(reader, po.id);
  await bug('RPT-D-14', {
    symptom: async () => {
      expect(inputs['date']).toBe(String(days['utc']));
    },
    fixed: async () => {
      expect(inputs['date']).toBe(String(days['ist']));
    },
  });
  // the number's financial year is that of the IST day the order was really created on
  expect(inputs['number']).toBe(`PO/${financialYear(real)}/0001`);
  expect(po.number).toBe(inputs['number']);
});
