import { api } from '../support/api';
import { activeChainId, db } from '../support/db';
import { attachSignedApproval } from '../support/evidence';
import { todayIST } from '../support/ids';
import { expectAudited } from './_helpers-d-audit';
import {
  RS,
  boqLine,
  colsHash,
  countWhere,
  makeBoqLine,
  makeChangeOrder,
  makeLead,
  makeProject,
  markerCount,
  principalId,
  rowHash,
  setHash,
  test,
  uploadDoc,
  uploadObject,
  type Dsec,
  type Obj,
} from './_helpers-d';

/**
 * T-SEC-380 … 419: the audit trail of the project, lead, BOQ, variation, drawing, estimation, take-off, team, task,
 * document, approval-chain and site-operations actions. See `_helpers-d-audit.ts`. Every row is `bug:RPT-E-3`: nothing
 * but an approval or a decline writes the trail today.
 */

const bodyId = (res: { body: Obj }): string => String(res.body['id']);

/** The one id of a table's row selected by a column. */
const idWhere = (table: string, column: string, value: string) => async (): Promise<string> =>
  String(await db.value(`SELECT id::text FROM ${table} WHERE ${column} = $1`, [value]));

test('T-SEC-380 · Audit: project created (POST /api/v1/projects)', { tag: ['@bug'] }, async ({ d }) => {
  const code = d.code('PRJ', 32);
  const name = d.name('Whitefield clinic fit-out');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/projects',
    body: { code, name, clientName: 'Anuvanshik Lifesciences Private Limited', originalValue: RS(5_000_000) },
    entityType: 'project',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('projects.projects', d.tenant.id, code),
    effectAfter: '1',
    before: null,
    after: [code, RS(5_000_000)],
  });
});

test('T-SEC-381 · Audit: lead created (POST /api/v1/projects/leads)', { tag: ['@bug'] }, async ({ d }) => {
  const clientName = d.name('Anuvanshik Lifesciences');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/projects/leads',
    body: { clientName, stage: 'lead', estimatedValue: RS(2_500_000), probabilityPct: 40 },
    entityType: 'lead',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('projects.leads', d.tenant.id, clientName),
    effectAfter: '1',
    before: null,
    after: [clientName, RS(2_500_000)],
  });
});

test('T-SEC-382 · Audit: lead edited (PATCH /api/v1/projects/leads/:leadId)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/projects/leads/${lead.id}`,
    body: { clientName: String(lead['clientName']), stage: 'qualified', estimatedValue: RS(3_000_000), probabilityPct: 50, expectedVersion: lead.version },
    entityType: 'lead',
    verb: 'edited',
    entityId: lead.id,
    effect: () => rowHash('projects.leads', lead.id),
    before: ['lead', RS(2_500_000)],
    after: ['qualified', RS(3_000_000)],
  });
});

test('T-SEC-383 · Audit: lead converted (POST /api/v1/projects/leads/:leadId/convert)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'negotiation', 'proc');
  const project = await makeProject(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${lead.id}/convert`,
    body: { projectId: project.id, expectedVersion: lead.version },
    entityType: 'lead',
    verb: 'converted',
    entityId: lead.id,
    effect: async () => `${await rowHash('projects.leads', lead.id)}|${await rowHash('projects.projects', project.id)}`,
    after: [project.id],
  });
});

test('T-SEC-384 · Audit: leads merged (POST /api/v1/projects/leads/:leadId/merge)', { tag: ['@bug'] }, async ({ d }) => {
  const primary = await makeLead(d, 'lead', 'proc');
  const secondary = await makeLead(d, 'lead', 'proc');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${primary.id}/merge`,
    body: { secondaryId: secondary.id },
    entityType: 'lead',
    verb: 'merged',
    entityId: primary.id,
    effect: async () => `${await countWhere('projects.lead_merges', 'primary_id', primary.id)}|${await rowHash('projects.leads', secondary.id)}|${await rowHash('projects.leads', primary.id)}`,
    after: [secondary.id],
  });
});

