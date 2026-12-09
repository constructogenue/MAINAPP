import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script outside every tsconfig `include`; vitest resolves it at runtime.
import { discoverMigrations, planMigrations } from '../../../../scripts/migration-plan.mjs';
import { ACTION_KEYS, MODULE_KEYS } from '@cog/contracts';
import { memoryObjectStore, todayInIndia } from '@cog/service-kit';
import { createApp } from '../../src/app.js';
import { createPrincipalResolver } from '../../src/principal-resolver.js';
import { verifyLocalBearer } from '../../src/verify.js';

/**
 * ADR-0018: every route marked `list` in `route-projects.ts` returns only the rows of the caller's projects, and its
 * counts, totals and figures are computed under the same filter as its items. The last block drives every other shape
 * a route can declare: a project named in the path, the query or the body, a record that belongs to one, a firm-wide
 * register, and a route that makes a new project.
 *
 * Logins in one firm, the first three holding every module and every action but one:
 * - ALL holds `see_all_projects`;
 * - ONE does not, and is on project one's team;
 * - NONE does not, and is on no team;
 * - LITTLE holds every module and no action at all, for the order a refusal comes in.
 * Two projects carry a row of every kind each, and a purchase order, a document and a bill on no project sit
 * beside them. Each route is asked as each login, through the real app, authorize and database policies, as
 * `app_runtime`, so a missing filter in a handler or a query shows as another project's row in the answer.
 */

const REPO = join(import.meta.dirname, '../../../..');
const TENANT = '33333333-3333-4333-8333-333333333333';
const [ALL, ONE, NONE, LITTLE] = ['all@scope.test', 'one@scope.test', 'none@scope.test', 'little@scope.test'] as const;
const PRINCIPAL = { [ALL]: randomUUID(), [ONE]: randomUUID(), [NONE]: randomUUID(), [LITTLE]: randomUUID() } as const;
const P1 = randomUUID();
const P2 = randomUUID();
const CODE = { [P1]: 'SCOPE-ONE', [P2]: 'SCOPE-TWO' } as const;
const V = randomUUID();
const [O1, O2, ON, OP1, OP2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [B1, B2, BN] = [randomUUID(), randomUUID(), randomUUID()];

let postgres: StartedTestContainer;
let port: number;
let admin: pg.Client;
const storage = memoryObjectStore();
/** A PDF stored under a fresh STAGING key of the tenant's, as the upload form leaves it (RPT-C-31): what a registration names. */
function stored(label: string): string {
  const key = `tenants/${TENANT}/uploads/${randomUUID()}`;
  storage.objects.set(key, { bytes: new TextEncoder().encode(`%PDF-1.7\n% ${label}\n%%EOF\n`), contentType: 'application/pdf' });
  return key;
}
let pool: pg.Pool;
let app: ReturnType<typeof createApp>;

/** Insert one row into `table` as the superuser, inside the tenant's context; the columns are exactly those given. */
async function put(table: string, row: Record<string, unknown>): Promise<void> {
  const cols = Object.keys(row);
  await admin.query(
    `INSERT INTO ${table} (tenant_id, ${cols.map((c) => `"${c}"`).join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${String(i + 2)}`).join(', ')})`,
    [TENANT, ...cols.map((c) => row[c])],
  );
}

/** A vault document; its object key is fixed by the table to the tenant and the document's own id. */
async function putDocument(fileName: string, entityType: string, entityId: string, project: string | null): Promise<void> {
  const id = randomUUID();
  await put('workflow.documents', {
    id,
    entity_type: entityType,
    entity_id: entityId,
    file_name: fileName,
    content_type: 'application/pdf',
    size_bytes: 1,
    checksum: 'a'.repeat(64),
    object_key: `tenants/${TENANT}/documents/${id}`,
    uploaded_by: PRINCIPAL[ALL],
    ...(project === null ? {} : { project_id: project }),
  });
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  port = postgres.getMappedPort(5432);
  admin = new pg.Client({ host: 'localhost', port, user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();
  for (const { path } of planMigrations(discoverMigrations(join(REPO, 'services'))) as Array<{ path: string }>) {
    await admin.query(readFileSync(path, 'utf8'));
  }
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);

  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT]);
  await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, 'scope', 'Scope Private Limited', 'https://scope.test')`, [TENANT]);
  // the milestones workflow is an optional module, off until a firm turns it on
  await put('tenancy.tenant_modules', { module_key: 'delivery_milestones', enabled: true });
  // two roles that hold every module and every action, one of them without `see_all_projects`
  for (const role of ['sees_all', 'sees_own'] as const) {
    await put('identity.role_catalog', { role_key: role, label: role });
    for (const [kind, keys] of [['module', MODULE_KEYS], ['action', ACTION_KEYS]] as const) {
      for (const key of keys) {
        if (role === 'sees_own' && key === 'see_all_projects') continue;
        await put('identity.role_grants', { role_key: role, grant_kind: kind, grant_key: key });
      }
    }
  }
  await put('identity.role_catalog', { role_key: 'sees_little', label: 'sees_little' });
  for (const key of MODULE_KEYS) await put('identity.role_grants', { role_key: 'sees_little', grant_kind: 'module', grant_key: key });
  for (const [email, role] of [[ALL, 'sees_all'], [ONE, 'sees_own'], [NONE, 'sees_own'], [LITTLE, 'sees_little']] as const) {
    await put('identity.principals', { id: PRINCIPAL[email], kind: 'staff', external_id: email, email, roles: [role] });
    await admin.query('SELECT identity.register_principal($1, $2)', [email, PRINCIPAL[email]]);
  }

  for (const [id, n] of [[P1, 1], [P2, 2]] as const) {
    await put('projects.projects', { id, code: CODE[id], name: `Scope tower ${String(n)}`, client_name: `Scope client ${String(n)}`, state: 'in_progress', original_value: 10_000_000 * n });
    await put('projects.boq_items', { id: randomUUID(), project_id: id, item_no: 1, description: 'tile', uom: 'sqm', quantity_micros: 1_000_000, rate: 1000 * n, cost_rate: 500 * n });
    await put('projects.change_orders', { id: randomUUID(), project_id: id, number: `CO-${String(n)}`, title: `variation ${String(n)}`, cost_impact: 100 * n, state: 'pending_client', submitted_at: new Date().toISOString(), created_by: PRINCIPAL[ALL] });
    await put('projects.delivery_milestones', { project_id: id, name: `handover ${String(n)}`, planned_start: '2020-01-01', planned_finish: '2020-02-01', status: 'delayed', delay_reason: 'rain' });
    const report = randomUUID();
    await put('siteops.daily_reports', { id: report, project_id: id, report_date: todayInIndia(new Date()), created_by: 'site' });
    await put('siteops.daily_manpower', { id: randomUUID(), daily_report_id: report, floor: 'G', trade: 'civil', head_count: 5 * n });
    await put('siteops.site_issues', { project_id: id, title: `issue ${String(n)}`, raised_by: 'site', severity: 'blocking' });
    await put('finance.client_invoices', { id: randomUUID(), number: `INV-${String(n)}`, project_id: id, project_code: CODE[id], client_name: `Scope client ${String(n)}`, invoice_date: '2026-04-10', expected_on: '2026-05-10', supplier_state: '27', place_of_supply: '27', supply_type: 'intra_state', taxable: 1000 * n, cgst: 90 * n, sgst: 90 * n, gst_rate_bp: 1800, total: 1180 * n, provisional: true, created_by: PRINCIPAL[ALL] });
    await put('workflow.tasks', { id: randomUUID(), title: `task on ${CODE[id]}`, project_id: id, assigned_to: PRINCIPAL[ONE], assigned_by: PRINCIPAL[ALL] });
    await putDocument(`${CODE[id]}.pdf`, 'project', id, id);
  }
  await put('workflow.tasks', { id: randomUUID(), title: 'personal task', assigned_to: PRINCIPAL[ONE], assigned_by: PRINCIPAL[ALL] });
  await putDocument('no-project.pdf', 'vendor', V, null);
  await put('projects.project_members', { project_id: P1, principal_id: PRINCIPAL[ONE] });

  await put('procurement.vendors', { id: V, name: 'Scope Supplies', code: 'SCOPE-V1' });
  for (const [id, number, project, state, gross] of [
    [O1, 'PO-SCOPE-1', P1, 'approved', 1180],
    [O2, 'PO-SCOPE-2', P2, 'approved', 2360],
    [ON, 'PO-SCOPE-N', null, 'approved', 5900],
    [OP1, 'PO-SCOPE-P1', P1, 'pending_approval', 590],
    [OP2, 'PO-SCOPE-P2', P2, 'pending_approval', 1180],
  ] as const) {
    await put('procurement.purchase_orders', { id, number, vendor_id: V, project_id: project, state, taxable: Math.round(gross / 1.18), gst: gross - Math.round(gross / 1.18), gross });
  }
  for (const [order, n] of [[O1, 1], [O2, 2]] as const) {
    await put('procurement.purchase_order_lines', { id: randomUUID(), purchase_order_id: order, line_no: 1, description: 'tile', hsn_sac: '6907', quantity_micros: 1_000_000, unit_rate: 200 * n, gst_rate_bp: 1800, trade_code: 'CIVIL', contracted_unit_rate: 100 * n });
    await put('procurement.retention_holdings', { id: randomUUID(), purchase_order_id: order, vendor_id: V, gross_amount: 1180 * n, retained_amount: 118 * n, retention_rate_bp: 1000 });
  }
  for (const [bill, order, amount] of [[B1, O1, 1180], [B2, O2, 2360], [BN, ON, 5900]] as const) {
    await put('procurement.vendor_bills', { id: bill, purchase_order_id: order, vendor_id: V, bill_number: `BILL-${bill.slice(0, 4)}`, amount_claimed: amount, taxable_amount: Math.round((amount * 100) / 118), gst_amount: amount - Math.round((amount * 100) / 118), state: 'acknowledged', due_on: '2020-01-01', acknowledged_at: new Date().toISOString(), submitted_by: PRINCIPAL[ALL] });
  }
  for (const [bill, order, n] of [[B1, O1, 1], [B2, O2, 2]] as const) {
    await put('finance.vendor_payments', { id: randomUUID(), number: `PV-${String(n)}`, kind: 'bill', bill_id: bill, purchase_order_id: order, vendor_id: V, payee_name: 'Scope Supplies', paid_on: todayInIndia(new Date()), gross_amount: 1180 * n, taxable_amount: 1000 * n, gst_amount: 180 * n, tds_reason: 'no_section', retention_withheld: 118 * n, net_paid: 1062 * n, provisional: true, created_by: PRINCIPAL[ALL] });
  }
  // an agreed rate on the trade both orders' lines carry, and P2's order the later of the two, so the library's "last
  // ordered" is P2's for a caller who sees every project
  const contract = randomUUID();
  await put('procurement.rate_contracts', { id: contract, vendor_id: V, number: 'RC-SCOPE', title: 'Scope tiles', status: 'active' });
  await put('procurement.rate_contract_items', {
    contract_id: contract,
    vendor_id: V,
    trade_code: 'CIVIL',
    description: 'tile',
    uom: 'sqm',
    contract_rate: 100,
    valid_from: '2020-01-01',
    valid_to: '2099-01-01',
  });
  await admin.query(`UPDATE procurement.purchase_orders SET created_at = now() + interval '1 hour' WHERE tenant_id = $1 AND id = $2`, [TENANT, O2]);
  // every login has opened the same three records: an order on each project and a vendor
  for (const email of [ALL, ONE, NONE] as const) {
    for (const [kind, record, title, href, project] of [
      ['order', 'o1', 'PO-SCOPE-1', '/purchase-orders/o1', P1],
      ['order', 'o2', 'PO-SCOPE-2', '/purchase-orders/o2', P2],
      ['vendor', 'v1', 'Scope Supplies', '/vendors/v1', null],
    ] as const) {
      await put('workflow.recent_history', { principal_id: PRINCIPAL[email], kind, record_id: record, title, href, project_id: project });
    }
  }
  await admin.query('COMMIT');

  pool = new pg.Pool({ host: 'localhost', port, user: 'app_runtime', password: 'runtime_pw', database: 'cog', max: 4 });
  app = createApp({
    pool,
    resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
    statutoryOutputs: 'draft',
    storage,
  });
}, 300_000);

