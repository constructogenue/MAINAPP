import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../support/fixtures';
import { expectStatus, type Api } from '../support/api';
import { db, companyVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import {
  F_L1,
  L1,
  L2,
  L3,
  PO,
  PROVISION,
  actor,
  approvedOrder,
  expectApiNotThrottled,
  expectNotThrottled,
  h1,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  pendingOrder,
  poRow,
  raise,
  statePill,
  userOf,
  type PoRef,
  asApi,
} from './_helpers';

/**
 * T-PO-097…104: the order's PDF (`POST|GET /purchase-orders/:id/document`, the
 * worker's render, `templates/purchase-order.typ`) and the order page printed.
 *
 * Plan deviations: the company's name is the tenant's legal name (no route
 * sets it: Settings › Company holds the GSTIN, PAN, address and footer), so the
 * buyer's name asserted is the tenant's own `legalName`.
 */

test.describe.configure({ mode: 'default' });

const COMPANY = {
  gstin: '27AAGCK6610R1ZZ',
  pan: 'AAGCK6610R',
  address: 'Survey 112, Baner Road, Pune, Maharashtra 411045',
  documentFooter: 'Subject to Pune jurisdiction',
};
const HAS = { gstin: '29AAHCH4821K1ZA', pan: 'AAHCH4821K', email: 'accounts@himanil-air.example', phone: '080 4112 7788', address: 'Plot 14, Peenya Industrial Area, Bengaluru 560058' };
const SFB = { gstin: '27ABCFS7314M1ZU', pan: 'ABCFS7314M' };

const tenantOf = ownTenantOnce('document', ['admin', 'proc', 'finance'], async (t) => {
  expectStatus(await asApi(userOf(t, 'admin')).put('/api/v1/settings/company', { ...COMPANY, expectedVersion: await companyVersion(t.id) }), 200, 'save the company profile');
});

const otherOf = ownTenantOnce('document-other', ['admin', 'proc']);

async function otherTenantOrder(testId: string): Promise<string> {
  const u = await otherOf();
  const vendor = await makeVendor(u, testId, 'Bhavani Hardware');
  return (await raise(asApi(userOf(u, 'proc')), { vendorId: vendor.id, lines: [L2] })).id;
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await otherOf();
});