test('T-SEC-385 · Audit: lead handed over (POST /api/v1/projects/leads/:leadId/handover)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'negotiation', 'proc');
  const code = d.code('PRJ', 32);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${lead.id}/handover`,
    body: {
      code,
      name: d.name('Handed-over project'),
      originalValue: RS(2_500_000),
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: true,
      loiDate: todayIST(),
      expectedVersion: lead.version,
    },
    entityType: 'lead',
    verb: 'handed_over',
    entityId: lead.id,
    effect: async () => `${await countWhere('projects.lead_handovers', 'lead_id', lead.id)}|${await markerCount('projects.projects', d.tenant.id, code)}`,
    after: [code],
  });
});

test('T-SEC-386 · Audit: lead deleted (DELETE /api/v1/projects/leads/:leadId)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/projects/leads/${lead.id}`,
    entityType: 'lead',
    verb: 'deleted',
    entityId: lead.id,
    effect: () => rowHash('projects.leads', lead.id),
    effectAfter: 'absent',
    before: [String(lead['clientName'])],
    after: null,
  });
});

test('T-SEC-387 · Audit: lead contact added (POST /api/v1/projects/leads/:leadId/contacts)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${lead.id}/contacts`,
    body: { name: 'Lalit Bhandari', designation: 'Facilities manager', isPrimary: true },
    entityType: 'lead_contact',
    verb: 'added',
    entityId: idWhere('projects.lead_contacts', 'lead_id', lead.id),
    effect: () => countWhere('projects.lead_contacts', 'lead_id', lead.id),
    effectAfter: '1',
    before: null,
    after: ['Lalit Bhandari'],
  });
});

test('T-SEC-388 · Audit: lead contact removed (DELETE /api/v1/projects/leads/:leadId/contacts/:contactId)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  await d.must('proc', 'POST', `/api/v1/projects/leads/${lead.id}/contacts`, { name: 'Lalit Bhandari', designation: 'Facilities manager' }, [200, 201], 'add contact');
  const contactId = String(await db.value('SELECT id::text FROM projects.lead_contacts WHERE lead_id = $1', [lead.id]));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/projects/leads/${lead.id}/contacts/${contactId}`,
    entityType: 'lead_contact',
    verb: 'removed',
    entityId: contactId,
    effect: () => rowHash('projects.lead_contacts', contactId),
    effectAfter: 'absent',
    before: ['Lalit Bhandari'],
    after: null,
  });
});

test('T-SEC-389 · Audit: lead activity logged (POST /api/v1/projects/leads/:leadId/activities)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  const summary = d.name('Walked the floor plate with the architect');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${lead.id}/activities`,
    body: { kind: 'call', summary, occurredOn: todayIST() },
    entityType: 'lead_activity',
    verb: 'logged',
    entityId: idWhere('projects.lead_activities', 'lead_id', lead.id),
    effect: () => countWhere('projects.lead_activities', 'lead_id', lead.id),
    effectAfter: '1',
    before: null,
    after: [summary],
  });
});

test('T-SEC-390 · Audit: lead marked lost (POST /api/v1/projects/leads/:leadId/lost)', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await makeLead(d, 'lead', 'proc');
  const reason = 'Awarded to a bidder with an existing framework agreement.';
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/leads/${lead.id}/lost`,
    body: { stage: 'rejected', reason, expectedVersion: lead.version },
    entityType: 'lead',
    verb: 'lost',
    entityId: lead.id,
    effect: () => colsHash('projects.leads', lead.id, ['stage', 'lost_reason', 'version']),
    after: ['rejected', reason],
  });
});

test('T-SEC-391 · Audit: project state changed (POST /api/v1/projects/:projectId/state)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/state`,
    body: { state: 'closed' },
    entityType: 'project',
    verb: 'state_changed',
    entityId: project.id,
    effect: () => colsHash('projects.projects', project.id, ['state', 'version']),
    before: ['in_progress'],
    after: ['closed'],
  });
});

