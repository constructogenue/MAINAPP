import { test } from '../support/fixtures';
import { db } from '../support/db';
import { todayIST } from '../support/ids';
import { SUBLIST_200, WORLD_MS, expectNotFound, expectNotFoundOrBug, expectOwnerReads, getWorld, idOf, probe, testCtx, valOf, type Call, type Quirk, type World, holdWorld, releaseWorld } from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-193 … 200 and 210: tenant isolation for the projects service's
 * resources: the project and what hangs off it, and the sales pipeline.
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

const P = '/api/v1/projects';

async function run(tables: readonly string[], calls: readonly Call[], reads: readonly string[] = [], lists: readonly string[] = [], quirk?: Quirk | readonly Quirk[]): Promise<void> {
  const ctx = testCtx();
  if (reads.length > 0) await expectOwnerReads(ctx, w, reads);
  const r = await probe(w, ctx, tables, calls);
  const labels = calls.map((c) => c.label);
  if (quirk === undefined) expectNotFound(w, r, labels, lists);
  else await expectNotFoundOrBug(w, r, labels, quirk, lists);
}

const boqBody = (): Record<string, unknown> => ({
  section: 'Ceilings',
  itemNo: 1,
  description: 'B rewrites A\'s line',
  uom: 'sqm',
  quantityWhole: 1,
  quantityMillionths: 0,
  rate: '100',
  expectedVersion: 1,
});

test("T-SEC-193 · Tenant isolation, project: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  const sub = ['boq', 'change-orders', 'drawings', 'takeoff', 'team'];
  await run(
    ['projects.projects'],
    [
      { label: 'GET /:id', method: 'GET', path: `${P}/${p}` },
      { label: 'POST /:id/state', method: 'POST', path: `${P}/${p}/state`, body: { state: 'handed_over' } },
      ...sub.map((s): Call => ({ label: `GET /:id/${s}`, method: 'GET', path: `${P}/${p}/${s}` })),
    ],
    [`${P}/${p}`, ...sub.map((s) => `${P}/${p}/${s}`)],
    sub.map((s) => `GET /:id/${s}`),
  );
});

test("T-SEC-194 · Tenant isolation, BOQ line: B cannot read, change or delete A's by id", async () => {
  const item = idOf(w.a, 'boqItem');
  const calls: Call[] = [];
  for (const [where, project] of [
    ["A's project", idOf(w.a, 'project')],
    ["B's own project", idOf(w.b, 'project')],
  ] as const) {
    calls.push({ label: `PATCH /boq/:item under ${where}`, method: 'PATCH', path: `${P}/${project}/boq/${item}`, body: boqBody() });
    calls.push({ label: `DELETE /boq/:item under ${where}`, method: 'DELETE', path: `${P}/${project}/boq/${item}` });
  }
  await run(['projects.boq_items'], calls);
});

test("T-SEC-195 · Tenant isolation, change order: B cannot read, change or delete A's by id", async () => {
  const co = idOf(w.a, 'changeOrder');
  const v = Number(valOf(w.a, 'changeOrderVersion'));
  const calls: Call[] = [];
  for (const [where, project] of [
    ["A's project", idOf(w.a, 'project')],
    ["B's own project", idOf(w.b, 'project')],
  ] as const) {
    calls.push({ label: `POST /change-orders/:id/submit under ${where}`, method: 'POST', path: `${P}/${project}/change-orders/${co}/submit`, body: { expectedVersion: v } });
    calls.push({
      label: `POST /change-orders/:id/decide under ${where}`,
      method: 'POST',
      path: `${P}/${project}/change-orders/${co}/decide`,
      body: { decision: 'approve', signedBy: 'B signs for A', expectedVersion: v },
    });
  }
  await run(['projects.change_orders'], calls);
});

test("T-SEC-196 · Tenant isolation, drawing: B cannot read, change or delete A's by id", async () => {
  const drawing = idOf(w.a, 'drawing');
  await run(
    ['projects.gfc_drawings'],
    [
      { label: "POST /drawings/:id/withdraw under A's project", method: 'POST', path: `${P}/${idOf(w.a, 'project')}/drawings/${drawing}/withdraw` },
      { label: "POST /drawings/:id/withdraw under B's own project", method: 'POST', path: `${P}/${idOf(w.b, 'project')}/drawings/${drawing}/withdraw` },
    ],
  );
});

test("T-SEC-197 · Tenant isolation, estimation item: B cannot read, change or delete A's by id", async () => {
  await run(
    ['projects.estimation_items'],
    [{ label: 'DELETE /estimation/items/:id', method: 'DELETE', path: `${P}/estimation/items/${idOf(w.a, 'estimationItem')}` }],
  );
});

