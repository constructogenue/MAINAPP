import { randomUUID } from 'node:crypto';
import { type ApiResponse } from '../support/api';
import { db, orderVersion, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { bug } from '../support/known-bugs';
import { API, ORIGIN, type AppName } from '../support/env';
import { auditRows } from './_helpers-d-audit';
import { gstin, pan } from '../support/ids';
import { approvedLine, countWhere, expect, makePo, makeProject, makeStockItem, makeVendor, markerCount, test, type Dsec, type Obj } from './_helpers-d';
import { RS } from './_helpers-d';

/**
 * T-SEC-332 … 351: response headers, error mapping, request ids, readiness, the published API specification and
 * the browser security headers of the four apps. Every call carries this test's own address (`d.call`), and none
 * sends an unknown bearer, so nothing here spends a sign-in bucket.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL = { code: 'INTERNAL', message: 'Something went wrong on our side.' };
const INVALID = { code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' };

function expectEveryAnswerHeaders(res: ApiResponse, label: string): void {
  expect(res.headers.get('cache-control'), `${label}: Cache-Control`).toBe('no-store');
  expect(res.headers.get('vary'), `${label}: Vary`).toBe('Authorization');
  expect(res.headers.get('x-content-type-options'), `${label}: X-Content-Type-Options`).toBe('nosniff');
}

test('T-SEC-332 · API headers on every answer: no-store, Vary Authorization, nosniff', async ({ d }) => {
  const vendor = await makeVendor(d);
  // one seed for both, so the GSTIN carries the PAN beside it (D-05)
  const seed = d.name('g');
  const answers: Array<[string, ApiResponse, number]> = [
    ['GET /healthz', await d.call(null, 'GET', '/healthz'), 200],
    ['a 200 list', await d.call(d.cred('admin'), 'GET', '/api/v1/projects'), 200],
    // finance does not hold manage_settings
    ['a 403', await d.call(d.cred('finance'), 'PUT', '/api/v1/settings/company', { expectedVersion: await companyVersion(d.tenant.id), address: d.name('4th Floor, Koramangala Industrial Layout') }), 403],
    ['a 404 for an unknown path', await d.call(d.cred('admin'), 'GET', '/api/v1/no-such-route'), 404],
    ['a 409 for a duplicate code', await d.call(d.cred('proc'), 'POST', '/api/v1/purchase-orders/vendors', { name: d.name('Second vendor'), code: vendor.code, gstin: gstin(seed, '29', 'F'), pan: pan(seed, 'F') }), 409],
  ];
  for (const [label, res, status] of answers) {
    expect(res.status, `${label}: ${res.text.slice(0, 200)}`).toBe(status);
    expectEveryAnswerHeaders(res, label);
  }
});

test('T-SEC-333 · HSTS only over https', async ({ d }) => {
  const plain = await d.call(null, 'GET', '/healthz');
  const https = await d.call(null, 'GET', '/healthz', undefined, { headers: { 'x-forwarded-proto': 'https' } });
  const forwardedHttp = await d.call(null, 'GET', '/healthz', undefined, { headers: { 'x-forwarded-proto': 'http' } });
  expect(plain.status).toBe(200);
  expect(plain.headers.get('strict-transport-security'), 'plain http: no HSTS').toBeNull();
  expect(forwardedHttp.headers.get('strict-transport-security'), 'forwarded as http: no HSTS').toBeNull();
  expect(https.status).toBe(200);
  expect(https.headers.get('strict-transport-security'), 'forwarded as https').toBe('max-age=63072000; includeSubDomains');
});

test('T-SEC-334 · No CORS: no browser origin may read the API', async ({ d }) => {
  const origin = { origin: 'https://evil.example' };
  const answers: Array<[string, ApiResponse]> = [
    ['OPTIONS, signed in', await d.call(d.cred('admin'), 'OPTIONS' as 'GET', '/api/v1/shell/counts', undefined, { headers: { ...origin, 'access-control-request-method': 'GET' } })],
    ['OPTIONS, no credential', await d.call(null, 'OPTIONS' as 'GET', '/api/v1/shell/counts', undefined, { headers: { ...origin, 'access-control-request-method': 'GET' } })],
    ['GET, signed in', await d.call(d.cred('admin'), 'GET', '/api/v1/shell/counts', undefined, { headers: origin })],
  ];
  expect(answers[2]?.[1].status, 'the counts answer a signed-in caller').toBe(200);
  for (const [label, res] of answers) {
    const names = [...res.headers.keys()].filter((k) => k.toLowerCase().startsWith('access-control-'));
    expect(names, `${label}: no Access-Control-* header (status ${String(res.status)})`).toEqual([]);
  }
  // a preflight is not answered as one: no 2xx with an allow-list
  expect(answers[0]?.[1].status, 'the preflight is not accepted').not.toBe(204);
});

test('T-SEC-335 · Error bodies are safe: code, message, requestId; no SQL, stack or detail', async ({ d }) => {
  const vendor = await makeVendor(d);
  // one seed for both, so the GSTIN carries the PAN beside it (D-05)
  const seed = d.name('g');
  const provoked: Array<[string, ApiResponse, number, string, string]> = [
    ['400, a body the contract refuses', await d.call(d.cred('admin'), 'POST', '/api/v1/projects', { code: '', name: 42 }), 400, 'VALIDATION_FAILED', 'Some of the submitted values are not valid.'],
    [
      '409, a duplicate code',
      await d.call(d.cred('proc'), 'POST', '/api/v1/purchase-orders/vendors', { name: d.name('Second vendor'), code: vendor.code, gstin: gstin(seed, '29', 'F'), pan: pan(seed, 'F') }),
      409,
      'CONFLICT',
      `a vendor with code ${vendor.code} already exists`,
    ],
    ['404, a record that is not there', await d.call(d.cred('admin'), 'GET', `/api/v1/purchase-orders/${randomUUID()}`), 404, 'NOT_FOUND', 'No such purchase order.'],
  ];
  for (const [label, res, status, errorCode, message] of provoked) {
    const body = res.body as Obj;
    expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBe(status);
    expect(body['code'], label).toBe(errorCode);
    expect(body['message'], label).toBe(message);
    // Plan deviation: the plan says the keys are exactly {code, message, requestId}. The contract's error envelope
    // (`ApiError`, packages/contracts/src/errors.ts) also carries `details` on a refused body: a path and a reason
    // per field, nothing from the database. (The plan disagrees with the contract here; the contract is asserted.)
    const allowed = status === 400 ? ['code', 'message', 'requestId', 'details'] : ['code', 'message', 'requestId'];
    expect(Object.keys(body).filter((k) => !allowed.includes(k)), `${label}: keys beyond the error envelope`).toEqual([]);
    expect(typeof body['requestId'], `${label}: requestId is present`).toBe('string');
    for (const detail of (body['details'] as Obj[] | undefined) ?? []) expect(Object.keys(detail).sort(), `${label}: a detail is a path and a reason`).toEqual(['path', 'reason']);
    expect(res.text, `${label}: no SQL`).not.toMatch(/\bSELECT\b|\bINSERT\b|\bUPDATE\b|duplicate key|violates|constraint|_pkey|_key\b/i);
    expect(res.text, `${label}: no stack frame`).not.toMatch(/\n\s+at |\bat [\w.<>]+ \(/);
    expect(res.text, `${label}: no schema or table name`).not.toMatch(/\b(procurement|projects|workflow|tenancy|identity|finance)\.[a-z_]+\b/);
  }
});

/** The two answers a client-caused fault gets: a 500 while RPT-C-21 was open, a 400 since. */
async function clientFault(res: ApiResponse, ids: string | readonly string[], nothingWritten: () => Promise<void>): Promise<void> {
  await bug(ids, {
    symptom: async () => {
      expect(res.status, res.text.slice(0, 300)).toBe(500);
      expect(res.body).toMatchObject(INTERNAL);
      await nothingWritten();
    },
    fixed: async () => {
      expect(res.status, res.text.slice(0, 300)).toBe(400);
      expect(res.body).toMatchObject(INVALID);
      await nothingWritten();
    },
  });
}

test('T-SEC-336 · Client-caused SQLSTATE 22P02 (non-uuid id) maps to 400', { tag: ['@bug'] }, async ({ d }) => {
  const res = await d.call(d.cred('admin'), 'DELETE', '/api/v1/shell/views/not-a-uuid');
  await clientFault(res, 'RPT-C-21', async () => {});
});

test('T-SEC-337 · NUL byte in a text field maps to 400', { tag: ['@bug'] }, async ({ d }) => {
  const marker = `a\u0000b-${RUN}`;
  const res = await d.call(d.cred('admin'), 'POST', '/api/v1/projects/leads', { clientName: marker, stage: 'lead', estimatedValue: RS(100_000), probabilityPct: 10 });
  await clientFault(res, 'RPT-C-21', async () => {
    expect(await markerCount('projects.leads', d.tenant.id, `-${RUN}`), 'no lead was written').toBe('0');
  });
});

test('T-SEC-338 · Year 0000 date maps to 400', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  const res = await d.call(d.cred('admin'), 'POST', '/api/v1/siteops/daily-reports', { projectId: project.id, reportDate: '0000-01-01', notes: d.name('Ceiling grid complete'), manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 12 }] });
  await clientFault(res, 'RPT-C-21', async () => {
    expect(await countWhere('siteops.daily_reports', 'project_id', project.id), 'no daily report was written').toBe('0');
  });
});