test('T-SEC-392 · Audit: BOQ line added (POST /api/v1/projects/:projectId/boq)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('False ceiling');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/boq`,
    body: { lines: [boqLine(1, description)] },
    entityType: 'boq_item',
    verb: 'added',
    entityId: async () => String(await db.value('SELECT id::text FROM projects.boq_items WHERE project_id = $1 AND description = $2', [project.id, description])),
    effect: () => markerCount('projects.boq_items', d.tenant.id, description),
    effectAfter: '1',
    before: null,
    after: [description, RS(120)],
  });
});

test('T-SEC-393 · Audit: BOQ line edited (PATCH /api/v1/projects/:projectId/boq/:itemId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const line = await makeBoqLine(d, project.id);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/projects/${project.id}/boq/${line.id}`,
    body: { ...boqLine(1, line.description), quantityWhole: 250, expectedVersion: line.version },
    entityType: 'boq_item',
    verb: 'edited',
    entityId: line.id,
    effect: () => colsHash('projects.boq_items', line.id, ['quantity_micros', 'version']),
    before: [line.description],
    after: [line.description],
  });
});

test('T-SEC-394 · Audit: BOQ line deleted (DELETE /api/v1/projects/:projectId/boq/:itemId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const line = await makeBoqLine(d, project.id);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/projects/${project.id}/boq/${line.id}`,
    entityType: 'boq_item',
    verb: 'deleted',
    entityId: line.id,
    effect: () => rowHash('projects.boq_items', line.id),
    effectAfter: 'absent',
    before: [line.description],
    after: null,
  });
});

test('T-SEC-395 · Audit: variation raised (POST /api/v1/projects/:projectId/change-orders)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const number = d.code('CO', 30);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/change-orders`,
    body: { projectId: project.id, number, title: 'Additional scope, partitions', costImpact: RS(120_000) },
    entityType: 'change_order',
    verb: 'raised',
    entityId: bodyId,
    effect: () => markerCount('projects.change_orders', d.tenant.id, number),
    effectAfter: '1',
    before: null,
    after: [number, RS(120_000)],
  });
});

test('T-SEC-396 · Audit: variation submitted (POST /api/v1/projects/:projectId/change-orders/:changeOrderId/submit)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const co = await makeChangeOrder(d, project.id, false);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`,
    body: { expectedVersion: co.version },
    entityType: 'change_order',
    verb: 'submitted',
    entityId: co.id,
    effect: () => colsHash('projects.change_orders', co.id, ['state', 'version', 'review_round']),
    before: ['draft'],
    after: ['pending_review'],
  });
});

test('T-SEC-397 · Audit: variation decided for client (POST /api/v1/projects/:projectId/change-orders/:changeOrderId/decide)', { tag: ['@bug'] }, async ({ d }) => {
  // Plan role: none (nobody holds the signature). Since RPT-C-28's fix the route answers to `record_client_decision`, a
  // director's by default, so the director is the caller whose decision is audited.
  const project = await makeProject(d);
  const co = await makeChangeOrder(d, project.id, true);
  // the client's signed approval, attached by site, which an approval recorded by staff names (RPT-C-28)
  const evidenceDocumentId = await attachSignedApproval(api(d.cred('site')), { id: co.id, projectId: project.id });
  await expectAudited(d, {
    as: d.cred('director'),
    // this route's trail came with RPT-C-28's fix (`variation-decision-audit.ts`), ahead of RPT-E-3's general one
    bugs: [],
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/change-orders/${co.id}/decide`,
    body: { decision: 'approve', signedBy: 'Client MD', expectedVersion: co.version, evidenceDocumentId },
    entityType: 'change_order',
    verb: 'decided',
    entityId: co.id,
    effect: () => colsHash('projects.change_orders', co.id, ['state', 'decided_by', 'decided_at', 'version']),
    before: ['pending_client'],
    after: ['client_approved', 'Client MD', evidenceDocumentId],
  });
});

test('T-SEC-398 · Audit: drawing issued (POST /api/v1/projects/:projectId/drawings)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const drawingNo = d.code('DWG', 40);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/drawings`,
    body: { projectId: project.id, drawingNo, title: 'Reflected ceiling plan, level 3', category: 'interior', revision: 'R0' },
    entityType: 'drawing',
    verb: 'issued',
    entityId: bodyId,
    effect: () => markerCount('projects.gfc_drawings', d.tenant.id, drawingNo),
    effectAfter: '1',
    before: null,
    after: [drawingNo, 'R0'],
  });
});

