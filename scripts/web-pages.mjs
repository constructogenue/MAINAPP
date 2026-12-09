#!/usr/bin/env node
// Every route of the staff app, asked for SIGNED IN, answers with its page.
//
// Why signed in (TOOLING-DEFECTS 21, 2026-09-26): signed out, the web app
// answers 307 to sign-in for EVERY path — a page it has lost and a path that
// never existed alike — so a signed-out check cannot see a lost page at all.
// The gate's check was signed out, called the apps "all served", and the
// browsers then met 45 pages answering 404.
//
// What is asked for: every entry in `apps/web/lib/routes.ts` — the manifest
// the nav, the search and the route test read, not a sample — with its
// `[params]` filled from the seed, deepest first (a cold dev server asked for
// a page before the pages under it loses them), as the demo tenant's admin.
//
// What each should answer: the login's entitlements say, by the rule the nav
// draws by (`outOfReach` in routes.ts). A route in reach answers 200 with its
// page. A route out of reach is NOT a 404 on this app: measured with the
// finance login, a module it lacks (`/purchase-orders`, `/site-reports`) and
// an action it lacks (`/reports`, `/settings`) each answer 200 and render the
// refusal inside the page. So every route answers 200 whatever the login, and
// a 404 on any of them is a lost page. The out-of-reach routes are still listed
// by name and reason, never left out: the demo admin's tenant has every module
// on, and the list says so by being empty.
//
//   node scripts/web-pages.mjs           # against the running stack; exit 1 on any fault
//
// `scripts/e2e.mjs` calls `checkWebPages` after seeding, on the production
// build (review mode), and fails the step on any fault. On a dev server a 404
// here was usually a page the server had lost; on a build it is a page the
// build does not have.

import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEMO_TENANTS } from './demo-principals.mjs';

/**
 * @typedef {{ pattern: string, module: string | null, optional?: string, action: string | null }} RouteEntry
 * @typedef {{ modules: readonly string[], actions: readonly string[], optional: readonly string[] | null }} Entitled
 * @typedef {{
 *   ROUTES: readonly RouteEntry[],
 *   outOfReach: (rule: RouteEntry, who: Entitled) => 'module' | 'optional' | 'action' | null,
 * }} RoutesModule
 */

/** The staff app's route manifest, read from its source: Node strips the types. */
async function manifest() {
  /** @type {RoutesModule} */
  const routes = await import(pathToFileURL(fileURLToPath(new URL('../apps/web/lib/routes.ts', import.meta.url))).href);
  return routes;
}

/**
 * @param {string} api
 * @param {string} credential
 * @param {string} path
 * @returns {Promise<any>}
 */