test('T-SEC-339 · Forged list cursor maps to 400', { tag: ['@bug'] }, async ({ d }) => {
  const cursor = Buffer.from(JSON.stringify(['garbage', randomUUID()])).toString('base64url');
  const res = await d.call(d.cred('admin'), 'GET', `/api/v1/purchase-orders?cursor=${cursor}`);
  await clientFault(res, 'RPT-C-21', async () => {});
});

test('T-SEC-340 · Oversized whole quantity maps to 400', { tag: ['@bug'] }, async ({ d }) => {
  const item = await makeStockItem(d);
  // stock lands only in a store somebody registered (CF-PO-16)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Central store' }, [201, 409], 'register the store');
  const reference = d.code('GRN', 30);
  const res = await d.call(d.cred('proc'), 'POST', '/api/v1/purchase-orders/stock/receipts', { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 9007199254740991, quantityMillionths: 0, reference, purchaseOrderLineId: await approvedLine(d, 40, RS(450)) });
  await clientFault(res, 'RPT-C-21', async () => {
    expect(await markerCount('procurement.stock_movements', d.tenant.id, reference), 'no movement was written').toBe('0');
  });
});

test('T-SEC-341 · 20-digit and "-0" paise wire strings map to 400', { tag: ['@bug'] }, async ({ d }) => {
  const lead = (estimatedValue: string, label: string): Promise<ApiResponse> =>
    d.call(d.cred('admin'), 'POST', '/api/v1/projects/leads', { clientName: `${label} ${RUN}`, stage: 'lead', estimatedValue, probabilityPct: 10 });
  const twenty = await lead('99999999999999999999', 'twenty-digits');
  const negativeZero = await lead('-0', 'negative-zero');
  // RPT-C-21's alone: twenty digits sits at the cap RPT-C-20's fix set (`paiseWire`), so that cap does not refuse it; the map does (22003)
  await clientFault(twenty, 'RPT-C-21', async () => {
    expect(await markerCount('projects.leads', d.tenant.id, `twenty-digits ${RUN}`), 'no lead was written').toBe('0');
  });
  await clientFault(negativeZero, 'RPT-C-21', async () => {
    expect(await markerCount('projects.leads', d.tenant.id, `negative-zero ${RUN}`), 'no lead was written').toBe('0');
  });
});