test('T-SEC-399 · Audit: drawing withdrawn (POST /api/v1/projects/:projectId/drawings/:drawingId/withdraw)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const drawingNo = d.code('DWG', 40);
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/drawings`, { projectId: project.id, drawingNo, title: 'Reflected ceiling plan, level 3', category: 'interior', revision: 'R0' }, [200, 201], 'issue drawing');
  const drawingId = String(await db.value('SELECT id::text FROM projects.gfc_drawings WHERE project_id = $1 AND drawing_no = $2', [project.id, drawingNo]));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/drawings/${drawingId}/withdraw`,
    entityType: 'drawing',
    verb: 'withdrawn',
    entityId: drawingId,
    effect: () => colsHash('projects.gfc_drawings', drawingId, ['status']),
    after: ['withdrawn'],
  });
});

const estimationBody = (itemName: string): Obj => ({ itemName, trade: 'Ceilings', uom: 'sqft', materialCost: RS(60), labourCost: RS(25), equipmentCost: RS(5), overheadBp: 1000, marginBp: 1500 });

test('T-SEC-400 · Audit: estimation item added (POST /api/v1/projects/estimation/items)', { tag: ['@bug'] }, async ({ d }) => {
  const itemName = d.name('Gypsum false ceiling');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/projects/estimation/items',
    body: estimationBody(itemName),
    entityType: 'estimation_item',
    verb: 'added',
    entityId: bodyId,
    effect: () => markerCount('projects.estimation_items', d.tenant.id, itemName),
    effectAfter: '1',
    before: null,
    after: [itemName, RS(60)],
  });
});

test('T-SEC-401 · Audit: estimation item deleted (DELETE /api/v1/projects/estimation/items/:itemId)', { tag: ['@bug'] }, async ({ d }) => {
  const itemName = d.name('Gypsum false ceiling');
  await d.must('proc', 'POST', '/api/v1/projects/estimation/items', estimationBody(itemName), 201, 'add estimation item');
  const itemId = String(await db.value('SELECT id::text FROM projects.estimation_items WHERE tenant_id = $1 AND item_name = $2', [d.tenant.id, itemName]));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/projects/estimation/items/${itemId}`,
    entityType: 'estimation_item',
    verb: 'deleted',
    entityId: itemId,
    effect: () => rowHash('projects.estimation_items', itemId),
    effectAfter: 'absent',
    before: [itemName],
    after: null,
  });
});

async function takeoffSheet(d: Dsec, projectId: string): Promise<{ id: string; title: string }> {
  const title = d.name('Level 3 plan');
  await d.must('proc', 'POST', `/api/v1/projects/${projectId}/takeoff`, { projectId, title, floorName: 'Level 3' }, [200, 201], 'open take-off sheet');
  return { id: String(await db.value('SELECT id::text FROM projects.takeoff_sheets WHERE project_id = $1 AND title = $2', [projectId, title])), title };
}

test('T-SEC-402 · Audit: takeoff sheet created (POST /api/v1/projects/:projectId/takeoff)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const title = d.name('Level 3 plan');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/takeoff`,
    body: { projectId: project.id, title, floorName: 'Level 3' },
    entityType: 'takeoff_sheet',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('projects.takeoff_sheets', d.tenant.id, title),
    effectAfter: '1',
    before: null,
    after: [title],
  });
});