async function read(api, credential, path) {
  // One retry, on a transport error only (no HTTP answer at all). The gate at 9bf7317 lost its first read to
  // `fetch failed` with the API up and serving — the seed had just gone through it — and the cause was not
  // printed; it did not repeat in thirteen tries. An HTTP error is never retried, and the cause is always named.
  const once = () => fetch(`${api}${path}`, { headers: { authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(30_000) });
  const cause = (/** @type {unknown} */ e) => {
    const c = e instanceof Error ? /** @type {{ code?: string, message?: string } | undefined} */ (e.cause) : undefined;
    return `${e instanceof Error ? e.message : String(e)}${c === undefined ? '' : ` (${c.code ?? c.message ?? 'no cause given'})`}`;
  };
  let res;
  try {
    res = await once();
  } catch (first) {
    process.stderr.write(`  GET ${path}: ${cause(first)} — once more\n`);
    try {
      res = await once();
    } catch (second) {
      throw new Error(`GET ${path}: ${cause(second)}`);
    }
  }
  if (!res.ok) throw new Error(`GET ${path} → ${String(res.status)}`);
  return res.json();
}

/**
 * The seed's first record of a list, or a refusal naming what the seed lacks.
 *
 * @param {{ items: Array<{ id: string }> }} list
 * @param {string} what
 */
function first(list, what) {
  const one = list.items[0];
  if (one === undefined) throw new Error(`the seed produced no ${what}, so a route under it cannot be asked for`);
  return one.id;
}

/**
 * @param {{ web: string, api: string }} at
 * @returns {Promise<{
 *   login: string,
 *   checked: number,
 *   outOfReach: string[],
 *   faults: string[],
 * }>}
 */
export async function checkWebPages(at) {
  const tenant = DEMO_TENANTS[0];
  if (tenant === undefined) throw new Error('scripts/demo-principals.mjs names no demo tenant');
  const login = tenant.admin.email;
  const { ROUTES, outOfReach } = await manifest();

  // the staff app forwards a session and never a credential: asked for as its sign-in form does
  // one retry on a transport error, as `read` does, for the reason written there: the first request after the seed can lose
  // its connection with the API up. An HTTP answer is never retried.
  const open = () => fetch(`${at.api}/session/v1`, { method: 'POST', headers: { authorization: `Bearer ${login}` } });
  const opened = await open().catch(() => open());
  if (opened.status !== 201) throw new Error(`no session for ${login}: ${String(opened.status)}`);
  const { token: session } = /** @type {{ token: string }} */ (await opened.json());
  /** @type {{ modules: string[], actions: string[] }} */
  const me = await read(at.api, login, '/api/v1/identity/me/entitlements');
  /** @type {{ items: Array<{ key: string, enabled: boolean }> }} */
  const switches = await read(at.api, login, '/api/v1/settings/modules');
  /** @type {Entitled} */
  const who = { modules: me.modules, actions: me.actions, optional: switches.items.filter((m) => m.enabled).map((m) => m.key) };

  /** @type {{ items: Array<{ id: string }> }} */
  const projects = await read(at.api, login, '/api/v1/projects');
  const projectId = first(projects, 'projects');
  /**
   * A takeoff sheet and the project it is on, which need not be the first listed: the seed puts its one sheet on its own first
   * project (CF-PRJ-24). Asked for only when the sheet's page is in reach of this login; out of reach, the page answers its
   * refusal before it reads any record, so any id fills it.
   *
   * @returns {Promise<{ projectId: string, sheetId: string }>}
   */
  const takeoffSheet = async () => {
    for (const p of projects.items) {
      /** @type {{ items: Array<{ id: string }> }} */
      const sheets = await read(at.api, login, `/api/v1/projects/${p.id}/takeoff`);
      const sheet = sheets.items[0];
      if (sheet !== undefined) return { projectId: p.id, sheetId: sheet.id };
    }
    throw new Error('the seed produced no takeoff sheet, so a route under it cannot be asked for');
  };
  /** @type {Record<string, string>} */
  const params = {
    projectId,
    itemId: first(await read(at.api, login, `/api/v1/projects/${projectId}/boq`), 'BOQ lines'),
    id: first(await read(at.api, login, '/api/v1/purchase-orders'), 'orders'),
    vendorId: first(await read(at.api, login, '/api/v1/purchase-orders/vendors'), 'vendors'),
    leadId: first(await read(at.api, login, '/api/v1/projects/leads'), 'leads'),
  };

  /** @type {string[]} */
  const faults = [];
  /** @type {string[]} */
  const away = [];
  const deepestFirst = [...ROUTES].sort((a, b) => b.pattern.split('/').length - a.pattern.split('/').length);
  for (const rule of deepestFirst) {
    // a route under a takeoff sheet takes the sheet's own project with it, when the page is in reach
    /** @type {Record<string, string>} */
    let fill = params;
    if (rule.pattern.includes('[sheetId]')) {
      fill = outOfReach(rule, who) === null ? { ...params, ...(await takeoffSheet()) } : { ...params, sheetId: '00000000-0000-4000-8000-000000000000' };
    }
    const path = rule.pattern.replace(/\[([^\]]+)\]/g, (_, name) => {
      const value = fill[name];
      if (value === undefined) throw new Error(`${rule.pattern}: nothing in the seed fills [${String(name)}] — add it here`);
      return value;
    });
    const reason = outOfReach(rule, who);
    if (reason !== null) away.push(`${rule.pattern} (${reason} off for this login: expected 200 with its refusal)`);
    let status = 0;
    try {
      const res = await fetch(`${at.web}${path}`, {
        headers: { cookie: `__Host-cog_session=${session}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(120_000),
      });
      status = res.status;
      await res.arrayBuffer();
    } catch {
      status = 0;
    }
    if (status !== 200) faults.push(`${rule.pattern} → ${status === 0 ? 'no answer' : String(status)}${status === 404 ? ' (a lost page)' : ''}`);
  }
  return { login, checked: deepestFirst.length, outOfReach: away, faults };
}

/**
 * One line per finding, for a person reading the gate.
 *
 * @param {Awaited<ReturnType<typeof checkWebPages>>} r
 */
export function describe(r) {
  const lines = [
    `  web: ${String(r.checked)} routes of apps/web/lib/routes.ts, signed in as ${r.login}: ${String(r.checked - r.faults.length)} answered with their page`,
    `  out of this login's reach: ${r.outOfReach.length === 0 ? 'none — every module, workflow and action is on' : r.outOfReach.join('; ')}`,
  ];
  for (const f of r.faults) lines.push(`  FAULT ${f}`);
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const result = await checkWebPages({
    web: process.env['E2E_WEB_URL'] ?? 'http://localhost:3000',
    api: process.env['E2E_API_URL'] ?? 'http://localhost:4000',
  });
  process.stdout.write(`${describe(result)}\n`);
  process.exit(result.faults.length === 0 ? 0 : 1);
}
