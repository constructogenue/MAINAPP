import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { ROWS, capturing, expect, expectRefusal, test, type Attempt, type Row } from './_helpers-a';
import './_rows-a-portal-orders';
import './_rows-a-projects';
import './_rows-a-workflow-site';
import './_rows-a-identity-settings';
import './_rows-a-money';
import './_rows-a-design-build';

/**
 * T-SEC-134: the route audit. Every mutating staff route of the as-deployed router is called by a staff login
 * that holds no role, with a body that is valid for a record made for the call, and the tenant's tables are
 * compared before and after.
 *
 * The map of routes is derived from the calls themselves: each row's body prepares its fresh record
 * (`capturing()` runs it without making its calls) and the route a call belongs to is the one in the router dump of the
 * plan's Appendix A that its method and path match, segment by segment. The derived map is checked against the dump in
 * both directions (a route in the router with no call fails the test, as does a call that is on no route), and against what
 * the row says its route is.
 *
 * The live router is not reachable from a test: Appendix A was produced by building `createApp` (`services/host/src/app.ts`)
 * in-process with stub options that mount every optional surface and printing `app.routes`, and no served route lists the
 * router (there is no OpenAPI or route-listing endpoint, and the API container's `app` is not exported over HTTP). The one other
 * source a test can read is the contract's route table (`packages/contracts/src/api/routes.ts`): it names a subset of the
 * mounted routes, and every mutating staff route in it must be in the derived map too.
 *
 * Plan deviation (timeout): this one test does the setup of 119 rows and then the calls, so it takes their time (below).
 * The plan sets 119 routes as "125 staff routes minus the six per-principal ones"; the six are
 * T-SEC-076 … 079, 081 and 082, which have their own rows. The 119 are exactly the audited rows.
 */

const PER_PRINCIPAL = new Set([
  'POST /api/v1/shell/history',
  'PATCH /api/v1/shell/preferences',
  'POST /api/v1/shell/views',
  'DELETE /api/v1/shell/views/:viewId',
  'POST /api/v1/notifications/read-all',
  'POST /api/v1/notifications/:id/read',
]);

const isStaffRoute = (path: string): boolean => path.startsWith('/api/v1/') && !path.startsWith('/api/v1/portal/');