test('T-SEC-403 · Audit: takeoff items saved (PUT /api/v1/projects/:projectId/takeoff/:sheetId/items)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const sheet = await takeoffSheet(d, project.id);
  const expectedVersion = Number(await db.value('SELECT version FROM projects.takeoff_sheets WHERE id = $1', [sheet.id]));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/projects/${project.id}/takeoff/${sheet.id}/items`,
    body: { items: [{ description: 'False ceiling, gypsum', uom: 'sqft', quantityWhole: 1250, quantityMillionths: 500_000, wastageBp: 500, costRate: RS(118), clientRate: RS(145) }], expectedVersion },
    entityType: 'takeoff_sheet',
    verb: 'items_saved',
    entityId: sheet.id,
    effect: () => setHash('projects.takeoff_items', 'sheet_id', sheet.id),
    after: ['False ceiling, gypsum', RS(118), RS(145)],
  });
});

/** One login's rows on one project's team, which the team rows below change. */
const memberRows = async (projectId: string, principal: string): Promise<string> =>
  String(await db.value('SELECT count(*)::int FROM projects.project_members WHERE project_id = $1 AND principal_id = $2', [projectId, principal]));

test('T-SEC-404 · Audit: team member added (POST /api/v1/projects/:projectId/team)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const member = await principalId(d, 'engineer');
  // the helper puts the scoped logins on its project (ADR-0018): this row adds one who is not on it yet
  await d.must('admin', 'DELETE', `/api/v1/projects/${project.id}/team/${member}`, undefined, [200, 204], 'take the engineer off first');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/projects/${project.id}/team`,
    body: { principalId: member, designation: 'Site engineer' },
    entityType: 'project_member',
    verb: 'added',
    entityId: member,
    effect: () => memberRows(project.id, member),
    effectAfter: '1',
    before: null,
    after: [member, 'Site engineer'],
  });
});

test('T-SEC-405 · Audit: team member removed (DELETE /api/v1/projects/:projectId/team/:principalId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const member = await principalId(d, 'engineer');
  await d.must('admin', 'POST', `/api/v1/projects/${project.id}/team`, { principalId: member, designation: 'Site engineer' }, [200, 201, 204], 'add team member');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/projects/${project.id}/team/${member}`,
    entityType: 'project_member',
    verb: 'removed',
    entityId: member,
    effect: () => memberRows(project.id, member),
    effectAfter: '0',
    before: [member],
    after: null,
  });
});

async function makeTask(d: Dsec): Promise<{ id: string; title: string; version: number; assignedTo: string }> {
  const title = d.name('Collect the glazing samples');
  const assignedTo = await principalId(d, 'proc');
  await d.must('proc', 'POST', '/api/v1/workflow/tasks', { title, assignedTo, priority: 'medium', dueDate: todayIST() }, 201, 'create task');
  const row = await db.one('SELECT id::text AS id, version FROM workflow.tasks WHERE tenant_id = $1 AND title = $2', [d.tenant.id, title]);
  return { id: String(row['id']), title, version: Number(row['version']), assignedTo };
}

test('T-SEC-406 · Audit: task created (POST /api/v1/workflow/tasks)', { tag: ['@bug'] }, async ({ d }) => {
  const title = d.name('Collect the glazing samples');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/workflow/tasks',
    body: { title, assignedTo: await principalId(d, 'proc'), priority: 'medium', dueDate: todayIST() },
    entityType: 'task',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('workflow.tasks', d.tenant.id, title),
    effectAfter: '1',
    before: null,
    after: [title],
  });
});

test('T-SEC-407 · Audit: task edited (PATCH /api/v1/workflow/tasks/:taskId)', { tag: ['@bug'] }, async ({ d }) => {
  const task = await makeTask(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/workflow/tasks/${task.id}`,
    body: { title: `${task.title} (revised)`, assignedTo: task.assignedTo, priority: 'high', status: 'in_progress', expectedVersion: task.version },
    entityType: 'task',
    verb: 'edited',
    entityId: task.id,
    effect: () => rowHash('workflow.tasks', task.id),
    before: [task.title],
    after: [`${task.title} (revised)`],
  });
});

