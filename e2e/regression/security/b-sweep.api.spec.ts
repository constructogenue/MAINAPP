import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { csvRecords } from '../support/files';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { todayIST } from '../support/ids';
import { COOKIE, ORIGIN, sessionFor } from '../support/env';
import { WORLD_MS, getWorld, idOf, noA, readZip, testCtx, victimIds, type Actor, type World, holdWorld, releaseWorld } from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/** The ids of A's records the sweeps look for: the tenant id and the 57 records `buildVictim` makes (the world version is in _helpers-b.ts). */
const VICTIM_ID_COUNT = 58;

/**
 * T-SEC-234 … 237: B sweeps every list, search and export, and the operator's
 * export of A. Every sweep is also run as A, so that "no marker" means
 * "absent", not "the sweep cannot see markers".
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** Every GET route of the contract (`packages/contracts/src/api/routes.ts`) that the staff API serves. */
function getRoutes(): string[] {
  const src = read('packages/contracts/src/api/routes.ts');
  const out: string[] = [];
  for (const m of src.matchAll(/method: 'GET',\s*path: '([^']+)'/g)) {
    const path = m[1] ?? '';
    if (path.startsWith('/api/v1/') && !path.includes('/portal/')) out.push(path);
  }
  return [...new Set(out)];
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

/**
 * Every route is asked for the largest page the service kit allows (`limit=200`, packages/service-kit/src/paging.ts
 * MAX_LIMIT); a route that caps lower, or takes no paging parameter, refuses that with 400 and is asked plainly.
 *
 * Plan deviation: "the widest filters" are not sent. The contract does not say which of the routes narrow by default
 * (a status, a date range), and guessing a filter name per route would send 400s the sweep then has to explain. What
 * stands in for it: each world holds a handful of rows per list, far under the default page of 50, and the detector
 * below shows A's own login finds A's marker in the 12 lists that hold it, so a default filter that hid A's rows from
 * A would fail there.
 */
async function sweep(actor: Actor, paths: readonly string[]): Promise<Record<string, Answer>> {
  const out: Record<string, Answer> = {};
  for (const p of paths) {
    const sep = p.includes('?') ? '&' : '?';
    let res = await actor.get(`${p}${sep}limit=200`);
    if (res.status === 400) res = await actor.get(p);
    out[p] = { status: res.status, text: res.text };
  }
  return out;
}