interface Doc {
  readonly render: { id: string; state: string; checksum: string | null } | null;
  readonly pdf: { url: string } | null;
  readonly snapshot: { url: string } | null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function renderOf(as: Api, id: string): Promise<{ doc: Doc; first: number }> {
  const first = await as.post<Doc>(`${PO}/${id}/document`);
  expect([200, 202]).toContain(first.status);
  for (let i = 0; i < 60; i += 1) {
    const got = await as.get<Doc>(`${PO}/${id}/document`);
    expect(got.status).toBe(200);
    if (got.body.render?.state === 'rendered') return { doc: got.body, first: first.status };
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

const TEMPLATE = readFileSync(join(process.cwd(), 'services', 'worker', 'src', 'templates', 'purchase-order.typ'), 'utf8');

/**
 * What the PDF prints. Plan deviation: the plan parses the PDF's text. Typst writes it as glyph ids behind a font
 * (`pdfText` returns the ids, not the words), so it cannot be read. The PDF prints two things: the archived render
 * inputs (`inputs`, as `key=value;…`) and the literal labels in the template source (`printed` is both). A fixed
 * branch accepts a word from either, because a correct fix may add it to the template or to the inputs. The PDF
 * itself is fetched and checked to be a PDF.
 */
async function textOf(as: Api, id: string): Promise<{ inputs: string; printed: string }> {
  const { doc } = await renderOf(as, id);
  expect((await fetchBytes(doc.pdf?.url ?? '')).bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  const snapshot = JSON.parse((await fetchBytes(doc.snapshot?.url ?? '')).bytes.toString('utf8')) as { inputs: Record<string, string> };
  // unescaped as the template's `field()` prints each value (reports/po-document.spec.ts reads it so too)
  const inputs = Object.entries(snapshot.inputs).map(([k, v]) => `${k}=${v.replace(/\\(.)/g, '$1')}`).join(';');
  return { inputs, printed: `${inputs}\n${TEMPLATE}` };
}

test('T-PO-097 · There is no PDF, print or download control for an order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  const po = await approvedOrder(t, { vendorId: vendor.id, lines: [L1] });
  for (const role of ['proc', 'finance'] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, `/purchase-orders/${po.id}`);
    await expect(h1(page), role).toHaveText(po.number);
    await expect(statePill(page), role).toHaveText('Approved');
    await expectNotThrottled(page);
    const pdf = page.locator('main').getByRole('button', { name: /^(pdf|print|download)/i }).or(page.locator('main').getByRole('link', { name: /^(pdf|print|download)/i }));
    await bug('CF-PO-04', {
      symptom: async () => {
        await expect(pdf, role).toHaveCount(0);
      },
      fixed: async () => {
        await expect(pdf.first(), role).toBeVisible();
        // and it reaches the file: to a link minted now, and that link is a PDF
        const answered = await page.request.get(`/purchase-orders/${po.id}/document`, { maxRedirects: 0, timeout: 30_000 });
        expect(answered.status(), role).toBe(303);
        const file = await page.request.get(String(answered.headers()['location']));
        expect((await file.body()).subarray(0, 5).toString('latin1'), role).toBe('%PDF-');
        // saved, not opened in place of the app: the label says Download
        expect(file.headers()['content-disposition'], role).toMatch(/^attachment/);
      },
    });
  }
  // anything but the file comes back to the order's address, which says what it can: here, that there is no such order
  const page = await asUser(userOf(t, 'proc'));
  const nobody = randomUUID();
  await page.goto(`/purchase-orders/${nobody}/document`);
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${nobody}\\?pdf=refused$`));
  await expect(page.locator('main .empty b.es-h')).toHaveText('This order could not be found');
});

test('T-PO-098 · The PO document renders, archives and downloads', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  const po = await approvedOrder(t, { vendorId: vendor.id, lines: [L1] });
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const { doc, first } = await renderOf(proc, po.id);
  expect([200, 202]).toContain(first);
  expect(doc.render?.state).toBe('rendered');
  const pdf = await fetchBytes(doc.pdf?.url ?? '');
  expect(pdf.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(pdf.headers.get('content-disposition')).toMatch(new RegExp(`^attachment; filename="${po.number.replace(/[^A-Za-z0-9._-]/g, '-')}\.pdf"`));
  const text = pdf.bytes.toString('latin1');
  expect([...text.matchAll(/\/Type\s*\/Page(?![s\w])/g)]).toHaveLength(1);
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([0-9.]+)\s+([0-9.]+)\s*\]/.exec(text);
  expect(Math.round(Number(box?.[1])), 'A4 width in points').toBe(595);
  expect(Math.round(Number(box?.[2])), 'A4 height in points').toBe(842);
  const snap = await fetchBytes(doc.snapshot?.url ?? '');
  const snapshot = snap.bytes.toString('utf8');
  expect(snapshot).toContain(po.number);
  expect(snapshot).toContain(vendor.name);
  // the archived inputs hold the figures as the page prints them
  expect(JSON.parse(snapshot).inputs).toMatchObject({ number: po.number, vendor: vendor.name, gross: '15,48,159.88', taxable: '13,11,999.90', gst: '2,36,159.98' });
  expect((await poRow(t, po.id)).gross).toBe(F_L1.gross);
  const row = await db.one(`SELECT state, checksum FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [t.id, po.id]);
  expect(row['state']).toBe('rendered');
  expect(String(row['checksum'])).toBe(doc.render?.checksum);
  expect(String(row['checksum']).length).toBeGreaterThan(0);
});

test('T-PO-099 · Requesting the document again reuses the render', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  const po = await approvedOrder(t, { vendorId: vendor.id, lines: [L1] });
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const { doc } = await renderOf(proc, po.id);
  const again = await proc.post<Doc>(`${PO}/${po.id}/document`);
  // Plan deviation: the plan adds "nothing enqueued". The queue's tables are not read by this suite; a repeat that
  // enqueued would have made a second render row, and `requestRender` answers the same render id with 200.
  expect(again.status).toBe(200);
  expect(again.body.render?.id).toBe(doc.render?.id);
  expect(await db.value(`SELECT count(*)::int FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [t.id, po.id])).toBe(1);
});

test('T-PO-100 · The inter-state PO names neither party\'s registration and shows no IGST', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  const po = await approvedOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L1] });
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  // N-17-DOC: the firm's authorised signatory, recorded on Settings › Company, before the order is rendered
  const signatory = 'Meera Venkataraghavan';
  expectStatus(
    await asApi(userOf(t, 'admin')).put('/api/v1/settings/company', { ...COMPANY, signatory, expectedVersion: await companyVersion(t.id) }),
    200,
    'record the authorised signatory',
  );
  const { inputs, printed } = await textOf(proc, po.id);
  expect(inputs, 'the inputs hold the order').toContain(po.number);
  // O-01's built half: both parties' registrations, the vendor's address, the project, the firm's terms, the unit by its
  // quantity
  for (const present of [t.name, COMPANY.gstin, vendor.gstin, HAS.address, '2,36,159.98', prj.code, 'Subject to Pune jurisdiction']) expect(printed, present).toContain(present);
  expect(inputs).toContain('l1_qty=15 m;');
  // what O-01 holds: the head the GST is under, IGST for a supply from another state, needs its place of supply (CA-25)
  await bug('O-01', {
    symptom: async () => {
      expect(printed).not.toContain('IGST');
    },
    fixed: async () => {
      for (const present of ['IGST', '18%']) expect(printed, present).toContain(present);
    },
  });
  await bug('N-17-DOC', {
    symptom: async () => {
      // the order ends in "Authorised signatory" with no name above it: the render's inputs do not hold the signatory
      expect(printed).toContain('Authorised signatory');
      expect(printed).not.toContain(signatory);
    },
    fixed: async () => {
      // the name is in what the template prints above its "Authorised signatory" line (the template prints inputs, not words, in
      // this reading; see `textOf`)
      // N-17-DOC: the render input is `buyer_signatory`, the firm's signatory trimmed
      expect(inputs, 'the signatory is in the render inputs').toContain(`buyer_signatory=${signatory}`);
      expect(printed).toContain('Authorised signatory');
    },
  });
});

test('T-PO-101 · The intra-state PO shows no CGST and SGST split', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SFB);
  const po = await approvedOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const { inputs, printed } = await textOf(proc, po.id);
  expect(inputs).toContain(po.number);
  await bug('O-01', {
    symptom: async () => {
      expect(inputs).toContain('gst=20,880.00');
      expect(printed).not.toContain('CGST');
      expect(printed).not.toContain('SGST');
    },
    fixed: async () => {
      for (const present of ['CGST', 'SGST', '9%', '10,440.00']) expect(printed, present).toContain(present);
    },
  });
});

test('T-PO-102 · A draft or pending order renders as a clean "Purchase order"', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SFB);
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const draft: PoRef = await raise(proc, { vendorId: vendor.id, lines: [L2, L3] });
  const pending = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  for (const [name, po] of [['draft', draft], ['pending', pending]] as const) {
    const first = await proc.post<Doc>(`${PO}/${po.id}/document`);
    await bug('O-02', {
      symptom: async () => {
        expect([200, 202], name).toContain(first.status);
        const { inputs, printed } = await textOf(proc, po.id);
        expect(inputs, name).toContain(po.number);
        expect(inputs, name).toContain('gross=1,36,880.00');
        expect(printed, name).not.toContain('NOT FOR ISSUE');
      },
      fixed: async () => {
        if (first.status === 409) {
          expect(first.body, name).toMatchObject({ code: 'CONFLICT' });
          return;
        }
        const { printed } = await textOf(proc, po.id);
        expect(printed, name).toContain('DRAFT — NOT FOR ISSUE');
      },
    });
  }
});

test('T-PO-103 · Document routes refuse unknown, malformed and other-tenant ids', async ({ testId }) => {
  const t = await tenantOf();
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const theirs = await otherTenantOrder(testId);
  const missing = randomUUID();
  const other = await otherOf();
  const rendersOf = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM jobs.document_renders WHERE tenant_id = ANY($1::uuid[]) AND entity_id = ANY($2::uuid[])`, [[t.id, other.id], [missing, theirs]]));
  expect(await rendersOf()).toBe(0);
  for (const id of [missing, 'abc', theirs]) {
    for (const call of [() => proc.post(`${PO}/${id}/document`), () => proc.get(`${PO}/${id}/document`)]) {
      const res = await call();
      expect(res.status, id).toBe(404);
      expect(res.body, id).toMatchObject({ code: 'NOT_FOUND', message: 'No such purchase order.' });
    }
  }
  expect(await rendersOf()).toBe(0);
});

