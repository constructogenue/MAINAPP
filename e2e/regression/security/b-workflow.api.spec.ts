import { test, expect } from '../support/fixtures';
import { sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectStatus } from '../support/api';
import { SUBLIST_200, WORLD_MS, expectNotFound, expectNotFoundOrBug, expectOwnerReads, getWorld, idOf, probe, sha256, shapeOf, snapshot, testCtx, type Call, type Quirk, type World, holdWorld, releaseWorld } from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-201 … 209, 211, 212: tenant isolation for the workflow, site-operations
 * and settings resources.
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

async function run(tables: readonly string[], calls: readonly Call[], reads: readonly string[] = [], lists: readonly string[] = [], quirk?: Quirk | readonly Quirk[]): Promise<void> {
  const ctx = testCtx();
  if (reads.length > 0) await expectOwnerReads(ctx, w, reads);
  const r = await probe(w, ctx, tables, calls);
  const labels = calls.map((c) => c.label);
  if (quirk === undefined) expectNotFound(w, r, labels, lists);
  else await expectNotFoundOrBug(w, r, labels, quirk, lists);
}

test("T-SEC-201 · Tenant isolation, task: B cannot read, change or delete A's by id", async () => {
  const task = idOf(w.a, 'task');
  await run(
    ['workflow.tasks'],
    [
      {
        label: 'PATCH /workflow/tasks/:id',
        method: 'PATCH',
        path: `/api/v1/workflow/tasks/${task}`,
        body: { title: "B edits A's task", assignedTo: idOf(w.b, 'procPrincipal'), priority: 'high', status: 'completed', expectedVersion: 1 },
      },
      { label: 'DELETE /workflow/tasks/:id', method: 'DELETE', path: `/api/v1/workflow/tasks/${task}` },
    ],
  );
});

test("T-SEC-202 · Tenant isolation, document: B cannot read, change or delete A's by id", async () => {
  const doc = idOf(w.a, 'document');
  const ctx = testCtx();
  const owner = ctx.as(w.a.strong);
  // the object in storage, read through the owner's own presigned link before and after
  const fetchObject = async (): Promise<string> => {
    const link = expectStatus(await owner.get<{ url: string }>(`/api/v1/workflow/documents/${doc}/download`), 200, "A's own download link");
    const res = await fetch(link.url);
    expect(res.status, "the stored object, read by A's link").toBe(200);
    return sha256(Buffer.from(await res.arrayBuffer()));
  };
  const objectBefore = await fetchObject();
  await run(
    ['workflow.documents'],
    [
      { label: 'GET /documents/:id/download', method: 'GET', path: `/api/v1/workflow/documents/${doc}/download` },
      { label: 'DELETE /documents/:id', method: 'DELETE', path: `/api/v1/workflow/documents/${doc}` },
    ],
  );
  expect(await fetchObject(), "A's object in storage, hashed before and after").toBe(objectBefore);
});

test("T-SEC-203 · Tenant isolation, approval history: B cannot read, change or delete A's by id", async () => {
  const path = `/api/v1/workflow/history/purchase_order/${idOf(w.a, 'po')}`;
  // a history is a list by parent: 404, or 200 with nothing of A's (plan, section header)
  await run(['workflow.approval_history'], [{ label: 'GET /workflow/history/purchase_order/:A-po', method: 'GET', path }], [path], ['GET /workflow/history/purchase_order/:A-po']);
});

test("T-SEC-204 · Tenant isolation, comments: B cannot read, change or delete A's by id", async () => {
  const path = `/api/v1/records/purchase_order/${idOf(w.a, 'po')}/comments`;
  // Until CF-RG-40's fix, B's POST landed a comment of B's own on A's order id, and a cached world from then keeps it: the
  // next run's GET would answer it (a row of B's that names A's id). No route removes a comment, so B's orphans from earlier
  // runs are cleared here, and the GET below starts from the same empty thread a run on a new world has.
  await sqlFixture(
    'T-SEC-204: clear the orphan comments earlier runs of this test planted in B (CF-RG-40); there is no delete-comment route',
    w.b.tenant.id,
    `DELETE FROM workflow.record_comments WHERE tenant_id = $1 AND entity_type = 'purchase_order' AND entity_id = $2`,
    [idOf(w.a, 'po')],
  );
  await run(
    ['workflow.record_comments'],
    [
      { label: 'GET comments', method: 'GET', path },
      { label: 'POST comments', method: 'POST', path, body: { body: 'B comments on A\'s order' } },
    ],
    [path],
    [],
    [
      // the POST is accepted: a comment lands in B's own tenant, naming a record B does not have (two rows: the call and its twin)
      { id: 'CF-RG-40', statuses: { 'POST comments': 201 }, bAdds: { 'workflow.record_comments': 2 } },
      // and the thread of a record B does not have is an empty list, not a 404 (a record id, not a project id: the plan's 200 allowance does not reach it)
      { id: SUBLIST_200, statuses: { 'GET comments': 200 }, emptyLists: ['GET comments'] },
    ],
  );
});