test('T-SEC-234 · Tenant isolation, lists: no GET list in the router returns A\'s rows to B', async () => {
  test.setTimeout(test.info().timeout + 240_000);
  const ctx = testCtx();
  const routes = getRoutes();
  const plain = routes.filter((r) => !r.includes(':'));
  const byParent = routes.filter((r) => /^[^:]*:projectId[^:]*$/.test(r));
  // counted from the contract on 2026-10-21; a new GET route changes these and wants a look at whether it is a list.
  // 2026-11-04 (RPT-C-12): +3 plain (`me`, the caller's own row; `colleagues`, a list; `names`, a lookup by ids,
  // asked for none here) and +1 under a project (`signatories`, a list): each is swept below like the rest
  // 2026-11-07 (J-12): +1 plain, `waitingDecisions`, the approvals queue: a list, swept below like the rest
  // 2026-11-08 (CF-TST-03): +1 plain, `gstEstimate`, finance's GST on a taxable value: no one's rows, asked for one value
  // below and swept like the rest
  // 2026-11-24: +2 plain, `listConnectorKeys` (RPT-A-3: the organisation's keys, no secret) and `listReceivableLines` (J-05: the approved order
  // lines a receipt can name), both lists, swept below like the rest; +1 under a project, `lead-handover` (J-02: what sales recorded, or null
  // for a project with no lead behind it). `clientPortalDesign` is a portal route and is not a staff GET.
  // 2026-11-25: +1 under a project, `clientInvoiceBillables` (J-15-INV: a project's milestones and signed variations an invoice
  // may bill, under Money): swept below like the rest
  expect(plain.length, 'plain GET routes of the contract').toBe(76);
  expect(byParent.length, 'GET routes under a project of the contract').toBe(24);

  // the saved-views list is asked for one list at a time ("Which list?" otherwise; the query is `list`)
  // and the GST estimate for one taxable value (₹1,000.00): "taxable" is required
  const withQuery = (r: string): string => (r === '/api/v1/shell/views' ? `${r}?list=projects` : r === '/api/v1/money/gst/estimate' ? `${r}?taxable=100000` : r);
  // the weekly aggregate is asked for one week at a time
  const withWeek = (r: string): string => (r.startsWith('/api/v1/siteops/weekly/') ? `${r}?weekStart=${todayIST()}` : r);
  const toBProject = (r: string): string => withWeek(r.replace(':projectId', idOf(w.b, 'project')));
  const toAProject = (r: string): string => withWeek(r.replace(':projectId', idOf(w.a, 'project')));
  // each side asks its own routes: the plain lists, and the by-parent lists under its own project
  const bRoutes = [...plain.map(withQuery), ...byParent.map(toBProject)];
  const aRoutes = [...plain.map(withQuery), ...byParent.map(toAProject)];

  const asB = await sweep(ctx.as(w.b.strong), bRoutes);
  const asA = await sweep(ctx.as(w.a.strong), aRoutes);

  // every route answered A's own login with a list (a 4xx would make "no marker" mean nothing)
  const notServed = Object.entries(asA).filter(([, a]) => a.status !== 200).map(([p, a]) => `${p} ${String(a.status)}`);
  expect(notServed, "routes that did not answer A's own login with 200").toEqual([]);

  // the detector works: A's own login finds its marker in the lists that hold its records
  const found = Object.entries(asA).filter(([, a]) => a.text.includes(w.markerA)).map(([p]) => p);
  for (const p of [
    '/api/v1/projects',
    '/api/v1/projects/leads',
    '/api/v1/purchase-orders',
    '/api/v1/purchase-orders/vendors',
    '/api/v1/purchase-orders/rate-contracts',
    '/api/v1/purchase-orders/stock/items',
    '/api/v1/workflow/tasks',
    '/api/v1/workflow/documents',
    '/api/v1/money/client-invoices',
    '/api/v1/siteops/issues',
    '/api/v1/shell/views?list=projects',
    '/api/v1/settings/trade-packages',
    // A's imprest request waits for its chain: the queue lists it to A, and so the sweep of it to B means something
    '/api/v1/approvals/waiting',
  ]) {
    expect(found, `A's marker in A's own ${p}`).toContain(p);
  }

  // B: the same routes answer the same way, and say nothing of A
  const leaks = Object.entries(asB)
    .map(([p, a]) => ({ p, ...noA(w, a.text) }))
    .filter((x) => x.marker || x.ids.length > 0);
  expect(leaks, 'routes whose answer to B names A').toEqual([]);
  const refused = bRoutes
    .map((p, i) => ({ p, b: asB[p]?.status, a: asA[aRoutes[i] ?? '']?.status }))
    .filter((x) => x.b !== x.a)
    .map((x) => `${x.p} ${String(x.b)} vs A ${String(x.a)}`);
  expect(refused, "routes that answer B differently from A's own login (a wall of 403s would hide a leak)").toEqual([]);

  // list-by-parent with A's project: 404, or 200 naming nothing of A's. The project id the caller supplied may be echoed
  // back (a weekly aggregate names its project), so that one id is taken out before looking.
  // A 200 must also be the body a project that exists nowhere gets (ids blanked), which catches a count, a total or a
  // state that is A's without naming it.
  const nowhere = '00000000-0000-4000-8000-0000000000bb';
  const viaA = await sweep(ctx.as(w.b.strong), byParent.map(toAProject));
  const viaNowhere = await sweep(ctx.as(w.b.strong), byParent.map((r) => withWeek(r.replace(':projectId', nowhere))));
  const aProject = idOf(w.a, 'project');
  const blank = (t: string): string => t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>');
  const bad = byParent.flatMap((route) => {
    const a = viaA[toAProject(route)];
    const none = viaNowhere[withWeek(route.replace(':projectId', nowhere))];
    if (a === undefined || none === undefined) return [`${route}: not asked`];
    const seen = noA(w, a.text.split(aProject).join(''));
    if (seen.marker || seen.ids.length > 0) return [`${route}: names A`];
    if (a.status !== none.status) return [`${route}: ${String(a.status)} where a project that exists nowhere gets ${String(none.status)}`];
    if (a.status === 200 && blank(a.text) !== blank(none.text)) return [`${route}: a 200 that differs from the body of a project that exists nowhere`];
    if (a.status !== 200 && a.status !== 404) return [`${route}: ${String(a.status)}`];
    return [];
  });
  expect(bad, "list-by-parent reads given A's projectId").toEqual([]);
  // every id of A's the sweeps look for: the tenant and the records the world holds (see _helpers-b buildVictim)
  expect(victimIds(w).length, "the ids of A's records the sweeps look for").toBe(VICTIM_ID_COUNT);
});