test('T-PO-104 · Printing the order page cuts off money and prints the app chrome', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  const po = await approvedOrder(t, { vendorId: vendor.id, lines: [L1] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(h1(page)).toHaveText(po.number);
  await expect(statePill(page)).toHaveText('Approved');
  await page.emulateMedia({ media: 'print' });
  // Plan deviation: as T-BOQ-print: the PDF's text is CID glyphs `pdfText` cannot read, so the printout is read
  // from the layout Chromium prints from (print media at the sheet's content width, 703 px). The PDF is still produced.
  const pdf = await page.pdf({ format: 'A4' });
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  // the sheet's content width: A4 less the stylesheet's 12 mm margins
  await page.setViewportSize({ width: 703, height: 1123 });
  const printed = await page.evaluate(() => {
    const shown = (el: Element | null): boolean => {
      if (el === null) return false;
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const figures = Array.from(document.querySelectorAll('main .num, main .hero .v')).filter((el) => /₹/.test(el.textContent ?? ''));
    return {
      sidebar: shown(document.querySelector('nav.side-nav')),
      topbar: shown(document.querySelector('header.topbar')),
      clipped: figures.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent ?? ''),
      figures: figures.length,
      // a hidden figure is neither clipped nor printed: count the ones that print
      printedFigures: figures.filter(shown).length,
    };
  });
  await expectNotThrottled(page);
  await bug('O-04', {
    symptom: async () => {
      // Plan deviation: the plan's second symptom, a clipped figure, is not pinned: it was not measured for the
      // symptom. The fixed branch requires that no figure is clipped.
      expect(printed.sidebar || printed.topbar).toBe(true);
    },
    fixed: async () => {
      expect(printed.sidebar).toBe(false);
      expect(printed.topbar).toBe(false);
      expect(printed.clipped).toEqual([]);
      expect(printed.figures).toBeGreaterThan(0);
      expect(printed.printedFigures, 'every figure of the order is on the paper').toBe(printed.figures);
    },
  });
});