test("T-SEC-198 · Tenant isolation, takeoff sheet: B cannot read, change or delete A's by id", async () => {
  const sheet = idOf(w.a, 'takeoffSheet');
  // the version A's sheet really holds, so each PUT below is refused for the tenancy the row names and not as a stale save
  const expectedVersion = Number(await db.value('SELECT version FROM projects.takeoff_sheets WHERE id = $1', [sheet]));
  const calls: Call[] = [];
  for (const [where, project] of [
    ["A's project", idOf(w.a, 'project')],
    ["B's own project", idOf(w.b, 'project')],
  ] as const) {
    calls.push({ label: `GET /takeoff/:sheet/summary under ${where}`, method: 'GET', path: `${P}/${project}/takeoff/${sheet}/summary` });
    calls.push({
      label: `PUT /takeoff/:sheet/items under ${where}`,
      method: 'PUT',
      path: `${P}/${project}/takeoff/${sheet}/items`,
      body: { items: [{ description: 'B overwrites A\'s sheet', uom: 'm', quantityWhole: 1, quantityMillionths: 0 }], expectedVersion },
    });
  }
  await run(['projects.takeoff_sheets', 'projects.takeoff_items'], calls, [`${P}/${idOf(w.a, 'project')}/takeoff/${sheet}/summary`]);
});

test("T-SEC-199 · Tenant isolation, lead: B cannot read, change or delete A's by id", async () => {
  const lead = idOf(w.a, 'lead');
  const bLead = idOf(w.b, 'lead');
  const base = `${P}/leads/${lead}`;
  await run(
    ['projects.leads', 'projects.lead_contacts', 'projects.lead_activities', 'projects.lead_handovers', 'projects.lead_merges'],
    [
      {
        label: 'PATCH /leads/:id',
        method: 'PATCH',
        path: base,
        body: { clientName: 'B renames A\'s prospect', stage: 'qualified', estimatedValue: '1', probabilityPct: 50, expectedVersion: 1 },
      },
      { label: 'POST convert', method: 'POST', path: `${base}/convert`, body: { projectId: idOf(w.b, 'project'), expectedVersion: 1 } },
      { label: "POST merge A's lead into B's", method: 'POST', path: `${P}/leads/${bLead}/merge`, body: { secondaryId: lead } },
      { label: "POST merge B's lead into A's", method: 'POST', path: `${base}/merge`, body: { secondaryId: bLead } },
      {
        label: 'POST handover',
        method: 'POST',
        path: `${base}/handover`,
        body: { code: 'ISO-B-H', name: 'B hands over A\'s lead', scopeConfirmed: true, commercialsConfirmed: true, loiReceived: false, expectedVersion: 1 },
      },
      { label: 'POST lost', method: 'POST', path: `${base}/lost`, body: { stage: 'rejected', reason: 'B loses A\'s lead', expectedVersion: 1 } },
      { label: 'POST contacts', method: 'POST', path: `${base}/contacts`, body: { name: 'B plants a contact' } },
      { label: 'POST activities', method: 'POST', path: `${base}/activities`, body: { kind: 'note', summary: 'B plants a note', occurredOn: todayIST() } },
      { label: 'GET merges', method: 'GET', path: `${base}/merges` },
      { label: 'GET contacts', method: 'GET', path: `${base}/contacts` },
      { label: 'GET activities', method: 'GET', path: `${base}/activities` },
      { label: 'GET duplicates', method: 'GET', path: `${base}/duplicates` },
      { label: 'DELETE /leads/:id', method: 'DELETE', path: base },
    ],
    [`${base}/merges`, `${base}/contacts`, `${base}/activities`, `${base}/duplicates`],
    [],
    [
      { id: 'CF-RG-32', statuses: { 'POST lost': 400 } },
      { id: SUBLIST_200, statuses: { 'GET merges': 200, 'GET contacts': 200, 'GET activities': 200 }, emptyLists: ['GET merges', 'GET contacts', 'GET activities'] },
    ],
  );
});

test("T-SEC-200 · Tenant isolation, lead contact: B cannot read, change or delete A's by id", async () => {
  await run(
    ['projects.lead_contacts'],
    [{ label: "DELETE /leads/:B-lead/contacts/:A-contact", method: 'DELETE', path: `${P}/leads/${idOf(w.b, 'lead')}/contacts/${idOf(w.a, 'leadContact')}` }],
  );
});

test("T-SEC-210 · Tenant isolation, project team: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.project_members'],
    [
      { label: "POST /projects/:A/team", method: 'POST', path: `${P}/${p}/team`, body: { principalId: idOf(w.b, 'procPrincipal'), designation: 'Intruder' } },
      { label: "DELETE /projects/:A/team/:A-principal", method: 'DELETE', path: `${P}/${p}/team/${idOf(w.a, 'procPrincipal')}` },
    ],
    [],
    [],
    { id: 'CF-RG-38', statuses: { 'POST /projects/:A/team': 409 } },
  );
});