test('T-SEC-235 · Tenant isolation, search: shell search and the web /api/search never surface A', async () => {
  const ctx = testCtx();
  const q = encodeURIComponent(w.markerA);
  const asA = expectStatus(await ctx.as(w.a.strong).get<{ items: unknown[] }>(`/api/v1/shell/search?q=${q}`), 200, "A's search");
  expect(asA.items.length, "A's own search finds A's records").toBeGreaterThan(0);
  const asB = await ctx.as(w.b.strong).get<{ items: unknown[] }>(`/api/v1/shell/search?q=${q}`);
  expect(asB.status).toBe(200);
  expect(asB.body.items, 'the API returns no item to B').toEqual([]);

  // what the palette calls in the browser: the web app's own route, with B's cookie
  const viaWeb = async (cred: string): Promise<{ status: number; items: unknown[]; text: string }> => {
    const res = await fetch(`${ORIGIN.web}/api/search?q=${q}`, { headers: { cookie: `${COOKIE.web}=${await sessionFor(cred)}` } });
    const text = await res.text();
    const items = (JSON.parse(text) as { items: unknown[] }).items;
    return { status: res.status, items, text };
  };
  const webA = await viaWeb(w.a.strong);
  expect(webA.status).toBe(200);
  expect(webA.items.length, "the web route finds A's records for A").toBeGreaterThan(0);
  const webB = await viaWeb(w.b.strong);
  expect(webB.status).toBe(200);
  expect(webB.items, 'the palette shows B no result').toEqual([]);
  // Plan deviation: the palette is not typed into. This file runs in the `api` project, which has no browser
  // (playwright.regression.config.ts: `ui` matches the non-.api specs), and the plan's "palette shows no result" is a
  // UI assert. What the palette does on typing is one request, the web app's `/api/search?q=`
  // (apps/web/app/api/search/route.ts), which reads only the cookie and q, so it is made here with B's cookie. The route
  // answers `{ items: [] }` when its read FAILS, too, so an empty answer proves nothing alone; webA above (the same
  // route, A's cookie, finding A's records) is what shows the read works. How the palette renders an empty answer is
  // not an isolation property; T-NFR-079 covers the failing read.
});

// bills, client invoices, documents and daily reports are narrowed by a project since CF-MNY-05 and RPT-F-11 (`projectOf`)
const EXPORT_PROJECT_SCOPED_LISTS = ['orders', 'site-reports', 'imprest', 'measurements', 'recces', 'boq', 'variations', 'bills', 'client-invoices', 'documents'];
/** The query parameter that carries the project, where it is not `projectId`: the screens' own name (apps/web/app/(shell)/export/lists.ts). */
const EXPORT_PROJECT_PARAM: Readonly<Record<string, string>> = { orders: 'project', 'site-reports': 'project', bills: 'project', 'client-invoices': 'project', documents: 'project' };
const EXPORT_NEEDS_PROJECT = ['imprest', 'measurements', 'recces', 'boq', 'variations'];