test('T-SEC-408 · Audit: task deleted (DELETE /api/v1/workflow/tasks/:taskId)', { tag: ['@bug'] }, async ({ d }) => {
  const task = await makeTask(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/workflow/tasks/${task.id}`,
    entityType: 'task',
    verb: 'deleted',
    entityId: task.id,
    effect: () => rowHash('workflow.tasks', task.id),
    effectAfter: 'absent',
    before: [task.title],
    after: null,
  });
});

test('T-SEC-409 · Audit: document registered (POST /api/v1/workflow/documents)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const object = await uploadObject(d, 'accountant');
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/workflow/documents',
    body: { objectKey: object.objectKey, entityType: 'project', entityId: project.id, fileName: object.fileName, projectId: project.id },
    entityType: 'document',
    verb: 'registered',
    entityId: bodyId,
    // the document is filed under `documents/`, with the uuid of the upload's staged key `uploads/` (RPT-C-31)
    effect: () => countWhere('workflow.documents', 'object_key', object.objectKey.replace('/uploads/', '/documents/')),
    effectAfter: '1',
    before: null,
    after: [object.fileName],
  });
});

test('T-SEC-410 · Audit: document deleted (DELETE /api/v1/workflow/documents/:documentId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const doc = await uploadDoc(d, { entityType: 'project', entityId: project.id, projectId: project.id });
  await expectAudited(d, {
    as: d.cred('docDeleter'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/workflow/documents/${doc.id}`,
    entityType: 'document',
    verb: 'deleted',
    entityId: doc.id,
    effect: () => rowHash('workflow.documents', doc.id),
    effectAfter: 'absent',
    before: [doc.fileName],
    after: null,
  });
});

test('T-SEC-411 · Audit: approval chain replaced (PUT /api/v1/workflow/chains/:entityType)', { tag: ['@bug'] }, async ({ d }) => {
  // the BOQ chain, so the purchase-order chain the other rows run through stays as it is
  const name = d.name('BOQ approval');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/workflow/chains/boq_schedule',
    body: { name, stages: [{ name: 'Draft', sequence: 1, approverRole: 'finance', minApprovals: 1 }], expectedChainId: await activeChainId(d.tenant.id, 'boq_schedule') },
    entityType: 'approval_chain',
    verb: 'replaced',
    entityId: 'boq_schedule',
    effect: async () => String(await db.value(`SELECT coalesce(string_agg(name, '|'), '') FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = 'boq_schedule' AND is_active`, [d.tenant.id])),
    effectAfter: name,
    after: [name, 'finance'],
  });
});

test('T-SEC-412 · Audit: daily report recorded (POST /api/v1/siteops/daily-reports)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  const notes = d.name('Ceiling grid complete on level 3');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/siteops/daily-reports',
    body: { projectId: project.id, reportDate: todayIST(), notes, manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 12 }] },
    entityType: 'daily_report',
    verb: 'recorded',
    entityId: bodyId,
    effect: () => countWhere('siteops.daily_reports', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [notes],
  });
});

test('T-SEC-413 · Audit: imprest requested (POST /api/v1/siteops/imprest)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/siteops/imprest',
    body: { projectId: project.id, purpose, amountRequested: RS(10_000) },
    entityType: 'imprest_request',
    verb: 'requested',
    entityId: bodyId,
    effect: () => countWhere('siteops.imprest_requests', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [purpose, RS(10_000)],
  });
});

async function requestImprest(d: Dsec): Promise<{ id: string; version: number }> {
  const purpose = d.name('Cash for sundry site expenses');
  await d.must('site', 'POST', '/api/v1/siteops/imprest', { projectId: (await makeProject(d)).id, purpose, amountRequested: RS(10_000) }, [200, 201], 'request imprest');
  const row = await db.one('SELECT id::text AS id, version FROM siteops.imprest_requests WHERE tenant_id = $1 AND purpose = $2', [d.tenant.id, purpose]);
  return { id: String(row['id']), version: Number(row['version']) };
}