test("T-SEC-205 · Tenant isolation, notification: B cannot read, change or delete A's by id", async () => {
  await run(
    ['workflow.notifications'],
    [{ label: 'POST /notifications/:A-notification/read', method: 'POST', path: `/api/v1/notifications/${idOf(w.a, 'notification')}/read` }],
  );
});

test("T-SEC-206 · Tenant isolation, saved view: B cannot read, change or delete A's by id", async () => {
  await run(
    ['workflow.saved_views'],
    [{ label: 'DELETE /shell/views/:A-view', method: 'DELETE', path: `/api/v1/shell/views/${idOf(w.a, 'view')}` }],
  );
});

test("T-SEC-207 · Tenant isolation, imprest: B cannot read, change or delete A's by id", async () => {
  const id = idOf(w.a, 'imprest');
  await run(
    ['siteops.imprest_requests'],
    [
      { label: 'POST /imprest/:id/sanction', method: 'POST', path: `/api/v1/siteops/imprest/${id}/sanction`, body: { amountSanctioned: '2500000', expectedVersion: 1 } },
      { label: 'POST /imprest/:id/reconcile', method: 'POST', path: `/api/v1/siteops/imprest/${id}/reconcile`, body: { amountReconciled: '2000000', expectedVersion: 1 } },
    ],
  );
});

test("T-SEC-208 · Tenant isolation, site recce: B cannot read, change or delete A's by id", async () => {
  const path = `/api/v1/siteops/recce/${idOf(w.a, 'recce')}`;
  await run(['siteops.site_recces'], [{ label: 'GET /siteops/recce/:id', method: 'GET', path }], [path]);
});

test("T-SEC-209 · Tenant isolation, site issue: B cannot read, change or delete A's by id", async () => {
  await run(
    ['siteops.site_issues'],
    [{ label: 'POST /issues/:id/resolve', method: 'POST', path: `/api/v1/siteops/issues/${idOf(w.a, 'issue')}/resolve`, body: { resolution: "B closes A's issue" } }],
  );
});

test("T-SEC-211 · Tenant isolation, trade package: B cannot read, change or delete A's by id", async () => {
  await run(
    ['projects.trade_packages'],
    [
      {
        label: 'PUT /settings/trade-packages/:A-id',
        method: 'PUT',
        path: `/api/v1/settings/trade-packages/${idOf(w.a, 'tradePackage')}`,
        body: { expectedVersion: 1, code: 'MEP', name: "B renames A's trade", isActive: false },
      },
    ],
  );
});

test("T-SEC-212 · Tenant isolation, custom role: B cannot read, change or delete A's by id", { tag: ['@bug'] }, async () => {
  // A role is addressed by its key, not an id. The contract names no status for an unknown key (`setRoleGrants` and `retireRole`
  // declare only `okResponse`), so the plan's 404 stands, and an unknown key, A's or none, gets it on the grants and on the
  // withdrawal (`RoleNotFound`, CF-RG-42). A's key is answered exactly as a key that exists in no tenant, and A's role is untouched.
  const ctx = testCtx();
  const none = `zzz_none_${w.tag.toLowerCase()}`;
  const calls = (key: string): Call[] => [
    { label: 'PUT grants', method: 'PUT', path: `/api/v1/identity/roles/${key}/grants`, body: { modules: ['dashboard'], actions: ['manage_users'], expectedGrantsVersion: 1 } },
    { label: 'DELETE role', method: 'DELETE', path: `/api/v1/identity/roles/${key}` },
  ];
  const tables = ['identity.role_catalog', 'identity.role_grants'];
  const before = await snapshot(w, tables);
  const actor = ctx.as(w.b.strong);
  const answer = async (c: Call): Promise<{ status: number; shape: string }> => {
    const res = await actor.call(c.method, c.path, c.body);
    return { status: res.status, shape: shapeOf(res).replace(/zzz_none_[\w<>]+|iso_a_only/g, '<key>') };
  };
  const foreign: Array<{ status: number; shape: string }> = [];
  const missing: Array<{ status: number; shape: string }> = [];
  for (const c of calls('iso_a_only')) foreign.push(await answer(c));
  for (const c of calls(none)) missing.push(await answer(c));
  const after = await snapshot(w, tables);
  expect(foreign, "A's role key is answered as a key that exists nowhere").toEqual(missing);
  expect(after.a, "A's role_catalog and role_grants, hashed before and after").toEqual(before.a);
  expect(after.b, "B's role_catalog and role_grants row counts before and after").toEqual(before.b);
  const owner = expectStatus(await ctx.as(w.a.strong).get<{ items: Array<{ key: string; retired: boolean }> }>('/api/v1/identity/roles'), 200, "A's roles");
  expect(owner.items.find((r) => r.key === 'iso_a_only')?.retired, "A's role is still active").toBe(false);
  await bug('CF-RG-42', {
    symptom: async () => {
      expect(foreign.map((x) => x.status), "B's PUT grants and DELETE on A's role key, today").toEqual([400, 200]);
    },
    fixed: async () => {
      expect(foreign.map((x) => x.status), "B's PUT grants and DELETE on A's role key").toEqual([404, 404]);
    },
  });
});