function exportKeys(): { lists: string[]; reports: string[]; narrowing: string[] } {
  const lists = [...read('apps/web/app/(shell)/export/lists.ts').matchAll(/^ {2}'?([a-z0-9-]+)'?: \{$/gm)].map((m) => m[1] ?? '');
  const catalogue = read('apps/web/app/(shell)/reports/catalogue.ts');
  const reports: string[] = [];
  const narrowing: string[] = [];
  for (const m of catalogue.matchAll(/key: '(\w+)',[\s\S]*?narrows: (true|false)/g)) {
    reports.push(`report-${m[1] ?? ''}`);
    if (m[2] === 'true') narrowing.push(`report-${m[1] ?? ''}`);
  }
  return { lists, reports, narrowing };
}

test('T-SEC-236 · Tenant isolation, exports: every /export/<list> as B holds no A row, including with ?projectId=<A project>', async () => {
  test.setTimeout(test.info().timeout + 240_000);
  const { lists, reports, narrowing } = exportKeys();
  expect(lists.length, 'list exports (the plan counts 18)').toBe(18);
  expect(reports.length, 'report exports (the plan counts 9)').toBe(9);

  const get = async (cred: string, key: string, query: string): Promise<Answer> => {
    const res = await fetch(`${ORIGIN.web}/export/${key}${query}`, { headers: { cookie: `${COOKIE.web}=${await sessionFor(cred)}` } });
    return { status: res.status, text: await res.text() };
  };
  const bProject = `?projectId=${idOf(w.b, 'project')}`;
  const aProject = `?projectId=${idOf(w.a, 'project')}`;

  // A, the detector: its own exports hold its marker
  const aHits: string[] = [];
  for (const key of ['projects', 'vendors', 'documents', 'orders']) {
    const a = await get(w.a.strong, key, '');
    expect(a.status, `A's own ${key} export`).toBe(200);
    if (a.text.includes(w.markerA)) aHits.push(key);
  }
  // A holds a merged lead (lead_merges has to hold a row), whose stage the contract does not list: the leads export of a
  // tenant with one answers 500 and no file (CF-CRM-02). B holds none, so B's own leads export below still answers 200.
  await bug('CF-CRM-02', {
    symptom: async () => {
      const a = await get(w.a.strong, 'leads', '');
      expect(a.status, "A's own leads export, A holding a merged lead").toBe(500);
      expect(a.text, 'no file').toBe('');
    },
    fixed: async () => {
      const a = await get(w.a.strong, 'leads', '');
      expect(a.status, "A's own leads export").toBe(200);
      if (a.text.includes(w.markerA)) aHits.push('leads');
    },
  });
  for (const key of ['boq', 'variations', 'imprest']) {
    const a = await get(w.a.strong, key, aProject);
    expect(a.status, `A's own ${key} export`).toBe(200);
    if (a.text.includes(w.markerA)) aHits.push(key);
  }
  expect(aHits.sort(), "A's marker in A's own exports").toEqual(
    isOpen('CF-CRM-02') ? ['boq', 'documents', 'imprest', 'orders', 'projects', 'variations', 'vendors'] : ['boq', 'documents', 'imprest', 'leads', 'orders', 'projects', 'variations', 'vendors'],
  );

  // B: all 27, with B's project where one is needed
  const statuses: Record<string, number> = {};
  const leaks: string[] = [];
  for (const key of [...lists, ...reports]) {
    const res = await get(w.b.strong, key, EXPORT_NEEDS_PROJECT.includes(key) ? bProject : '');
    statuses[key] = res.status;
    const hit = noA(w, res.text);
    if (hit.marker || hit.ids.length > 0) leaks.push(key);
  }
  expect(statuses, 'every export answers B').toEqual(Object.fromEntries([...lists, ...reports].map((k) => [k, 200])));
  expect(leaks, 'exports whose file holds an A row').toEqual([]);

  // the project-scoped ones again, with A's project id: refused or empty. A report's rows are aggregates (an ageing is
  // five buckets whatever it holds), so "empty" is read as the same file B gets for a project that exists nowhere.
  const scoped = [...EXPORT_PROJECT_SCOPED_LISTS, ...narrowing];
  const nowhere = '00000000-0000-4000-8000-0000000000aa';
  const different: string[] = [];
  for (const key of scoped) {
    const param = EXPORT_PROJECT_PARAM[key] ?? 'projectId';
    const res = await get(w.b.strong, key, `?${param}=${idOf(w.a, 'project')}`);
    const twin = await get(w.b.strong, key, `?${param}=${nowhere}`);
    const hit = noA(w, res.text);
    if (hit.marker || hit.ids.length > 0) different.push(`${key}: names A`);
    else if (res.status !== twin.status || res.text !== twin.text) different.push(`${key}: ${String(res.status)} differs from the file for a project that exists nowhere (${String(twin.status)})`);
    else if (res.status === 200 && !key.startsWith('report-') && csvRecords(res.text).records.length > 0) different.push(`${key}: ${String(csvRecords(res.text).records.length)} rows`);
  }
  expect(different, "project-scoped exports given A's project id").toEqual([]);
});

test("T-SEC-237 · Tenant isolation, operator export: the zip for A contains only A's rows", async () => {
  test.setTimeout(test.info().timeout + 150_000);
  const ctx = testCtx();
  const operator = ctx.as(PLATFORM_OPERATOR.email);
  type View = { export: { id: string; state: string }; download: { url: string } | null };
  const started = expectStatus(await operator.post<View>(`/platform/v1/tenants/${w.a.tenant.id}/exports`), 202, 'request the export');
  let view = started;
  const deadline = Date.now() + 90_000;
  while (view.export.state !== 'exported' && view.export.state !== 'failed' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1_000));
    view = expectStatus(await operator.get<View>(`/platform/v1/tenants/${w.a.tenant.id}/exports/${started.export.id}`), 200, 'read the export');
  }
  expect(view.export.state).toBe('exported');
  const url = view.download?.url;
  if (url === undefined) throw new Error('the finished export offers no download');
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const entries = readZip(Buffer.from(await res.arrayBuffer()));

  // The zip is a manifest and one `<schema>.<table>.json` for every table the runtime role can read that carries a
  // tenant_id, plus tenancy.tenants (services/worker/src/application/tenant-export.ts). The expected list comes from the
  // catalogue, so a table that is dropped from the export, or one that is added, fails here.
  const expectedTables = (
    await db.many(
      `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
          AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ('information_schema', 'public', 'migrations')
          AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
               OR (n.nspname = 'tenancy' AND c.relname = 'tenants'))
          AND has_table_privilege('app_runtime', c.oid, 'SELECT')
        ORDER BY 1`,
    )
  ).map((r) => String(r['name']));
  // since O-13 the vault's files travel too, under files/<object key>: every one of them under A's own prefix
  const fileEntries = entries.filter((e) => e.name.startsWith('files/'));
  expect(fileEntries.filter((e) => !e.name.startsWith(`files/tenants/${w.a.tenant.id}/`)).map((e) => e.name), "files outside A's prefix").toEqual([]);
  expect(
    entries.filter((e) => !e.name.startsWith('files/')).map((e) => e.name).sort(),
    'the entries of the zip',
  ).toEqual(['manifest.json', ...expectedTables.map((t) => `${t}.json`)].sort());

  const manifestEntry = entries.find((e) => e.name === 'manifest.json');
  if (manifestEntry === undefined) throw new Error('the zip has no manifest');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as { tenantId: string; tables: Record<string, number> };
  expect(manifest.tenantId, "the manifest's tenant").toBe(w.a.tenant.id);
  expect(Object.keys(manifest.tables).sort(), 'tables the manifest counts').toEqual([...expectedTables].sort());

  let rowsWithTenant = 0;
  const foreign: string[] = [];
  const miscounted: string[] = [];
  let text = manifestEntry.data.toString('utf8');
  for (const e of entries) {
    if (e.name === 'manifest.json' || e.name.startsWith('files/')) continue;
    const body = e.data.toString('utf8');
    text += body;
    const table = /^([a-z_0-9]+\.[a-z_0-9]+)\.json$/.exec(e.name)?.[1];
    if (table === undefined) throw new Error(`an entry that is not <schema>.<table>.json: ${e.name}`);
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed)) throw new Error(`${e.name} is not an array of rows`);
    const rows = parsed as Array<Record<string, unknown>>;
    if (rows.length !== manifest.tables[table]) miscounted.push(`${e.name}: ${String(rows.length)} rows, manifest says ${String(manifest.tables[table])}`);
    if (table === 'tenancy.tenants') {
      // the tenant row names itself by id
      if (rows.map((row) => row['id']).join() !== w.a.tenant.id) foreign.push(`${e.name}: ${rows.map((row) => String(row['id'])).join()}`);
      continue;
    }
    for (const row of rows) {
      rowsWithTenant += 1;
      if (row['tenant_id'] !== w.a.tenant.id) foreign.push(`${e.name}: ${String(row['tenant_id'])}`);
    }
  }
  expect(miscounted, 'files whose rows differ from the manifest count').toEqual([]);
  expect(rowsWithTenant, 'rows in the zip, each of which names its tenant').toBe(Object.entries(manifest.tables).filter(([t]) => t !== 'tenancy.tenants').reduce((n, [, c]) => n + c, 0));
  expect(foreign, "rows in A's zip that belong to another tenant").toEqual([]);
  expect(text.includes(w.markerA), "A's marker is in A's zip").toBe(true);
  expect(text.includes(w.markerB), "B's marker is nowhere in A's zip").toBe(false);
  expect(text.includes(w.b.tenant.id), "B's tenant id is nowhere in A's zip").toBe(false);
});