afterAll(async () => {
  await pool?.end();
  await admin?.end();
  await postgres?.stop();
});

type Json = Record<string, unknown>;

async function get(who: string, path: string): Promise<Json> {
  const res = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${who}` } });
  const text = await res.text();
  expect(res.status, `${who} ${path}: ${text}`).toBe(200);
  return JSON.parse(text) as Json;
}

const items = (body: Json): Json[] => body['items'] as Json[];
const field = (rows: Json[], name: string): string[] => rows.map((r) => String(r[name])).sort();
const sorted = (...xs: string[]): string[] => [...xs].sort();

describe('projects and what hangs off them', () => {
  it('GET /projects lists, counts and pages only the caller’s projects', async () => {
    for (const [who, expected] of [[ALL, [P1, P2]], [ONE, [P1]], [NONE, []]] as const) {
      const body = await get(who, '/projects');
      expect(field(items(body), 'id'), who).toEqual(sorted(...expected));
      expect(body['count'], who).toBe(expected.length);
    }
  });

  it('GET /projects/change-orders/unsigned', async () => {
    for (const [who, expected] of [[ALL, [P1, P2]], [ONE, [P1]], [NONE, []]] as const) {
      const body = await get(who, '/projects/change-orders/unsigned');
      expect(field(items(body), 'projectId'), who).toEqual(sorted(...expected));
    }
  });

  it('GET /design-build/milestones/this-week', async () => {
    for (const [who, expected] of [[ALL, [P1, P2]], [ONE, [P1]], [NONE, []]] as const) {
      const body = await get(who, '/design-build/milestones/this-week');
      expect(field(items(body), 'projectId'), who).toEqual(sorted(...expected));
      expect(body['delayedCount'], who).toBe(expected.length);
    }
  });

  it('GET /rollups/projects ranks only the caller’s projects, and its count agrees', async () => {
    for (const [who, expected] of [[ALL, [P1, P2]], [ONE, [P1]], [NONE, []]] as const) {
      const body = await get(who, '/rollups/projects');
      expect(field(items(body), 'id'), who).toEqual(sorted(...expected));
      expect(body['count'], who).toBe(expected.length);
    }
  });
});

describe('orders, bills and what is paid against them', () => {
  it('GET /purchase-orders: a project’s orders only, and the order that belongs to none is the all scope’s alone', async () => {
    const wanted = {
      [ALL]: ['PO-SCOPE-1', 'PO-SCOPE-2', 'PO-SCOPE-N', 'PO-SCOPE-P1', 'PO-SCOPE-P2'],
      [ONE]: ['PO-SCOPE-1', 'PO-SCOPE-P1'],
      [NONE]: [],
    } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders');
      expect(field(items(body), 'number'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
  });

  it('GET /purchase-orders/bills: bills through their orders, the page count and the summary under one filter', async () => {
    const wanted = { [ALL]: [B1, B2, BN], [ONE]: [B1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/bills?view=all');
      expect(field(items(body), 'id'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
      const summary = body['summary'] as { overdue: { count: number; total: string } };
      expect(summary.overdue.count, who).toBe(wanted[who].length);
    }
    const one = (await get(ONE, '/purchase-orders/bills?view=all'))['summary'] as { overdue: { total: string } };
    expect(one.overdue.total).toBe('1180');
  });

  it('GET /purchase-orders/bills/ageing buckets only the caller’s projects’ bills', async () => {
    const wanted = { [ALL]: ['9440', 3], [ONE]: ['1180', 1], [NONE]: ['0', 0] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/bills/ageing');
      expect([body['total'], body['openCount']], who).toEqual(wanted[who]);
    }
  });

  it('GET /purchase-orders/retention', async () => {
    const wanted = { [ALL]: [O1, O2], [ONE]: [O1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/retention');
      expect(field(items(body), 'purchaseOrderId'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
  });

  it('GET /purchase-orders/stock/receivable-lines: the order lines a receipt can name are the caller’s projects’ (J-05)', async () => {
    // O1 on P1 and O2 on P2 are approved with a line each, nothing received; ON is on no project and has no line
    const wanted = { [ALL]: [O1, O2], [ONE]: [O1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/stock/receivable-lines');
      expect(field(items(body), 'purchaseOrderId'), who).toEqual(sorted(...wanted[who]));
      expect(body['cutShort'], who).toBe(false);
    }
    // another project named is not a filter this caller can use
    const other = await app.request(`/api/v1/purchase-orders/stock/receivable-lines?projectId=${P2}`, { headers: { authorization: `Bearer ${ONE}` } });
    expect(other.status).toBe(404);
  });

  it('POST /purchase-orders/stock/receipts: a receipt names a line of the caller’s projects only, and writes nothing else (J-05)', async () => {
    const lineOf = async (order: string): Promise<string> =>
      (await admin.query<{ id: string }>('SELECT id FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2', [TENANT, order])).rows[0]!.id;
    const send = async (who: string, path: string, body: unknown): Promise<Response> =>
      app.request(`/api/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await send(ALL, '/purchase-orders/stock/locations', { name: 'Scope store' })).status).toBe(201);
    const made = await send(ALL, '/purchase-orders/stock/items', { name: 'Scope tile', uom: 'nos', category: 'Materials' });
    expect(made.status).toBe(201);
    const item = ((await made.json()) as { id: string }).id;
    const receipts = async (): Promise<number> =>
      Number((await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM procurement.stock_movements WHERE tenant_id = $1 AND stock_item_id = $2', [TENANT, item])).rows[0]?.n);
    const receipt = (line: string) => ({ stockItemId: item, warehouse: 'Scope store', quantityWhole: 1, quantityMillionths: 0, purchaseOrderLineId: line });
    // P2's order line, from a login on P1 only: not here, and nothing received
    const elsewhere = await send(ONE, '/purchase-orders/stock/receipts', receipt(await lineOf(O2)));
    expect(elsewhere.status).toBe(404);
    expect(await receipts()).toBe(0);
    // its own project's line: received
    expect((await send(ONE, '/purchase-orders/stock/receipts', receipt(await lineOf(O1)))).status).toBe(204);
    expect(await receipts()).toBe(1);
  });

  it('GET /purchase-orders/rate-deviations', async () => {
    const wanted = { [ALL]: [O1, O2], [ONE]: [O1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/rate-deviations');
      expect(field(items(body), 'purchaseOrderId'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
  });

  it('GET /purchase-orders/vendors: the vendors are the firm’s, and what is ordered from them is the caller’s', async () => {
    // O1 and OP1 on P1; O2 and OP2 on P2; ON on no project
    const wanted = { [ALL]: [5, '11210', 5], [ONE]: [2, '1770', 2], [NONE]: [0, '0', 0] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/purchase-orders/vendors');
      const row = items(body).find((v) => v['id'] === V);
      expect([row?.['openOrders'], row?.['openOrdersTotal']], who).toEqual([wanted[who][0], wanted[who][1]]);
      expect(row?.['lastOrderedAt'] === null, who).toBe(wanted[who][0] === 0);
      const open = (body['summary'] as { openOrders: { count: number; total: string } }).openOrders;
      expect([open.count, open.total], who).toEqual([wanted[who][2], wanted[who][1]]);
    }
  });

  it('GET /rollups/rate-library: the order last raised against a rate is the caller’s', async () => {
    const last = async (who: string): Promise<unknown> => {
      const row = items(await get(who, '/rollups/rate-library'))[0];
      return (row?.['lastOrdered'] as { orderId: string } | null)?.orderId ?? null;
    };
    expect(await last(ALL)).toBe(O2);
    expect(await last(ONE)).toBe(O1);
    expect(await last(NONE)).toBeNull();
  });

  it('GET /rollups/rate-analysis counts the lines of the caller’s orders', async () => {
    const wanted = { [ALL]: 2, [ONE]: 1, [NONE]: 0 } as const;
    for (const who of [ALL, ONE, NONE] as const) expect((await get(who, '/rollups/rate-analysis'))['orderLines'], who).toBe(wanted[who]);
  });

  it('GET /money/payments: payments through their orders, and the month’s summary under the same filter', async () => {
    const wanted = { [ALL]: [O1, O2], [ONE]: [O1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/money/payments');
      expect(field(items(body), 'purchaseOrderId'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
    const summary = (await get(ONE, '/money/payments'))['summary'] as { paidThisMonth: { count: number; gross: string }; retentionHeld: string };
    expect(summary.paidThisMonth.count).toBe(1);
    expect(summary.paidThisMonth.gross).toBe('1180');
    expect(summary.retentionHeld).toBe('118');
  });

  it('GET /money/retention: holdings, their count and the held total', async () => {
    const wanted = { [ALL]: [O1, O2], [ONE]: [O1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/money/retention');
      expect(field(items(body), 'purchaseOrderId'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
    expect(((await get(ONE, '/money/retention'))['summary'] as { held: string }).held).toBe('118');
    expect(((await get(ALL, '/money/retention'))['summary'] as { held: string }).held).toBe('354');
  });

  it('GET /money/client-invoices: invoices, their count and the receivable summary', async () => {
    const wanted = { [ALL]: [P1, P2], [ONE]: [P1], [NONE]: [] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/money/client-invoices');
      expect(field(items(body), 'projectId'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
    }
    expect(((await get(ONE, '/money/client-invoices'))['summary'] as { invoiced: string }).invoiced).toBe('1180');
    expect(((await get(ALL, '/money/client-invoices'))['summary'] as { invoiced: string }).invoiced).toBe('3540');
  });

  it('GET /money/client-invoices/ageing buckets only the caller’s projects’ invoices', async () => {
    const wanted = { [ALL]: ['3540', 2], [ONE]: ['1180', 1], [NONE]: ['0', 0] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/money/client-invoices/ageing');
      expect([body['total'], body['openCount']], who).toEqual(wanted[who]);
    }
  });

  it('GET one bill, payment, retention position and tax invoice by its id: its project’s caller reads it, no other (CF-MNY-08)', async () => {
    const status = async (who: string, path: string): Promise<number> => {
      const res = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${who}` } });
      if (res.status !== 200) expect(((await res.json()) as { code: string }).code, `${who} ${path}`).toBe('NOT_FOUND');
      return res.status;
    };
    // a voucher and a holding on the order that belongs to no project, and a retention release paid on project two's: the
    // firm's alone, and project two's, asked of each login below. Added here and removed at the end, as the lists above
    // count and total without them
    const extra = { paid: randomUUID(), released: randomUUID(), held: randomUUID() };
    const paid = { vendor_id: V, payee_name: 'Scope Supplies', paid_on: todayInIndia(new Date()), tds_reason: 'no_section', provisional: true, created_by: PRINCIPAL[ALL] };
    await put('finance.vendor_payments', { ...paid, id: extra.paid, number: 'PV-N', kind: 'bill', bill_id: BN, purchase_order_id: ON, gross_amount: 5900, taxable_amount: 5000, gst_amount: 900, retention_withheld: 0, net_paid: 5900 });
    await put('finance.vendor_payments', { ...paid, id: extra.released, number: 'PV-R2', kind: 'retention_release', tds_reason: 'retention_release', bill_id: null, purchase_order_id: O2, gross_amount: 236, taxable_amount: 236, gst_amount: 0, retention_withheld: 0, net_paid: 236 });
    await put('procurement.retention_holdings', { id: extra.held, purchase_order_id: ON, vendor_id: V, gross_amount: 5900, retained_amount: 590, retention_rate_bp: 1000 });
    try {
      for (const [list, one, onProjectOne] of [
        ['/purchase-orders/bills?view=all', '/purchase-orders/bills/', (r: Json) => r['purchaseOrderId'] === O1],
        ['/money/payments', '/money/payments/', (r: Json) => r['purchaseOrderId'] === O1],
        ['/money/retention', '/money/retention/', (r: Json) => r['purchaseOrderId'] === O1],
        ['/money/client-invoices', '/money/client-invoices/', (r: Json) => r['projectId'] === P1],
      ] as const) {
        const rows = items(await get(ALL, list));
        // project one's and another's, or the rule below is asked of one side only
        expect([rows.some(onProjectOne), rows.some((r) => !onProjectOne(r))], list).toEqual([true, true]);
        for (const row of rows) {
          const path = `${one}${String(row['id'])}`;
          expect(await status(ALL, path), `ALL ${path}`).toBe(200);
          expect(await status(ONE, path), `ONE ${path}`).toBe(onProjectOne(row) ? 200 : 404);
          expect(await status(NONE, path), `NONE ${path}`).toBe(404);
          // the read is the row the list gave, whole: the same figures, the same facts
          expect(await get(ALL, path), `the read of ${path}`).toEqual(row);
        }
      }
      // the rows added above were among those asked
      const asked = [...items(await get(ALL, '/money/payments')), ...items(await get(ALL, '/money/retention'))].map((r) => r['id']);
      expect(asked).toEqual(expect.arrayContaining([extra.paid, extra.released, extra.held]));
    } finally {
      await admin.query('BEGIN');
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT]);
      await admin.query('DELETE FROM finance.vendor_payments WHERE id = ANY($1::uuid[])', [[extra.paid, extra.released]]);
      await admin.query('DELETE FROM procurement.retention_holdings WHERE id = $1', [extra.held]);
      await admin.query('COMMIT');
    }
  });

  it('GET /money/by-month', async () => {
    const out = async (who: string): Promise<bigint> => {
      const body = await get(who, '/money/by-month');
      return (body['months'] as Array<{ paidOut: string }>).reduce((sum, m) => sum + BigInt(m.paidOut), 0n);
    };
    expect(await out(ALL)).toBe(1062n + 2124n);
    expect(await out(ONE)).toBe(1062n);
    expect(await out(NONE)).toBe(0n);
  });
});

describe('Today and the shell', () => {
  it('GET /today/blocked-approvals counts only the orders waiting on the caller’s projects', async () => {
    const wanted = { [ALL]: 2, [ONE]: 1, [NONE]: 0 } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/today/blocked-approvals');
      expect(body['count'], who).toBe(wanted[who]);
      expect(items(body).length, who).toBe(wanted[who]);
    }
  });

  it('GET /today/margin-at-risk is the sum over the caller’s projects, and absent when it has none to measure', async () => {
    // approved orders ex GST against the ex-GST cost budget (RPT-D-25): P1 1000 taxable over 500, P2 2000 over 1000
    const wanted = { [ALL]: ['present', '1500', [P1, P2]], [ONE]: ['present', '500', [P1]], [NONE]: ['absent', undefined, []] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/today/margin-at-risk');
      expect([body['status'], body['total']], who).toEqual([wanted[who][0], wanted[who][1]]);
      expect(field((body['items'] as Json[] | undefined) ?? [], 'projectId'), who).toEqual(sorted(...wanted[who][2]));
    }
  });

  it('GET /today/hero ranks the caller’s queue, not the firm’s', async () => {
    const hero = async (who: string): Promise<Json> => (await get(who, '/today/hero'))['hero'] as Json;
    expect(await hero(ALL)).toMatchObject({ kind: 'blocked-approvals', count: 2, total: '1770' });
    expect(await hero(ONE)).toMatchObject({ kind: 'blocked-approvals', count: 1, total: '590' });
    expect(await hero(NONE)).toMatchObject({ kind: 'ordered-so-far', total: '0', orderCount: 0 });
  });

  it('GET /today/spend-by-trade totals only the caller’s projects’ lines', async () => {
    const wanted = { [ALL]: '708', [ONE]: '236', [NONE]: '0' } as const;
    for (const who of [ALL, ONE, NONE] as const) expect((await get(who, '/today/spend-by-trade'))['total'], who).toBe(wanted[who]);
  });

  it('GET /today/weekly sums ordered-so-far over the caller’s projects', async () => {
    const ordered = async (who: string): Promise<bigint> => {
      const wire = ((await get(who, '/today/weekly'))['orderedSoFar'] as { wire: string[] }).wire;
      return BigInt(wire[wire.length - 1] ?? '0');
    };
    // O1 + OP1 for ONE (1180 + 590); all five orders for ALL, the one on no project included (1180 + 2360 + 5900 + 590 + 1180)
    expect(await ordered(ONE)).toBe(1770n);
    expect(await ordered(ALL)).toBe(11210n);
    expect(await ordered(NONE)).toBe(0n);
  });

  it('GET /today/cash-against-payables', async () => {
    const overdue = async (who: string): Promise<number> =>
      ((await get(who, '/today/cash-against-payables'))['payables'] as { overdue: { count: number } }).overdue.count;
    expect(await overdue(ALL)).toBe(3);
    expect(await overdue(ONE)).toBe(1);
    expect(await overdue(NONE)).toBe(0);
  });

  it('GET /siteops/today counts only the caller’s sites, reports and issues', async () => {
    const wanted = { [ALL]: [10 + 5, 2], [ONE]: [5, 1], [NONE]: [0, 0] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/siteops/today');
      expect(body['onSite'] ?? 0, who).toBe(wanted[who][0]);
      expect(body['openIssues'], who).toBe(wanted[who][1]);
      expect(body['sitesTotal'], who).toBe(who === ALL ? 2 : who === ONE ? 1 : 0);
    }
  });

  it('GET /siteops/daily-reports and /siteops/issues', async () => {
    for (const [who, expected] of [[ALL, [P1, P2]], [ONE, [P1]], [NONE, []]] as const) {
      const reports = await get(who, '/siteops/daily-reports');
      expect(field(items(reports), 'projectId'), who).toEqual(sorted(...expected));
      expect(reports['count'], who).toBe(expected.length);
      const issues = await get(who, '/siteops/issues');
      expect(field(items(issues), 'projectId'), who).toEqual(sorted(...expected));
      expect(issues['count'], who).toBe(expected.length);
      expect((issues['summary'] as { blocking: number }).blocking, who).toBe(expected.length);
    }
  });

  it('GET /workflow/documents: a project’s documents only; the one that belongs to none is the all scope’s alone', async () => {
    const wanted = {
      [ALL]: ['SCOPE-ONE.pdf', 'SCOPE-TWO.pdf', 'no-project.pdf'],
      [ONE]: ['SCOPE-ONE.pdf'],
      [NONE]: [],
    } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/workflow/documents');
      expect(field(items(body), 'fileName'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
      expect((body['summary'] as { total: number }).total, who).toBe(wanted[who].length);
    }
  });

  it('GET /workflow/tasks: a project’s tasks and the personal ones', async () => {
    const wanted = {
      [ALL]: ['personal task', 'task on SCOPE-ONE', 'task on SCOPE-TWO'],
      [ONE]: ['personal task', 'task on SCOPE-ONE'],
      [NONE]: ['personal task'],
    } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      const body = await get(who, '/workflow/tasks');
      expect(field(items(body), 'title'), who).toEqual(sorted(...wanted[who]));
      expect(body['count'], who).toBe(wanted[who].length);
      expect((body['summary'] as { open: number }).open, who).toBe(wanted[who].length);
    }
  });

  it('GET /shell/counts narrows what it counts to the caller’s projects', async () => {
    const overdue = async (who: string): Promise<number> => (await get(who, '/shell/counts'))['overdue'] as number;
    expect(await overdue(ALL)).toBe(3);
    expect(await overdue(ONE)).toBe(1);
    expect(await overdue(NONE)).toBe(0);
  });

  it('GET /shell/history, /shell/my-projects and /shell/search', async () => {
    // the trail is the caller's own; an entry on a project outside the caller's reach is left out, and an entry on
    // no project (a vendor) stays
    const trail = { [ALL]: ['PO-SCOPE-1', 'PO-SCOPE-2', 'Scope Supplies'], [ONE]: ['PO-SCOPE-1', 'Scope Supplies'], [NONE]: ['Scope Supplies'] } as const;
    for (const who of [ALL, ONE, NONE] as const) {
      expect(field(items(await get(who, '/shell/history')), 'title'), who).toEqual(sorted(...trail[who]));
    }
    const mine = await get(ONE, '/shell/my-projects');
    expect(mine['mine']).toEqual([P1]);
    const found = async (who: string, q: string): Promise<string[]> =>
      field(items(await get(who, `/shell/search?q=${encodeURIComponent(q)}`)), 'title');
    expect(await found(ALL, 'SCOPE')).toEqual(expect.arrayContaining(['PO-SCOPE-1', 'PO-SCOPE-2', 'PO-SCOPE-N']));
    const own = await found(ONE, 'SCOPE');
    expect(own).toContain('PO-SCOPE-1');
    expect(own).not.toContain('PO-SCOPE-2');
    expect(own).not.toContain('PO-SCOPE-N');
    expect(own.some((t) => t.includes('SCOPE-TWO'))).toBe(false);
    expect(own.some((t) => t.includes('SCOPE-ONE'))).toBe(true);
    expect(await found(NONE, 'SCOPE')).not.toEqual(expect.arrayContaining(['PO-SCOPE-1']));
    expect((await found(NONE, 'SCOPE')).some((t) => t.includes('SCOPE-ONE') || t.includes('SCOPE-TWO'))).toBe(false);
  });

  it('GET /shell/names is a lookup of staff names for ids the caller already holds, not project data', async () => {
    const body = await get(ONE, `/shell/names?ids=${PRINCIPAL[ALL]}`);
    expect(items(body).map((i) => i['id'])).toEqual([PRINCIPAL[ALL]]);
  });
});

/** A request through the real app, as `who`: its status, its body and its JSON when it has one. */
async function call(who: string, method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<{ status: number; text: string; json: Json }> {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { 'content-type': contentType }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // an empty 204, or a refusal that is not JSON: `text` carries it
  }
  return { status: res.status, text, json };
}
/** One value from the database, read as the superuser: the column named `v` of the first row. */
const value = async (sql: string, ...params: unknown[]): Promise<unknown> => (await admin.query(sql, params)).rows[0]?.['v'];

describe('every other way a route names its project', () => {
  /** The scope's own answer, which is the answer another tenant's record gets. */
  const notHere = (r: { status: number; text: string; json: Json }, what: string): void => {
    expect(r.status, `${what}: ${r.text}`).toBe(404);
    expect(r.json, what).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
  };
  const tasksOn = (project: string): Promise<unknown> => value(`SELECT count(*)::int AS v FROM workflow.tasks WHERE tenant_id = $1 AND project_id = $2`, TENANT, project);

  it('a project in the path: on the team, or every project; otherwise as if it were not there', async () => {
    for (const path of [`/projects/${P2}/boq`, `/projects/${P2}`, `/siteops/imprest/${P2}`]) {
      notHere(await call(ONE, 'GET', path), `ONE ${path}`);
      notHere(await call(NONE, 'GET', path), `NONE ${path}`);
      expect((await call(ALL, 'GET', path)).status, `ALL ${path}`).toBe(200);
    }
    expect((await call(ONE, 'GET', `/projects/${P1}/boq`)).status).toBe(200);
    expect((await call(ONE, 'GET', `/projects/${P1}`)).status).toBe(200);
  });

  it('a project in the query: the filter is checked, not just applied', async () => {
    notHere(await call(ONE, 'GET', `/money/client-invoices?projectId=${P2}`), 'ONE, filtered to P2');
    const own = await call(ONE, 'GET', `/money/client-invoices?projectId=${P1}`);
    expect(own.status).toBe(200);
    expect(field(items(own.json), 'projectId')).toEqual([P1]);
    expect(field(items((await call(ALL, 'GET', `/money/client-invoices?projectId=${P2}`)).json), 'projectId')).toEqual([P2]);
  });

  it('a project in the body: refused with nothing written, whatever the content type claims', async () => {
    const task = (project: string): Json => ({ title: 'Check the tile lines', projectId: project, assignedTo: PRINCIPAL[ONE] });
    const before = await tasksOn(P2);
    notHere(await call(ONE, 'POST', '/workflow/tasks', task(P2)), 'ONE, a task on P2');
    // the handler reads the body as JSON whatever the header says, so the check must too
    notHere(await call(ONE, 'POST', '/workflow/tasks', task(P2), 'text/plain'), 'ONE, the same body as text/plain');
    expect(await tasksOn(P2)).toBe(before);
    expect((await call(ONE, 'POST', '/workflow/tasks', task(P1))).status).toBe(201);
  });

  it('a record: through its own project or its parent order, and one on no project is only for every project', async () => {
    notHere(await call(ONE, 'GET', `/purchase-orders/${O2}`), 'an order on P2');
    notHere(await call(ONE, 'GET', `/purchase-orders/${O2}/lines`), 'the lines of that order');
    notHere(await call(ONE, 'GET', `/purchase-orders/${ON}`), 'an order on no project');
    expect((await call(ONE, 'GET', `/purchase-orders/${O1}`)).status).toBe(200);
    expect((await call(ALL, 'GET', `/purchase-orders/${O2}`)).status).toBe(200);
    expect((await call(ALL, 'GET', `/purchase-orders/${ON}`)).status).toBe(200);

    // a bill reaches its project through its order; the write is refused and the bill stays as it was
    const billState = (id: string): Promise<unknown> => value(`SELECT state AS v FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, TENANT, id);
    const stateBefore = await billState(B2);
    notHere(await call(ONE, 'POST', `/purchase-orders/bills/${B2}/acknowledge`, { expectedVersion: 1 }), 'the bill on P2');
    expect(await billState(B2)).toBe(stateBefore);

    const issue = await value(`SELECT id::text AS v FROM siteops.site_issues WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, TENANT, P2);
    notHere(await call(ONE, 'POST', `/siteops/issues/${String(issue)}/resolve`, {}), 'the issue on P2');

    // no such record is the handler's own not-found, not the scope's: nothing was decided about a project
    const missing = await call(ONE, 'GET', `/purchase-orders/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.json['message']).not.toBe('Not here.');
  });

  it('a task on no project is personal: anyone reaches it, and a task on another project is refused', async () => {
    const made = await call(NONE, 'POST', '/workflow/tasks', { title: 'Call the site', assignedTo: PRINCIPAL[NONE] });
    expect(made.status, made.text).toBe(201);
    expect((await call(NONE, 'DELETE', `/workflow/tasks/${String(made.json['id'])}`)).status).toBeLessThan(300);

    const onP2 = await value(`SELECT id::text AS v FROM workflow.tasks WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, TENANT, P2);
    notHere(await call(NONE, 'DELETE', `/workflow/tasks/${String(onP2)}`), 'a task on P2');
    expect(await value(`SELECT count(*)::int AS v FROM workflow.tasks WHERE tenant_id = $1 AND id = $2`, TENANT, onP2)).toBe(1);
  });

  it('a record named in the body: retention against an order', async () => {
    const body = (order: string): Json => ({ purchaseOrderId: order, retentionRateBp: 500 });
    notHere(await call(ONE, 'POST', '/purchase-orders/retention', body(O2)), 'an order on P2');
    notHere(await call(ONE, 'POST', '/purchase-orders/retention', body(ON)), 'an order on no project');
    // O1 already holds retention: refused by the route for that, not by the scope
    const own = await call(ONE, 'POST', '/purchase-orders/retention', body(O1));
    expect(own.json['message'], own.text).not.toBe('Not here.');
  });

  it('a record named by type: comments and approval history', async () => {
    notHere(await call(ONE, 'GET', `/records/purchase_order/${O2}/comments`), 'comments on the order on P2');
    notHere(await call(ONE, 'POST', `/records/purchase_order/${O2}/comments`, { body: 'Please check' }), 'a comment on the order on P2');
    notHere(await call(ONE, 'GET', `/records/project/${P2}/comments`), 'comments on P2');
    notHere(await call(ONE, 'GET', `/workflow/history/purchase_order/${O2}`), 'the approval history of the order on P2');
    // a chain's other subjects answer to their own project too (J-12): a payment to its bill's, a BOQ to the project itself
    notHere(await call(ONE, 'GET', `/approvals/payment_request/${B2}/steps`), 'the steps of a payment on P2');
    notHere(await call(ONE, 'POST', `/approvals/payment_request/${B2}/approve`, { expectedVersion: 1 }), 'approving a payment on P2');
    notHere(await call(ONE, 'POST', `/approvals/boq_schedule/${P2}/approve`, { expectedVersion: 1 }), 'approving the BOQ of P2');
    expect((await call(ONE, 'GET', `/records/purchase_order/${O1}/comments`)).status).toBe(200);
    expect((await call(ONE, 'GET', `/records/project/${P1}/comments`)).status).toBe(200);
    expect((await call(ONE, 'GET', `/workflow/history/purchase_order/${O1}`)).status).toBe(200);
    expect((await call(ALL, 'GET', `/records/purchase_order/${O2}/comments`)).status).toBe(200);
    // a lead comes before any project: the scope has nothing to say
    expect((await call(ONE, 'GET', `/records/lead/${randomUUID()}/comments`)).json['message']).not.toBe('Not here.');
  });

  it('a register kept for the whole firm is refused with the reason, not shown in part', async () => {
    for (const path of ['/money/tds/challan', '/money/tds/26q', '/workflow/audit']) {
      for (const who of [ONE, NONE] as const) {
        const refused = await call(who, 'GET', path);
        expect(refused.status, `${who} ${path}`).toBe(403);
        expect(refused.json['code']).toBe('FORBIDDEN');
        expect(String(refused.json['message'])).toContain('covers every project');
      }
      const all = await call(ALL, 'GET', path);
      expect(all.status, `ALL ${path}: ${all.text}`).toBe(200);
    }
  });

  it('the team keeps its own rule: a holder of the settings power reads a team it is not on', async () => {
    // ONE holds every action but see_all_projects, `manage_settings` included (`mayReadTeam`)
    expect((await call(ONE, 'GET', `/projects/${P2}/team`)).status).toBe(200);
  });

  it('a record named in another spelling of its id is the same record', async () => {
    const order = O2;
    for (const [what, spelled] of [
      ['braces', `{${order}}`],
      ['no hyphens', order.replace(/-/g, '')],
      ['capitals', order.toUpperCase()],
    ] as const) {
      notHere(await call(ONE, 'GET', `/purchase-orders/${spelled}`), `a record in the path, ${what}`);
      notHere(await call(ONE, 'GET', `/workflow/history/purchase_order/${spelled}`), `a record's history, ${what}`);
    }
    // and an id that is no uuid at all is still its handler's to refuse
    const garbage = await call(ONE, 'GET', '/purchase-orders/not-an-id');
    expect(garbage.status).toBe(404);
    expect(garbage.json['message']).not.toBe('Not here.');
  });

  it('a file names a project, a record, or both: every one of them must be the caller’s', async () => {
    const file = (o: Json): Json => ({ objectKey: `tenants/${TENANT}/documents/${randomUUID()}`, fileName: 'a.pdf', ...o });
    const variationOnP2 = String(await value(`SELECT id::text AS v FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, TENANT, P2));
    const reportOnP2 = String(await value(`SELECT id::text AS v FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2`, TENANT, P2));
    const count = (): Promise<unknown> => value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT);
    const before = await count();
    for (const [what, body] of [
      ['its own project, and the variation of another', { projectId: P1, entityType: 'change_order', entityId: variationOnP2 }],
      ['its own project, hanging on another', { projectId: P1, entityType: 'project', entityId: P2 }],
      ['another project as the record', { entityType: 'project', entityId: P2 }],
      ['another project', { projectId: P2, entityType: 'vendor', entityId: V }],
      ['an order on no project', { projectId: P1, entityType: 'purchase_order', entityId: ON }],
      ['its own project, hanging on a daily report of another', { projectId: P1, entityType: 'site_report', entityId: reportOnP2 }],
      ['its own project, on a type nothing here can place', { projectId: P1, entityType: 'no_such_record', entityId: reportOnP2 }],
      ['a type the map only inherits', { projectId: P1, entityType: '__proto__', entityId: reportOnP2 }],
      // Postgres reads these as P2 and the resolvers do not read them at all: the same id, spelled so the check misses it
      ['another project, in braces', { entityType: 'project', entityId: `{${P2}}` }],
      ['another project, without hyphens', { entityType: 'project', entityId: P2.replace(/-/g, '') }],
      ['another project, in capitals', { entityType: 'project', entityId: P2.toUpperCase() }],
      ['a variation of another, in braces', { projectId: P1, entityType: 'change_order', entityId: `{${variationOnP2}}` }],
      // and a record that is not there: nothing after this would answer for it
      ['a project that does not exist', { entityType: 'project', entityId: randomUUID() }],
      // no project named, and another's only through the record: a kind filed on the project itself against another's id,
      // and a record of another. The route's scope places each as the registration's stamp does (the same map) and refuses
      // them first; workflow's own check behind it (1779cfb) is the second wall, which workflow's suite drives
      ['another project, as a drawing filed on it', { entityType: 'drawing', entityId: P2 }],
      ['another project, as a site report filed on it', { entityType: 'site_report', entityId: P2 }],
      ['an order of another project, with no project named', { entityType: 'purchase_order', entityId: O2 }],
    ] as const) {
      notHere(await call(ONE, 'POST', '/workflow/documents', file(body)), what);
    }
    expect(await count()).toBe(before);
    // on no project at all: a file it could not open, refused on the field
    const nowhere = await call(ONE, 'POST', '/workflow/documents', file({ entityType: 'vendor', entityId: V }));
    expect(nowhere.status, nowhere.text).toBe(400);
    expect(nowhere.json['details']).toEqual([{ path: 'projectId', reason: 'Your role reaches only the projects you are on, so a file must be on one of them.' }]);
    expect(await count()).toBe(before);
    // its own: past the scope, and then the route's own answer (nothing was stored under that key)
    expect((await call(ONE, 'POST', '/workflow/documents', file({ entityType: 'project', entityId: P1 }))).json['message']).not.toBe('Not here.');
    // a login that sees every project files on a vendor as it always has: past the scope too
    const firmWide = await call(ALL, 'POST', '/workflow/documents', file({ entityType: 'vendor', entityId: V }));
    expect(firmWide.json['details']).toBeUndefined();
    expect(firmWide.json['message']).not.toBe('Not here.');
  });

  it('an order is raised on the caller’s project: on no project it is refused on the field', async () => {
    const line = { description: 'Tile', hsnSac: '6907', quantityWhole: 1, quantityMillionths: 0, unitRate: '1000', gstRate: 1800 };
    const nowhere = await call(ONE, 'POST', '/purchase-orders', { vendorId: V, lines: [line] });
    expect(nowhere.status, nowhere.text).toBe(400);
    expect(nowhere.json['details']).toEqual([{ path: 'projectId', reason: 'Your role reaches only the projects you are on, so an order must be on one of them.' }]);
    notHere(await call(ONE, 'POST', '/purchase-orders', { vendorId: V, projectId: P2, lines: [line] }), 'an order on P2');
    expect((await call(ONE, 'POST', '/purchase-orders', { vendorId: V, projectId: P1, lines: [line] })).status).toBe(201);
    expect((await call(ALL, 'POST', '/purchase-orders', { vendorId: V, lines: [line] })).status).toBe(201);
  });

  it('a grant’s power is refused before the project, and the project before a power a handler guards', async () => {
    // LITTLE is on no team. The grant refuses first, whichever project is named
    const grant = await call(LITTLE, 'POST', `/purchase-orders/bills/${B2}/acknowledge`, { taxableAmount: '1000', gstAmount: '180', dueOn: '2030-01-01' });
    expect(grant.status, grant.text).toBe(403);
    // a guard's power comes after the scope, so the scope does not rest on the guard: off the project it is "Not here."
    notHere(await call(LITTLE, 'POST', `/money/bills/${B2}/pay`, { paidOn: '2030-01-01' }), 'a bill on a project it is not on');
    notHere(await call(LITTLE, 'GET', `/projects/${P2}/boq`), 'the BOQ of P2');
    // on the project, the guard answers in its own words
    await admin.query(`INSERT INTO projects.project_members (tenant_id, project_id, principal_id) VALUES ($1, $2, $3)`, [TENANT, P1, PRINCIPAL[LITTLE]]);
    const guard = await call(LITTLE, 'POST', `/money/bills/${B1}/pay`, { paidOn: '2030-01-01' });
    expect(guard.status, guard.text).toBe(403);
    expect(guard.json['code']).toBe('FORBIDDEN');
  });

  it('a task on a project goes to someone who reaches it, judged when the assignee is chosen', async () => {
    const task = (project: string, who: string): Json => ({ title: 'Check the tile lines', projectId: project, assignedTo: PRINCIPAL[who as typeof ALL] });
    const refused = await call(ALL, 'POST', '/workflow/tasks', task(P2, ONE));
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json['details']).toEqual([
      { path: 'assignedTo', reason: 'That person is not on this project’s team, so they could not open the task. Put them on the team first.' },
    ]);
    expect((await call(ALL, 'POST', '/workflow/tasks', task(P2, ALL))).status).toBe(201);
    const onP1 = await call(ALL, 'POST', '/workflow/tasks', task(P1, ONE));
    expect(onP1.status, onP1.text).toBe(201);

    const edit = (assignee: string, version: unknown): Json => ({
      title: 'Check the tile lines',
      assignedTo: PRINCIPAL[assignee as typeof ALL],
      priority: 'urgent',
      status: 'in_progress',
      expectedVersion: Number(version),
    });
    // reassigning to someone off the team is refused
    const moved = await call(ALL, 'PATCH', `/workflow/tasks/${String(onP1.json['id'])}`, edit(NONE, onP1.json['version']));
    expect(moved.status, moved.text).toBe(400);
    // an edit that leaves the assignee where they are is not: ONE is on no team of P2, and was assigned before this rule
    const [held] = (await admin.query(`SELECT id::text AS id, version FROM workflow.tasks WHERE tenant_id = $1 AND project_id = $2 AND assigned_to = $3 LIMIT 1`, [TENANT, P2, PRINCIPAL[ONE]])).rows as Array<{ id: string; version: number }>;
    const kept = await call(ALL, 'PATCH', `/workflow/tasks/${String(held?.id)}`, edit(ONE, held?.version));
    expect(kept.status, kept.text).toBe(200);
  });

  it('quick-create marks "Upload a document" as needing a project for a scoped login, and not for one who sees every project', async () => {
    const document = async (who: string): Promise<{ href: string; needsProject?: boolean } | undefined> => {
      const body = (await call(who, 'GET', '/shell/quick-create')).json as { groups: Array<{ items: Array<{ key: string; href: string; needsProject?: boolean }> }> };
      return body.groups.flatMap((g) => g.items).find((i) => i.key === 'document');
    };
    expect(await document(ONE)).toMatchObject({ href: '/projects/[projectId]/documents?new=1', needsProject: true });
    const firm = await document(ALL);
    expect(firm?.href).toBe('/documents?new=1');
    expect(firm?.needsProject).toBeUndefined();
  });

  it('a path segment that is not valid percent-encoding is refused, not a 500', async () => {
    expect((await call(ONE, 'GET', '/projects/%E0%A4%A/boq')).status).toBe(404);
    expect((await call(ONE, 'GET', '/records/%E0%A4%A/x/comments')).status).toBe(404);
  });

  it('who a client login may see is the power’s to decide, not the project scope’s', async () => {
    // ONE holds `manage_users` and is not on P2: no such client login, in the route's words, not "Not here."
    const nobody = randomUUID();
    expect((await call(ONE, 'POST', `/settings/client-accounts/${nobody}/projects`, { projectId: P2 })).json['message']).not.toBe('Not here.');
    expect((await call(ONE, 'DELETE', `/settings/client-accounts/${nobody}/projects/${P2}`)).json['message']).not.toBe('Not here.');
  });

  it('a scoped login that makes a project is put on its team, and one who sees every project is not', async () => {
    const onTeam = (project: string, who: string): Promise<unknown> =>
      value(`SELECT count(*)::int AS v FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, TENANT, project, who);

    const mine = await call(NONE, 'POST', '/projects', { code: 'SCOPE-NEW-1', name: 'Scope annexe', clientName: 'Scope client 3' });
    expect(mine.status, mine.text).toBe(201);
    const mineId = String(mine.json['id']);
    expect(await onTeam(mineId, PRINCIPAL[NONE])).toBe(1);
    expect((await call(NONE, 'GET', `/projects/${mineId}`)).status).toBe(200);
    notHere(await call(ONE, 'GET', `/projects/${mineId}`), 'another scoped login, on the project NONE made');

    const firms = await call(ALL, 'POST', '/projects', { code: 'SCOPE-NEW-2', name: 'Scope wing', clientName: 'Scope client 4' });
    expect(firms.status, firms.text).toBe(201);
    expect(await onTeam(String(firms.json['id']), PRINCIPAL[ALL])).toBe(0);

    // a lead's handover makes a new project too
    const lead = await call(NONE, 'POST', '/projects/leads', { clientName: 'Scope client 5', stage: 'negotiation', estimatedValue: '100000', probabilityPct: 60 });
    expect(lead.status, lead.text).toBe(201);
    const handed = await call(NONE, 'POST', `/projects/leads/${String(lead.json['id'])}/handover`, {
      code: 'SCOPE-NEW-3',
      name: 'Scope tower 5',
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: false,
      expectedVersion: Number(lead.json['version']),
    });
    expect(handed.status, handed.text).toBe(201);
    const handedId = String(handed.json['projectId']);
    expect(await onTeam(handedId, PRINCIPAL[NONE])).toBe(1);
    expect((await call(NONE, 'GET', `/projects/${handedId}`)).status).toBe(200);
  });
});

describe('a file’s project, as the record has it (O-08)', () => {
  const projectOfDocument = (id: string): Promise<unknown> =>
    value(`SELECT project_id::text AS v FROM workflow.documents WHERE tenant_id = $1 AND id = $2`, TENANT, id);
  /** A registration of a freshly staged upload; `staged` says whether its staged bytes are still kept after the answer. */
  const register = async (who: string, body: Json): Promise<{ status: number; json: Json; staged: boolean }> => {
    const objectKey = stored(String(body['entityType']));
    const res = await call(who, 'POST', '/workflow/documents', { objectKey, fileName: `${randomUUID()}.pdf`, ...body });
    return { status: res.status, json: res.json, staged: storage.objects.has(objectKey) };
  };

  it('lets a refused registration’s staged upload go, whichever check refuses it: another project’s record, or no kind of record (RPT-C-31)', async () => {
    for (const [what, body, status] of [
      // `authorize`: a record on a project this login is not on
      ['an order of another project', { entityType: 'purchase_order', entityId: O2 }, 404],
      // `authorize` again: a folder that is no kind of record, typed (a scoped login reaches no unlisted kind)
      ['a typed folder', { entityType: '=HYPERLINK("http://x.example","y")', entityId: P1 }, 404],
    ] as const) {
      const key = stored(what);
      const res = await call(ONE, 'POST', '/workflow/documents', { objectKey: key, fileName: `${randomUUID()}.pdf`, ...body });
      expect(res.status, `${what}: ${JSON.stringify(res.json)}`).toBe(status);
      expect(storage.objects.has(key), `${what}: the staged bytes are let go`).toBe(false);
    }
  });

  it('stamps each kind’s project, however its id is spelt, and none for a record on none or that is not there', async () => {
    const boqOnP1 = String(await value(`SELECT id::text AS v FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, TENANT, P1));
    const variationOnP2 = String(await value(`SELECT id::text AS v FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, TENANT, P2));
    const reportOnP2 = String(await value(`SELECT id::text AS v FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2`, TENANT, P2));
    for (const [what, body, project] of [
      ['an order', { entityType: 'purchase_order', entityId: O1 }, P1],
      ['an order, in capitals', { entityType: 'purchase_order', entityId: O2.toUpperCase() }, P2],
      ['a bill, by its order', { entityType: 'payment_request', entityId: B2 }, P2],
      ['a variation', { entityType: 'change_order', entityId: variationOnP2 }, P2],
      ['a BOQ line', { entityType: 'boq_item', entityId: boqOnP1 }, P1],
      ['a daily report', { entityType: 'site_report', entityId: reportOnP2 }, P2],
      ['a site report filed on the project', { entityType: 'site_report', entityId: P1 }, P1],
      ['a drawing, in braces', { entityType: 'drawing', entityId: `{${P1}}` }, P1],
      ['an agreement, without hyphens', { entityType: 'agreement', entityId: P2.replace(/-/g, '') }, P2],
      ['a selection', { entityType: 'selection', entityId: P1 }, P1],
      ['a BOQ schedule', { entityType: 'boq_schedule', entityId: P2 }, P2],
      ['the project, in braces', { entityType: 'project', entityId: `{${P1}}` }, P1],
      ['an order on no project', { entityType: 'purchase_order', entityId: ON }, null],
      ['a vendor', { entityType: 'vendor', entityId: V }, null],
    ] as const) {
      const res = await register(ALL, body);
      expect(res.status, `${what}: ${JSON.stringify(res.json)}`).toBe(201);
      expect(await projectOfDocument(String(res.json['id'])), what).toBe(project);
    }
    // refused since CF-MNY-09: a file is attached to a record there is
    const rowsBefore = await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT);
    for (const [what, body] of [
      ['an order that is not there', { entityType: 'purchase_order', entityId: randomUUID() }],
      ['a drawing by its number, which is not a record', { entityType: 'drawing', entityId: 'A-101' }],
      // a kind filed on the project itself, by an id no project has: on nothing, so not kept (its resolver says "no project")
      ['a BOQ schedule of a project that is not there', { entityType: 'boq_schedule', entityId: randomUUID() }],
      ['a drawing of a project that is not there', { entityType: 'drawing', entityId: randomUUID() }],
    ] as const) {
      const notThere = await register(ALL, body);
      expect(notThere.status, `${what}: ${JSON.stringify(notThere.json)}`).toBe(409);
      expect(notThere.json['message'], what).toBe('A file is attached to a record: choose what it is attached to, and which one, from the lists.');
      // refused by the vault: its staged bytes are let go (RPT-C-31)
      expect(notThere.staged, `${what}: the staged bytes are let go`).toBe(false);
    }
    expect(await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT)).toBe(rowsBefore);
  });

  it('refuses a file on the project itself by an id no project has, rather than filing it on nothing', async () => {
    const before = await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT);
    for (const [what, entityId] of [
      ['a project that is not there', randomUUID()],
      ['a project by its code, not its id', 'P-101'],
    ] as const) {
      const res = await register(ALL, { entityType: 'project', entityId });
      expect(res.status, `${what}: ${JSON.stringify(res.json)}`).toBe(400);
      expect(res.json['details'], what).toEqual([{ path: 'entityId', reason: 'There is no project with that id.' }]);
      // refused by the filed-project stamp: its staged bytes are let go (RPT-C-31)
      expect(res.staged, `${what}: the staged bytes are let go`).toBe(false);
    }
    expect(await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT)).toBe(before);
  });

  it('a scoped login files the vault’s own kinds on its own project, and the file is that project’s', async () => {
    for (const [entityType, entityId] of [
      ['drawing', P1],
      ['agreement', P1],
      ['selection', P1],
      ['boq_schedule', P1],
      ['site_report', P1],
      ['project', `{${P1.toUpperCase()}}`],
    ] as const) {
      const res = await register(ONE, { entityType, entityId });
      expect(res.status, `${entityType}: ${JSON.stringify(res.json)}`).toBe(201);
      expect(await projectOfDocument(String(res.json['id'])), entityType).toBe(P1);
    }
  });

  it('refuses a named project that is not the record’s, on the field, and stores nothing', async () => {
    const before = await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT);
    for (const body of [
      { projectId: P2, entityType: 'purchase_order', entityId: O1 },
      { projectId: P1, entityType: 'drawing', entityId: P2 },
      { projectId: P2.toUpperCase(), entityType: 'project', entityId: P1 },
    ]) {
      const res = await register(ALL, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json['details']).toEqual([{ path: 'projectId', reason: 'The record this file is on belongs to another project.' }]);
      // refused by the filed-project stamp: its staged bytes are let go (RPT-C-31)
      expect(res.staged, JSON.stringify(body)).toBe(false);
    }
    expect(await value(`SELECT count(*)::int AS v FROM workflow.documents WHERE tenant_id = $1`, TENANT)).toBe(before);
    // the same project, however spelt, is the record's: past the check
    expect((await register(ALL, { projectId: P1.toUpperCase(), entityType: 'purchase_order', entityId: O1 })).status).toBe(201);
  });
});

describe('the back-fill, under the policies the migrator meets (0139, 0140)', () => {
  it('0139 placed nothing as a role without BYPASSRLS; 0140, tenant by tenant, places every kind from its own tenant only', async () => {
    // a second firm, provisioned (it has its directory row), with a project of its own
    const OTHER = '55555555-5555-4555-8555-555555555555';
    const PO = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', OTHER]);
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, 'other', 'Other Private Limited', 'https://other.test')`, [OTHER]);
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'OTHER-1', 'Other', 'Other client')`, [OTHER, PO]);
    const OTHER_PERSON = randomUUID();
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', 'filer@other.test', 'filer@other.test', ARRAY['sees_all'])`,
      [OTHER, OTHER_PERSON],
    );
    const otherDoc = async (fileName: string, entityType: string, entityId: string): Promise<void> => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, 'application/pdf', 1, $6, $7, $8)`,
        [OTHER, id, entityType, entityId, fileName, 'a'.repeat(64), `tenants/${OTHER}/documents/${id}`, OTHER_PERSON],
      );
    };
    await otherDoc('other: its own gfc.pdf', 'drawing', PO);
    await otherDoc('other: names the first firm’s project.pdf', 'drawing', P1);
    await otherDoc('other: names the first firm’s order.pdf', 'purchase_order', O1);
    await admin.query('COMMIT');

    // the first firm's files of before the stamp: on no project, each on a record or a project
    const one = async (sql: string, project: string): Promise<string> => String(await value(sql, TENANT, project));
    const boqOnP2 = await one(`SELECT id::text AS v FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, P2);
    const reportOnP1 = await one(`SELECT id::text AS v FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2`, P1);
    const variationOnP1 = await one(`SELECT id::text AS v FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, P1);
    const imprest = randomUUID();
    const planted: Array<[string, string, string, string | null]> = [
      ['old order quote.pdf', 'purchase_order', O1, P1],
      ['old bill.pdf', 'payment_request', B2.toUpperCase(), P2],
      ['old variation.pdf', 'change_order', `{${variationOnP1}}`, P1],
      ['old boq line.pdf', 'boq_item', boqOnP2, P2],
      ['old imprest.pdf', 'site_imprest', imprest, P2],
      ['old report.pdf', 'site_report', reportOnP1, P1],
      ['old site report on the project.pdf', 'site_report', `{${P2}}`, P2],
      ['old brief.pdf', 'project', `{${P1.toUpperCase()}}`, P1],
      ['old gfc.pdf', 'drawing', P1, P1],
      ['old agreement.pdf', 'agreement', P2.replace(/-/g, ''), P2],
      ['old selection.pdf', 'selection', P1, P1],
      ['old schedule.pdf', 'boq_schedule', P1, P1],
      ['old vendor pan.pdf', 'vendor', V, null],
      ['old order on none.pdf', 'purchase_order', ON, null],
      ['old drawing naming the other firm’s project.pdf', 'drawing', PO, null],
    ];
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT]);
    await put('siteops.imprest_requests', { id: imprest, project_id: P2, purpose: 'site tiles', amount_requested: 100_000, requested_by: PRINCIPAL[ALL] });
    for (const [name, type, id] of planted) await putDocument(name, type, id, null);
    await admin.query('COMMIT');
    // both firms are provisioned: each has its directory row, which the fixture's straight inserts did not write
    for (const [id, slug, name] of [[TENANT, 'scope', 'Scope Private Limited'], [OTHER, 'other', 'Other Private Limited']] as const) {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [id, slug, name]);
    }

    const byName = (rows: Array<[string, string | null]>): Array<[string, string | null]> => [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const placed = async (tenant: string, names: readonly string[]): Promise<Array<[string, string | null]>> =>
      byName(
        (
          await admin.query<{ file_name: string; project_id: string | null }>(
            `SELECT file_name, project_id::text AS project_id FROM workflow.documents WHERE tenant_id = $1 AND file_name = ANY($2::text[])`,
            [tenant, names],
          )
        ).rows.map((r) => [r.file_name, r.project_id]),
      );
    const otherNames = ['other: its own gfc.pdf', 'other: names the first firm’s project.pdf', 'other: names the first firm’s order.pdf'];

    // The migrator's footing (scripts/migrator-bootstrap.mjs): a login that is no superuser and has no BYPASSRLS, granted
    // app_runtime. The real one owns the tables, which holds it to their policies only where they are FORCE'd; a grantee is
    // held either way. So that the probe stands for the owner, every table 0140 reads or writes is asserted FORCE'd first.
    const unforced = await admin.query<{ t: string }>(
      `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname, c.relname) IN (('workflow', 'documents'), ('procurement', 'purchase_orders'), ('procurement', 'vendor_bills'),
              ('projects', 'change_orders'), ('projects', 'boq_items'), ('projects', 'projects'), ('siteops', 'imprest_requests'), ('siteops', 'daily_reports'))
          AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
    );
    expect(unforced.rows.map((r) => r.t), 'every table 0140 reaches holds its owner to the policies').toEqual([]);
    expect(
      Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname, c.relname) IN (('workflow', 'documents'), ('procurement', 'purchase_orders'), ('procurement', 'vendor_bills'),
              ('projects', 'change_orders'), ('projects', 'boq_items'), ('projects', 'projects'), ('siteops', 'imprest_requests'), ('siteops', 'daily_reports'))`)).rows[0]?.n),
      'the eight tables are there to be asked',
    ).toBe(8);
    await admin.query(`CREATE ROLE migrator_probe LOGIN PASSWORD 'probe_pw' NOSUPERUSER NOBYPASSRLS`);
    await admin.query('GRANT app_runtime TO migrator_probe');
    await admin.query('GRANT UPDATE ON workflow.documents TO migrator_probe');
    const migrator = new pg.Client({ host: 'localhost', port, user: 'migrator_probe', password: 'probe_pw', database: 'cog' });
    await migrator.connect();
    try {
      const sql = (file: string): string => readFileSync(join(REPO, 'services/workflow/src/infrastructure/migrations', file), 'utf8');
      await migrator.query(sql('0139_documents_project_backfill.sql'));
      expect(await placed(TENANT, planted.map(([n]) => n)), '0139 changed no row').toEqual(byName(planted.map(([n]) => [n, null])));
      // as the migrator runs it: one transaction per file
      await migrator.query('BEGIN');
      await migrator.query(sql('0140_documents_project_backfill_per_tenant.sql'));
      const left = (await migrator.query<{ t: string | null }>(`SELECT current_setting('app.tenant_id', true) AS t`)).rows[0]?.t ?? null;
      await migrator.query('COMMIT');
      // it leaves the transaction with no tenant set, for whatever the runner does next in it
      expect(left).toBe('');
      expect(await placed(TENANT, planted.map(([n]) => n))).toEqual(byName(planted.map(([n, , , project]) => [n, project])));
      // the other firm's files are placed from its own records only: one naming the first firm's project or order stays NULL
      expect(await placed(OTHER, otherNames)).toEqual(
        byName([
          ['other: its own gfc.pdf', PO],
          ['other: names the first firm’s project.pdf', null],
          ['other: names the first firm’s order.pdf', null],
        ]),
      );
    } finally {
      await migrator.end();
      await admin.query('DROP OWNED BY migrator_probe');
      await admin.query('DROP ROLE migrator_probe');
    }
  });
});