test('T-SEC-414 · Audit: imprest sanctioned (POST /api/v1/siteops/imprest/:imprestId/sanction)', { tag: ['@bug'] }, async ({ d }) => {
  const imprest = await requestImprest(d);
  await expectAudited(d, {
    as: d.cred('finance'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/siteops/imprest/${imprest.id}/sanction`,
    body: { amountSanctioned: RS(10_000), expectedVersion: imprest.version },
    // a decision of its chain since J-12, so the engine's one row, in its words, as an order's approval: the figure beside the stage
    entityType: 'site_imprest',
    verb: 'approved',
    entityId: imprest.id,
    effect: () => colsHash('siteops.imprest_requests', imprest.id, ['amount_sanctioned', 'sanctioned_by', 'status', 'version']),
    before: ['Pending Approval'],
    after: [RS(10_000)],
    bugs: [],
  });
});

test('T-SEC-415 · Audit: imprest reconciled (POST /api/v1/siteops/imprest/:imprestId/reconcile)', { tag: ['@bug'] }, async ({ d }) => {
  const imprest = await requestImprest(d);
  await d.must('finance', 'POST', `/api/v1/siteops/imprest/${imprest.id}/sanction`, { amountSanctioned: RS(10_000), expectedVersion: imprest.version }, [200, 201], 'sanction imprest');
  const version = Number(await db.value('SELECT version FROM siteops.imprest_requests WHERE id = $1', [imprest.id]));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/siteops/imprest/${imprest.id}/reconcile`,
    body: { amountReconciled: RS(9_500), expectedVersion: version },
    entityType: 'imprest_request',
    verb: 'reconciled',
    entityId: imprest.id,
    effect: () => colsHash('siteops.imprest_requests', imprest.id, ['amount_reconciled', 'reconciled_by', 'status', 'version']),
    before: ['sanctioned'],
    after: [RS(9_500)],
  });
});

test('T-SEC-416 · Audit: measurement recorded (POST /api/v1/siteops/measurements)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Partition wall, level 3');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/siteops/measurements',
    body: { projectId: project.id, description, uom: 'sqft', quantityWhole: 480, quantityMillionths: 0, signedByClient: 'Client site representative', measuredOn: todayIST() },
    entityType: 'measurement',
    verb: 'recorded',
    entityId: bodyId,
    effect: () => countWhere('siteops.measurement_records', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [description],
  });
});

test('T-SEC-417 · Audit: recce recorded (POST /api/v1/siteops/recces)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const observations = d.name('Slab to slab height 3.2 m');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/siteops/recces',
    body: { projectId: project.id, recceOn: todayIST(), clientPresent: true, siteCondition: 'bare_shell', observations },
    entityType: 'recce',
    verb: 'recorded',
    entityId: bodyId,
    effect: () => countWhere('siteops.site_recces', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [observations],
  });
});

test('T-SEC-418 · Audit: site issue raised (POST /api/v1/siteops/issues)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const title = d.name('Glazing panel delivered cracked');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/siteops/issues',
    body: { projectId: project.id, title, severity: 'major' },
    entityType: 'site_issue',
    verb: 'raised',
    entityId: bodyId,
    effect: () => countWhere('siteops.site_issues', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [title],
  });
});

test('T-SEC-419 · Audit: site issue resolved (POST /api/v1/siteops/issues/:issueId/resolve)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const title = d.name('Glazing panel delivered cracked');
  await d.must('manager', 'POST', '/api/v1/siteops/issues', { projectId: project.id, title, severity: 'major' }, [200, 201], 'raise issue');
  const issueId = String(await db.value('SELECT id::text FROM siteops.site_issues WHERE tenant_id = $1 AND title = $2', [d.tenant.id, title]));
  const resolution = 'Panel replaced by the glazing vendor.';
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/siteops/issues/${issueId}/resolve`,
    body: { resolution },
    entityType: 'site_issue',
    verb: 'resolved',
    entityId: issueId,
    effect: () => rowHash('siteops.site_issues', issueId),
    after: [resolution],
  });
});

