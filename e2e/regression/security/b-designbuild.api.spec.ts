import { test } from '../support/fixtures';
import { todayIST } from '../support/ids';
import { WORLD_MS, expectNotFound, expectNotFoundOrBug, expectOwnerReads, getWorld, idOf, probe, testCtx, type Call, type Quirk, type World, holdWorld, releaseWorld } from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-213 … 222: tenant isolation for the design-build resources. A list by
 * parent (`GET …/projects/:A`) may answer 404 or 200 with nothing of A's; every
 * write answers 404.
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

const DB = '/api/v1/design-build';

/** CF-RG-38: a create under a project B cannot see is answered 409 (the foreign-key violation, mapped by the generic handler) where the plan and the rest of the API answer 404. */
const PARENT_409 = 'CF-RG-38';
const parent409 = (...labels: string[]): Quirk => ({ id: PARENT_409, statuses: Object.fromEntries(labels.map((l) => [l, 409])) });

async function run(tables: readonly string[], calls: readonly Call[], reads: readonly string[] = [], quirk?: Quirk): Promise<void> {
  const ctx = testCtx();
  if (reads.length > 0) await expectOwnerReads(ctx, w, reads);
  const r = await probe(w, ctx, tables, calls);
  const labels = calls.map((c) => c.label);
  const lists = calls.filter((c) => c.method === 'GET').map((c) => c.label);
  if (quirk === undefined) expectNotFound(w, r, labels, lists);
  else await expectNotFoundOrBug(w, r, labels, quirk, lists);
}

test("T-SEC-213 · Tenant isolation, design brief: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  const brief = idOf(w.a, 'brief');
  await run(
    ['projects.client_briefs', 'projects.brief_rooms', 'projects.brief_statements'],
    [
      { label: 'GET /brief/projects/:A', method: 'GET', path: `${DB}/brief/projects/${p}` },
      { label: 'PUT /brief/projects/:A', method: 'PUT', path: `${DB}/brief/projects/${p}`, body: { expectedBriefId: null, expectedEditVersion: 0, engagementType: 'B rewrites the brief', scopeSummary: 'B' } },
      { label: 'POST /brief/:brief/status', method: 'POST', path: `${DB}/brief/${brief}/status`, body: { status: 'issued' } },
      { label: 'POST /brief/:brief/statements', method: 'POST', path: `${DB}/brief/${brief}/statements`, body: { kind: 'assumption', body: 'B plants a statement' } },
      { label: 'DELETE /brief/:brief/statements/:id', method: 'DELETE', path: `${DB}/brief/${brief}/statements/${idOf(w.a, 'statement')}` },
      { label: 'PUT /brief/:brief/rooms', method: 'PUT', path: `${DB}/brief/${brief}/rooms`, body: { roomName: 'B plants a room', areaSqft: 100 } },
      { label: 'DELETE /brief/:brief/rooms/:id', method: 'DELETE', path: `${DB}/brief/${brief}/rooms/${idOf(w.a, 'room')}` },
    ],
    [`${DB}/brief/projects/${p}`],
    parent409('PUT /brief/projects/:A'),
  );
});

test("T-SEC-214 · Tenant isolation, design deliverable: B cannot read, change or delete A's by id", async () => {
  const d = idOf(w.a, 'deliverable');
  await run(
    ['projects.design_deliverables', 'projects.design_reviews'],
    [
      { label: 'POST /deliverables/projects/:A', method: 'POST', path: `${DB}/deliverables/projects/${idOf(w.a, 'project')}`, body: { name: 'B plants a deliverable' } },
      { label: 'POST /deliverables/:id/submit', method: 'POST', path: `${DB}/deliverables/${d}/submit` },
      { label: 'POST /deliverables/:id/review', method: 'POST', path: `${DB}/deliverables/${d}/review`, body: { decision: 'approved', feedback: 'B approves A\'s board' } },
    ],
    [],
    parent409('POST /deliverables/projects/:A'),
  );
});

test("T-SEC-215 · Tenant isolation, room selection and substitution: B cannot read, change or delete A's by id", async () => {
  const s = idOf(w.a, 'selection');
  await run(
    ['projects.room_selections', 'projects.selection_substitutions'],
    [
      { label: 'POST /selections/projects/:A', method: 'POST', path: `${DB}/selections/projects/${idOf(w.a, 'project')}`, body: { itemName: 'B plants a selection' } },
      { label: 'POST /selections/:id/decide', method: 'POST', path: `${DB}/selections/${s}/decide`, body: { decision: 'approved' } },
      { label: 'POST /selections/:id/substitutions', method: 'POST', path: `${DB}/selections/${s}/substitutions`, body: { proposedSpec: 'B proposes a swap' } },
      { label: 'POST /substitutions/:id/decide', method: 'POST', path: `${DB}/substitutions/${idOf(w.a, 'substitution')}/decide`, body: { approve: true } },
    ],
    [],
    parent409('POST /selections/projects/:A'),
  );
});