/** The audit row an approval wrote for the order, the one writer of the trail today. */
async function approvalRow(d: Dsec, poId: string) {
  const rows = (await auditRows(d.tenant.id)).filter((r) => r.entity_id === poId && r.action === 'purchase_order.approved');
  expect(rows.length, 'one approval row for the order').toBe(1);
  return rows[0] as NonNullable<(typeof rows)[number]>;
}

test('T-SEC-342 · Client x-request-id is trusted and written into the audit trail', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  const forged = `forged-${RUN}`;
  const res = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) }, { headers: { 'x-request-id': forged } });
  expect(res.status, res.text).toBe(200);
  const row = await approvalRow(d, po.id);
  await bug('RPT-C-22', {
    symptom: async () => {
      expect(row.request_id, 'the audit row carries the id the client chose').toBe(forged);
      expect(res.headers.get('x-request-id'), 'and the answer echoes it').toBe(forged);
    },
    fixed: async () => {
      expect(row.request_id, 'the audit row carries a server-made id').toMatch(UUID);
      expect(row.request_id).not.toBe(forged);
      expect(res.headers.get('x-request-id')).toBe(row.request_id);
    },
  });
});

test('T-SEC-343 · A 50 KB x-request-id is stored and echoed whole', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: the plan sends 50 KB. Node's HTTP server answers a header block over 16 KB with 431 before the
  // handler runs, so a 50 KB id is never stored or echoed (asserted below, open or fixed). What the plan is after
  // is the largest id the server does let through, so the symptom is asserted with one of 12 KB.
  const refusedOutright = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${(await makePo(d, { state: 'pending' })).id}/decline`, { remarks: 'Rate above the contract' }, { headers: { 'x-request-id': 'x'.repeat(50 * 1024) } });
  expect(refusedOutright.status, 'a 50 KB header is refused by the server before any handler').toBe(431);
  const po = await makePo(d, { state: 'pending' });
  const big = 'x'.repeat(12 * 1024);
  const declined = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${po.id}/decline`, { remarks: 'Rate above the contract', expectedVersion: await orderVersion(po.id) }, { headers: { 'x-request-id': big } });
  const refused = await d.call<Obj>(d.cred('admin'), 'POST', '/api/v1/projects', { code: '', name: 42 }, { headers: { 'x-request-id': big } });
  expect(declined.status, declined.text.slice(0, 200)).toBe(200);
  expect(refused.status, refused.text.slice(0, 200)).toBe(400);
  const rows = (await auditRows(d.tenant.id)).filter((r) => r.entity_id === po.id && r.action === 'purchase_order.declined');
  expect(rows.length, 'one decline row for the order').toBe(1);
  await bug('RPT-C-22', {
    symptom: async () => {
      expect(rows[0]?.request_id, 'stored whole in the audit row').toBe(big);
      expect((refused.body as Obj)['requestId'], 'echoed whole in the error body').toBe(big);
    },
    fixed: async () => {
      expect(String(rows[0]?.request_id ?? '').length, 'the stored id is capped').toBeLessThanOrEqual(128);
      expect(String((refused.body as Obj)['requestId']).length, 'the echoed id is capped').toBeLessThanOrEqual(128);
    },
  });
});