/** The mutating staff routes of the router dump (plan Appendix A: mounted as deployed, under /api/v1, not the portal's). */
function routerDump(): string[] {
  const plan = readFileSync(join(process.cwd(), 'docs', 'audit', 'testing', 'plan', '70-security-nfr.md'), 'utf8');
  const appendix = plan.split('## Appendix A.')[1] ?? '';
  const routes: string[] = [];
  for (const line of appendix.split(/\r?\n/)) {
    const m = /^\| \d+ \| (POST|PUT|PATCH|DELETE) \| `([^`]+)` \| yes \|/.exec(line);
    if (m === null) continue;
    const key = `${m[1] ?? ''} ${m[2] ?? ''}`;
    if (isStaffRoute(m[2] ?? '') && !PER_PRINCIPAL.has(key)) routes.push(key);
  }
  return routes.sort();
}

/** Every mutating route the contract's route table defines (one `defineRoute({ … })` block each, whatever order its keys come in). */
function contractMutating(): string[] {
  const source = readFileSync(join(process.cwd(), 'packages', 'contracts', 'src', 'api', 'routes.ts'), 'utf8');
  const routes: string[] = [];
  for (const block of source.split('defineRoute({').slice(1)) {
    const body = block.slice(0, block.indexOf('}),'));
    const method = /method:\s*'(POST|PUT|PATCH|DELETE)'/.exec(body);
    const path = /path:\s*'([^']+)'/.exec(body);
    if (method !== null && path !== null) routes.push(`${method[1] ?? ''} ${path[1] ?? ''}`);
  }
  return routes.sort();
}

/** The mutating staff routes among them (a subset of what is mounted). */
const contractRoutes = (): string[] => contractMutating().filter((r) => isStaffRoute(r.split(' ')[1] ?? '') && !PER_PRINCIPAL.has(r));

/** The `:param` shape of a route, so the same route reads the same in the contract (`:id`) and in the router (`:orderId`). */
const shape = (route: string): string => route.replace(/:[A-Za-z]+/g, ':');

/**
 * The router-dump route a call belongs to: same method, same number of segments, every literal segment equal and a `:param`
 * taking anything; of several, the one with the most literal segments. Throws unless exactly one wins.
 */
function routeOfCall(dump: readonly string[], method: string, path: string): string {
  const parts = path.split('?')[0]?.split('/') ?? [];
  const scored = dump
    .map((route) => {
      const [m, p] = route.split(' ');
      const segments = (p ?? '').split('/');
      if (m !== method || segments.length !== parts.length) return null;
      let literal = 0;
      for (const [i, seg] of segments.entries()) {
        if (seg.startsWith(':')) continue;
        if (seg !== parts[i]) return null;
        literal += 1;
      }
      return { route, literal };
    })
    .filter((x): x is { route: string; literal: number } => x !== null);
  const best = Math.max(0, ...scored.map((x) => x.literal));
  const winners = scored.filter((x) => x.literal === best);
  if (winners.length !== 1) throw new Error(`${method} ${path} matches ${String(winners.length)} routes of the dump: ${winners.map((w) => w.route).join(', ')}`);
  return (winners[0] as { route: string }).route;
}

/**
 * Every table of the domain schemas that carries a tenant, hashed: a row written anywhere changes it.
 *
 * `jobs` is in: route 025 writes `jobs.document_renders`, and `jobs.tenant_exports` is the platform's.
 * Not in: `idempotency_keys` (the middleware's own table: a planted row may sit there across a keyed call).
 */
async function snapshot(tenantId: string): Promise<Record<string, string>> {
  const tables = await db.many(
    `SELECT c.table_schema || '.' || c.table_name AS t
       FROM information_schema.columns c
       JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
      WHERE c.column_name = 'tenant_id'
        AND c.table_schema IN ('procurement', 'projects', 'finance', 'siteops', 'identity', 'workflow', 'tenancy', 'jobs')
        AND c.table_name NOT IN ('idempotency_keys')
      ORDER BY 1`,
  );
  const out: Record<string, string> = {};
  for (const t of tables) {
    const name = String(t['t']);
    const r = await db.one(`SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY to_jsonb(x)::text), '')) AS h FROM ${name} x WHERE x.tenant_id = $1`, [tenantId]);
    out[name] = `${String(r['n'])}:${String(r['h'])}`;
  }
  return out;
}

const changedTables = (a: Record<string, string>, b: Record<string, string>): string[] => Object.keys(b).filter((t) => a[t] !== b[t]);

/**
 * The tables the zero-role login's calls change while every open bug is open: the union of what the open rows write (each row's own
 * watch, asserted below to have moved, names one of them). Exact, so a write to a table no row accounts for fails the test.
 */
const WRITTEN_WHILE_OPEN: readonly string[] = [
  'identity.invite_lookup',
  'identity.invites',
  'jobs.document_renders',
  'procurement.purchase_order_lines',
  'procurement.purchase_orders',
  'procurement.rate_contracts',
  'procurement.retention_holdings',
  'procurement.stock_items',
  'procurement.stock_movements',
  'procurement.transporter_declarations',
  'procurement.vendor_bills',
  'procurement.vendors',
  'projects.agreement_stages',
  'projects.boq_items',
  'projects.brief_rooms',
  'projects.brief_statements',
  'projects.change_orders',
  'projects.client_briefs',
  'projects.client_decisions',
  'projects.commercial_agreements',
  'projects.delivery_milestones',
  'projects.design_deliverables',
  'projects.design_reviews',
  'projects.design_timesheets',
  'projects.estimation_items',
  'projects.gfc_drawings',
  'projects.handover_items',
  'projects.handover_records',
  'projects.joinery_packages',
  'projects.joinery_stages',
  'projects.lead_activities',
  'projects.lead_contacts',
  'projects.lead_handovers',
  'projects.lead_merges',
  'projects.leads',
  'projects.projects',
  'projects.room_selections',
  'projects.selection_substitutions',
  'projects.takeoff_items',
  'projects.takeoff_sheets',
  'projects.warranty_cases',
  'siteops.daily_manpower',
  'siteops.daily_reports',
  'siteops.imprest_requests',
  'siteops.measurement_records',
  'siteops.site_issues',
  'siteops.site_recces',
  'workflow.documents',
  'workflow.notifications',
  'workflow.record_comments',
  'workflow.tasks',
];
/**
 * The rows whose zero-role call is accepted today (an RPT bug open on them), by the number of their T-SEC id. The set above is exact
 * for THIS set of open rows. With any other set open the exact table list is not known, so the test then asserts the weaker, still
 * true statement: no table outside the list was written, and every row that is not open wrote nothing of its own (its own watch).
 */
const OPEN_ROW_SET = '004 005 006 007 008 009 010 011 012 013 014 015 018 019 020 021 022 023 024 025 026 029 030 031 032 033 034 035 036 037 038 039 040 041 042 043 044 045 046 047 048 049 050 051 052 053 056 057 058 061 063 064 065 066 067 068 069 070 071 080 102 103 104 105 106 107 108 109 110 111 112 113 114 115 116 117 118 119 120 121 122 123 124 125 126 127 128';
/** The mutating routes (staff and portal) the contract's table defines today; fewer would mean the parser in `contractMutating` stopped matching. */
// +8 on 2026-11-07: the chains' decisions, an imprest's decline, a variation's edit, withdraw and revise, a team's add and remove
// +1 on 2026-11-08: an export put on the trail (RPT-E-3)
// +2 on 2026-11-09: a tax invoice's document, asked for by finance and by the client (O-03)
// +6 on 2026-11-17: a recce's submit and approve, a selection's revise, a brief room's rename, and the brief room and statement
// deletes, now defined in the contract's table (the deletes' rows were already in the plan's 119). +3 on 2026-11-24: the Tally
// connector's keys, issued and revoked (RPT-A-3), a bill returned to its vendor (J-07), and a daily report filed (CF-PO-18). +3 portal ones (J-08): the client's acknowledgement
// of a brief, and their review of a deliverable and decision on a selection
const CONTRACT_MUTATING_ROUTES = 159;

test('T-SEC-134 · Route audit: every mutating staff route in the router refuses a zero-role staff login', { tag: ['@bug'] }, async ({ secAudit: sec }, testInfo) => {
  // This one test prepares a fresh record for each of 119 routes and then calls each: it is the work of the
  // 119 rows above in one test, so its time is theirs (measured: about 10 s a row), not slack added to pass.
  testInfo.setTimeout(testInfo.timeout + 119 * 12_000);

  // prepare each route's record (the settings writes that change the whole tenant last)
  const audited = [...ROWS.values()].filter((r) => r.audited);
  const ordered: Row[] = [...audited.filter((r) => !r.late), ...audited.filter((r) => r.late)];
  const calls: Array<{ row: Row; attempt: Attempt; bugs: readonly string[]; route: string }> = [];
  const dump = routerDump();
  for (const r of ordered) {
    const taken = await capturing(() => r.run(sec));
    expect(taken.length, `${r.id} prepares exactly one call`).toBe(1);
    const only = taken[0];
    if (only === undefined) throw new Error('unreachable');
    calls.push({ row: r, attempt: only.attempt, bugs: only.bugs, route: routeOfCall(dump, only.attempt.method, only.attempt.path) });
  }

  // the map, derived from the calls, against the router
  const derived = calls.map((c) => c.route).sort();
  expect(dump.length, "the plan's router dump holds 119 staff routes outside the six per-principal ones").toBe(119);
  expect(dump.filter((r) => !derived.includes(r)), 'a route in the router that no call is made to').toEqual([]);
  expect(derived.filter((r) => !dump.includes(r)), 'a call on no route of the router').toEqual([]);
  expect(new Set(derived).size, 'one call per route').toBe(derived.length);
  for (const c of calls) expect(c.route, `${c.row.id}: the route the row says it is`).toBe(`${c.row.route.split(' ')[0] ?? ''} /api/v1${c.row.route.split(' ')[1] ?? ''}`);
  // and every mutating staff route of the contract's own table is one of them
  const derivedShapes = new Set(derived.map(shape));
  // Added since the plan's dump of 119 (RPT-C-1, RPT-C-4): a person's roles and access, and withdrawing an invitation. They
  // are refused here as the zero-role login, the same as the 119, and nothing moves; what each does for its holder is
  // T-SET-059, T-SET-063 and T-SET-065.
  const person = String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [sec.tenant.id, sec.cred('engineer')]));
  const address = `later.${sec.code('l', 20).toLowerCase()}@regress.example`;
  await sec.must('admin', 'POST', '/api/v1/identity/invites', { email: address, kind: 'staff' }, 201, 'an invitation to withdraw');
  const invitation = String(await db.value('SELECT id::text FROM identity.invites WHERE tenant_id = $1 AND email = $2', [sec.tenant.id, address]));
  const held = (): Promise<unknown> =>
    db.value(
      `SELECT (SELECT roles::text || disabled_at::text FROM identity.principals WHERE id = $1) || (SELECT expires_at::text FROM identity.invites WHERE id = $2)`,
      [person, invitation],
    );
  const heldBefore = await held();
  for (const [route, path, body] of [
    ['POST /api/v1/settings/people/:principalId/roles', `/api/v1/settings/people/${person}/roles`, { role: 'site' }],
    ['DELETE /api/v1/settings/people/:principalId/roles/:roleKey', `/api/v1/settings/people/${person}/roles/engineer`, undefined],
    ['POST /api/v1/settings/people/:principalId/disable', `/api/v1/settings/people/${person}/disable`, undefined],
    ['POST /api/v1/settings/people/:principalId/enable', `/api/v1/settings/people/${person}/enable`, undefined],
    ['POST /api/v1/settings/invitations/:inviteId/withdraw', `/api/v1/settings/invitations/${invitation}/withdraw`, undefined],
    // added since: the chains' decisions and an imprest's decline (J-12), a variation's life (CF-PRJ-17) and a project's team
    // (CF-PRJ-14). Refused the same, and what each does for its holder is its own row
    ['POST /api/v1/approvals/:entityType/:entityId/approve', `/api/v1/approvals/change_order/${randomUUID()}/approve`, { expectedVersion: 1000 }],
    ['POST /api/v1/approvals/:entityType/:entityId/decline', `/api/v1/approvals/change_order/${randomUUID()}/decline`, { expectedVersion: 1000, remarks: 'No' }],
    ['POST /api/v1/siteops/imprest/:imprestId/decline', `/api/v1/siteops/imprest/${randomUUID()}/decline`, { expectedVersion: 1, remarks: 'No' }],
    ['PUT /api/v1/projects/:projectId/change-orders/:changeOrderId', `/api/v1/projects/${randomUUID()}/change-orders/${randomUUID()}`, { number: 'X', title: 'X', costImpact: '100', expectedVersion: 1 }],
    ['POST /api/v1/projects/:projectId/change-orders/:changeOrderId/withdraw', `/api/v1/projects/${randomUUID()}/change-orders/${randomUUID()}/withdraw`, { expectedVersion: 1 }],
    ['POST /api/v1/projects/:projectId/change-orders/:changeOrderId/revise', `/api/v1/projects/${randomUUID()}/change-orders/${randomUUID()}/revise`, { expectedVersion: 1 }],
    ['POST /api/v1/projects/:projectId/team', `/api/v1/projects/${randomUUID()}/team`, { principalId: person }],
    ['DELETE /api/v1/projects/:projectId/team/:principalId', `/api/v1/projects/${randomUUID()}/team/${person}`, undefined],
    // added since: an export's record (RPT-E-3), `export_data`'s
    ['POST /api/v1/exports/:list', '/api/v1/exports/payments', { rows: 1 }],
    // added since: a recce's submit and approve (CF-PO-20), a selection's revise (CF-PRJ-16), a brief room's rename (CF-PRJ-25)
    ['POST /api/v1/siteops/recce/:recceId/submit', `/api/v1/siteops/recce/${randomUUID()}/submit`, undefined],
    ['POST /api/v1/siteops/recce/:recceId/approve', `/api/v1/siteops/recce/${randomUUID()}/approve`, undefined],
    ['POST /api/v1/design-build/selections/:selectionId/revise', `/api/v1/design-build/selections/${randomUUID()}/revise`, { itemName: 'X', modelSku: '', finish: '', unitPricePaise: null, quantity: null, leadTimeWeeks: null, decisionDeadline: null }],
    ['POST /api/v1/design-build/brief/:briefId/rooms/:roomId/rename', `/api/v1/design-build/brief/${randomUUID()}/rooms/${randomUUID()}/rename`, { roomName: 'X' }],
    // added since: a tax invoice's document (O-03), Client billing's; what it does for its holder is T-RPT-078
    ['POST /api/v1/money/client-invoices/:invoiceId/document', `/api/v1/money/client-invoices/${randomUUID()}/document`, undefined],
    // added since: the Tally connector's keys (RPT-A-3), Settings' `manage_settings`, and a bill returned to its vendor (J-07),
    // `approve_payment`'s
    ['POST /api/v1/settings/connector-keys', '/api/v1/settings/connector-keys', { label: 'Accounts PC' }],
    ['DELETE /api/v1/settings/connector-keys/:keyId', `/api/v1/settings/connector-keys/${randomUUID()}`, undefined],
    ['POST /api/v1/purchase-orders/bills/:billId/return', `/api/v1/purchase-orders/bills/${randomUUID()}/return`, { reason: 'Wrong GST split' }],
    // and a daily report filed (CF-PO-18), Operations'
    ['POST /api/v1/siteops/daily-reports/:reportId/submit', `/api/v1/siteops/daily-reports/${randomUUID()}/submit`, undefined],
  ] as const) {
    derivedShapes.add(shape(route));
    const res = await sec.call(sec.cred('zero'), route.split(' ')[0] as 'POST' | 'DELETE', path, body);
    expect(res.status, `${route}: ${res.text.slice(0, 160)}`).toBe(403);
    // in the grant's own words, not the fail-closed "declares no permission": the route's grant is what refused it
    const words: Readonly<Record<string, string>> = { 'POST /api/v1/money/client-invoices/:invoiceId/document': "You cannot prepare an invoice's document." };
    if (words[route] !== undefined) expect(res.text, route).toContain(words[route]);
  }
  expect(await held(), 'and none of those refused calls changed anything').toBe(heldBefore);
  expect(contractMutating().length, "the contract table's mutating routes, staff and portal (a parser that stops matching must fail here)").toBe(CONTRACT_MUTATING_ROUTES);
  const contract = contractRoutes();
  expect(contract.filter((r) => !derivedShapes.has(shape(r))), 'a contract route with no call').toEqual([]);

  // the calls, as the zero-role login
  const before = await snapshot(sec.tenant.id);
  const zero = sec.cred('zero');
  const answers: Array<{ call: (typeof calls)[number]; res: Awaited<ReturnType<typeof sec.call>>; watched: string; watchedAfter: string }> = [];
  for (const c of calls) {
    const watched = c.attempt.watch === undefined ? '' : await c.attempt.watch();
    const res = await sec.call(zero, c.attempt.method, c.attempt.path, c.attempt.body);
    // read straight after its own call: a later call to a neighbouring route cannot be mistaken for this one's write
    const watchedAfter = c.attempt.watch === undefined ? '' : await c.attempt.watch();
    answers.push({ call: c, res, watched, watchedAfter });
  }
  const after = await snapshot(sec.tenant.id);
  const changed = changedTables(before, after);
  expect(answers.length).toBe(119);

  // a route that answers to a grant today refuses the zero-role login, in its guard's words, whatever else is open
  const bugSets = new Map<string, string[]>();
  for (const a of answers) {
    const key = [...a.call.bugs].sort().join(',');
    bugSets.set(key, [...(bugSets.get(key) ?? []), a.call.row.id]);
  }
  for (const [key, ids] of bugSets) {
    const group = answers.filter((a) => ids.includes(a.call.row.id));
    if (key === '') {
      for (const a of group) {
        expectRefusal(a.res, a.call.attempt, 'zero', `${a.call.row.id} ${a.call.row.route}`);
        expect(a.watchedAfter, `${a.call.row.id}: the refused call left the table it names unchanged`).toBe(a.watched);
      }
      continue;
    }
    await bug(key.split(','), {
      // the defect as logged: the zero-role login gets the allowed caller's own answer, and the row the route names moves
      symptom: async () => {
        for (const a of group) {
          expect(a.res.status, `${a.call.row.id} ${a.call.row.route} -> ${a.res.text.slice(0, 160)}`).toBe(a.call.attempt.status);
          if (a.call.attempt.watch !== undefined) expect(a.watchedAfter, `${a.call.row.id}: the table the route names changed`).not.toBe(a.watched);
        }
      },
      fixed: async () => {
        for (const a of group) {
          expectRefusal(a.res, a.call.attempt, 'zero', `${a.call.row.id} ${a.call.row.route}`);
          expect(a.watchedAfter, `${a.call.row.id}: the refused call left the table it names unchanged`).toBe(a.watched);
        }
      },
    });
  }

  // and what the calls wrote, as a set of tables
  const openIds = answers.filter((a) => a.call.bugs.some((id) => isOpen(id))).map((a) => a.call.row.id.slice(-3)).sort().join(' ');
  if (openIds === '') expect(changed, 'no row is written in any tenant table').toEqual([]);
  else if (openIds === OPEN_ROW_SET) expect(changed, 'exactly the tables the open rows write').toEqual(WRITTEN_WHILE_OPEN);
  else expect(changed.filter((t) => !WRITTEN_WHILE_OPEN.includes(t)), 'a table no open row accounts for (a different set of rows is open than OPEN_ROW_SET)').toEqual([]);
});