test("T-SEC-216 · Tenant isolation, commercial agreement: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.commercial_agreements', 'projects.agreement_stages'],
    [
      { label: 'GET /agreement/projects/:A', method: 'GET', path: `${DB}/agreement/projects/${p}` },
      { label: 'PUT /agreement/projects/:A', method: 'PUT', path: `${DB}/agreement/projects/${p}`, body: { engagementType: 'B rewrites', contractValuePaise: '1' } },
      { label: 'PUT /agreement/projects/:A/stages', method: 'PUT', path: `${DB}/agreement/projects/${p}/stages`, body: { expectedStagesVersion: 1, stages: [{ name: 'B stage', shareBp: 10000 }] } },
      { label: 'POST /agreement/projects/:A/status', method: 'POST', path: `${DB}/agreement/projects/${p}/status`, body: { status: 'signed', signedOn: todayIST() } },
    ],
    [`${DB}/agreement/projects/${p}`],
    parent409('PUT /agreement/projects/:A'),
  );
});

test("T-SEC-217 · Tenant isolation, joinery: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.joinery_packages', 'projects.joinery_stages'],
    [
      { label: 'GET /joinery/projects/:A', method: 'GET', path: `${DB}/joinery/projects/${p}` },
      { label: 'POST /joinery/projects/:A', method: 'POST', path: `${DB}/joinery/projects/${p}`, body: { name: 'B plants a package' } },
      { label: 'POST /joinery/stages/:id/complete', method: 'POST', path: `${DB}/joinery/stages/${idOf(w.a, 'joineryStage')}/complete`, body: {} },
    ],
    [`${DB}/joinery/projects/${p}`],
    parent409('POST /joinery/projects/:A'),
  );
});

test("T-SEC-218 · Tenant isolation, milestone: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.delivery_milestones'],
    [
      { label: 'GET /milestones/projects/:A', method: 'GET', path: `${DB}/milestones/projects/${p}` },
      { label: 'POST /milestones/projects/:A', method: 'POST', path: `${DB}/milestones/projects/${p}`, body: { name: 'B plants a milestone', plannedStart: todayIST(), plannedFinish: todayIST() } },
      { label: 'POST /milestones/:id/progress', method: 'POST', path: `${DB}/milestones/${idOf(w.a, 'milestone')}/progress`, body: { status: 'in_progress', actualStart: todayIST() } },
    ],
    [`${DB}/milestones/projects/${p}`],
    { id: 'CF-RG-39', statuses: { 'POST /milestones/projects/:A': 500 } },
  );
});

test("T-SEC-219 · Tenant isolation, handover: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.handover_items', 'projects.handover_records'],
    [
      { label: 'GET /handover/projects/:A/items', method: 'GET', path: `${DB}/handover/projects/${p}` },
      { label: 'POST /handover/projects/:A/items', method: 'POST', path: `${DB}/handover/projects/${p}/items`, body: { kind: 'snag', description: 'B plants a snag', severity: 'minor' } },
      { label: 'POST /handover/projects/:A/issue', method: 'POST', path: `${DB}/handover/projects/${p}/issue`, body: { notes: 'B issues A\'s handover' } },
      { label: 'POST /handover/items/:id/rectify', method: 'POST', path: `${DB}/handover/items/${idOf(w.a, 'handoverItem')}/rectify`, body: { afterPhotoUrl: 'https://photos.example/after.jpg' } },
    ],
    [`${DB}/handover/projects/${p}`],
    parent409('POST /handover/projects/:A/items', 'POST /handover/projects/:A/issue'),
  );
});

test("T-SEC-220 · Tenant isolation, warranty: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.warranty_cases'],
    [
      { label: 'GET /warranty/projects/:A', method: 'GET', path: `${DB}/warranty/projects/${p}` },
      { label: 'POST /warranty/projects/:A', method: 'POST', path: `${DB}/warranty/projects/${p}`, body: { title: 'B plants a claim' } },
      { label: 'POST /warranty/:case/decide', method: 'POST', path: `${DB}/warranty/${idOf(w.a, 'warranty')}/decide`, body: { status: 'in_progress' } },
    ],
    [`${DB}/warranty/projects/${p}`],
    parent409('POST /warranty/projects/:A'),
  );
});

test("T-SEC-221 · Tenant isolation, timesheet and client action: B cannot read, change or delete A's by id", async () => {
  const p = idOf(w.a, 'project');
  await run(
    ['projects.design_timesheets', 'projects.client_decisions'],
    [
      { label: 'GET /timesheets/projects/:A', method: 'GET', path: `${DB}/timesheets/projects/${p}` },
      { label: 'POST /timesheets/projects/:A', method: 'POST', path: `${DB}/timesheets/projects/${p}`, body: { workDate: todayIST(), minutes: 30 } },
      { label: 'GET /client-actions/projects/:A', method: 'GET', path: `${DB}/client-actions/projects/${p}` },
      {
        label: 'POST /client-actions/projects/:A',
        method: 'POST',
        path: `${DB}/client-actions/projects/${p}`,
        body: { subjectKind: 'deliverable', subjectId: idOf(w.a, 'deliverable'), decision: 'approved', channel: 'email', decidedOn: todayIST() },
      },
    ],
    [`${DB}/timesheets/projects/${p}`, `${DB}/client-actions/projects/${p}`],
    parent409('POST /timesheets/projects/:A', 'POST /client-actions/projects/:A'),
  );
});

test("T-SEC-222 · Tenant isolation, procurement plan: B cannot read, change or delete A's by id", async () => {
  const path = `${DB}/procurement-plan/projects/${idOf(w.a, 'project')}`;
  await run(['procurement.purchase_orders'], [{ label: 'GET /procurement-plan/projects/:A', method: 'GET', path }], [path]);
});