test('T-SEC-344 · Without x-request-id the server makes one and returns it', { tag: ['@bug'] }, async ({ d }) => {
  const res = await d.call<Obj>(d.cred('admin'), 'POST', '/api/v1/projects', { code: '', name: 42 });
  expect(res.status, res.text).toBe(400);
  const headerId = res.headers.get('x-request-id');
  expect(headerId, 'the server makes an id and returns it in the x-request-id header').toMatch(UUID);
  // CF-RG-48: the error body's requestId is read from the REQUEST header, so with no client id it says "unknown"
  await bug('CF-RG-48', {
    symptom: async () => {
      expect(res.body['requestId']).toBe('unknown');
    },
    fixed: async () => {
      expect(res.body['requestId'], "the body names the id the header carries").toBe(headerId);
    },
  });
  // a second call makes a different one
  const again = await d.call<Obj>(d.cred('admin'), 'POST', '/api/v1/projects', { code: '', name: 42 });
  expect(again.headers.get('x-request-id')).toMatch(UUID);
  expect(again.headers.get('x-request-id')).not.toBe(headerId);
  // Plan deviation: the plan also wants "the same id appears in the api log line". The api project's tests do not touch
  // docker, and the log is a container's stdout, so it is not read here; the id on the answer is the key the log line is
  // written under (`toErrorResponse`, packages/service-kit/src/http-errors.ts:96-107).
});

test('T-SEC-345 · Audit rows carry no source address', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  const res = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(res.status, res.text).toBe(200);
  const row = await approvalRow(d, po.id);
  await bug('RPT-E-3', {
    symptom: async () => {
      expect(row.source_ip, 'the audit row has no source address').toBeNull();
    },
    fixed: async () => {
      // the browser's address, as the web app's server passes it on with the server key
      expect(row.source_ip, "the audit row names the browser's address").toBe(d.address);
    },
  });
});

test('T-SEC-346 · /readyz on the healthy stack is 200 and checks the runtime role', async ({ d }) => {
  const res = await d.call<Obj>(null, 'GET', '/readyz');
  expect(res.status, res.text).toBe(200);
  const body = res.body as { status: string; checks: Array<Obj> };
  expect(body.status).toBe('ok');
  // the one check is `databaseCheck`: it fails unless the pool's role is app_runtime, neither a superuser nor BYPASSRLS
  expect(body.checks.map((c) => [c['name'], c['ok']])).toEqual([['postgres', true]]);
  expect(typeof body.checks[0]?.['durationMs']).toBe('number');
  expect(Object.keys(body.checks[0] ?? {}).sort(), 'a passing check carries no error text').toEqual(['durationMs', 'name', 'ok']);
  // the role the API runs as, read from the server: the check is true because of this
  const role = await db.one(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime'`);
  expect([role['rolsuper'], role['rolbypassrls']]).toEqual([false, false]);
});

test('T-SEC-347 · No published API specification', { tag: ['@bug'] }, async ({ d }) => {
  const answers = [await d.call<Obj>(d.cred('admin'), 'GET', '/openapi.json'), await d.call<Obj>(d.cred('admin'), 'GET', '/api/v1/openapi.json')];
  await bug('RPT-E-7', {
    symptom: async () => {
      expect(answers.map((r) => r.status), 'neither path publishes a document').toEqual([404, 404]);
    },
    fixed: async () => {
      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      for (const r of answers) expect(String((r.body as Obj)['openapi']), 'an OpenAPI 3 document').toMatch(/^3\./);
    },
  });
});

/** Directive name → its values, from a Content-Security-Policy header. */
function directives(policy: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name !== undefined && name !== '') out.set(name, values);
  }
  return out;
}

// Plan deviation (348-351): the plan loads `/` as a login of the app. Each app's proxy sets these headers on every answer
// (`secured()`, packages/design-system/src/security-headers.ts), signed out included, so the row fetches `/` with no
// session (the app answers a redirect to its sign-in page) and reads the headers on that answer and on the sign-in page
// it leads to; no sign-in is spent.
async function expectBrowserHeaders(app: AppName): Promise<void> {
  // `/` of an app answers a signed-out caller with a redirect to its sign-in page: the headers are on that answer, and on the page it leads to
  const root = await fetch(`${ORIGIN[app]}/`, { redirect: 'manual' });
  const location = root.headers.get('location');
  const pages = [root, ...(location === null ? [] : [await fetch(new URL(location, ORIGIN[app]), { redirect: 'manual' })])];
  for (const res of pages) {
    const policy = res.headers.get('content-security-policy');
    expect(policy, `${app}: Content-Security-Policy on ${res.url} (${String(res.status)})`).not.toBeNull();
    const dir = directives(policy ?? '');
    expect(dir.get('default-src'), `${app}: default-src`).toEqual(["'self'"]);
    expect(dir.get('frame-ancestors'), `${app}: frame-ancestors`).toEqual(["'none'"]);
    const connect = dir.get('connect-src') ?? [];
    expect(connect[0], `${app}: connect-src starts with 'self'`).toBe("'self'");
    // storage only: at most the object store's own origin, never a wildcard or a bare scheme
    expect(connect.slice(1).filter((v) => !/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(v)), `${app}: connect-src beyond 'self' is the storage origin`).toEqual([]);
    expect(connect.length, `${app}: connect-src names at most one origin besides 'self'`).toBeLessThanOrEqual(2);
    expect(res.headers.get('referrer-policy'), `${app}: Referrer-Policy`).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('permissions-policy'), `${app}: Permissions-Policy`).toBe('camera=(), microphone=(), geolocation=(), payment=()');
    expect(res.headers.get('x-content-type-options'), `${app}: X-Content-Type-Options`).toBe('nosniff');
  }
}

test('T-SEC-348 · web: browser security headers', async () => {
  await expectBrowserHeaders('web');
});

test('T-SEC-349 · admin: browser security headers', async () => {
  await expectBrowserHeaders('admin');
});

test('T-SEC-350 · vendor portal: browser security headers', async () => {
  await expectBrowserHeaders('vendor-portal');
});

test('T-SEC-351 · client portal: browser security headers', async () => {
  await expectBrowserHeaders('client-portal');
});
