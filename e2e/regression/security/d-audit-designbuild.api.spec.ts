import { briefRead, db, stagesVersion } from '../support/db';
import { isoDate, todayIST } from '../support/ids';
import { expectAudited } from './_helpers-d-audit';
import { RS, colsHash, countWhere, makeProject, rowHash, setHash, test, type Dsec, type Obj } from './_helpers-d';

/**
 * T-SEC-445 … 471: the audit trail of the eleven design-build workflows (all switched on in the worker's tenant). See
 * `_helpers-d-audit.ts`. Every row is `bug:RPT-E-3`. Procurement performs the design-build actions and the project
 * manager the delivery, handover and warranty ones, as the plan names them.
 */

const bodyId = (res: { body: Obj }): string => String(res.body['id']);
const text = async (sql: string, params: readonly unknown[]): Promise<string> => String(await db.value(sql, params));
const DB = '/api/v1/design-build';

/** A project with a client brief. */
async function withBrief(d: Dsec): Promise<{ projectId: string; briefId: string }> {
  const project = await makeProject(d);
  await d.must('proc', 'PUT', `${DB}/brief/projects/${project.id}`, { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary: d.name('Two floors, phased handover') }, [200, 201], 'save the brief');
  return { projectId: project.id, briefId: await text('SELECT id::text FROM projects.client_briefs WHERE project_id = $1', [project.id]) };
}

async function withDeliverable(d: Dsec, submit: boolean): Promise<{ projectId: string; deliverableId: string; name: string }> {
  const project = await makeProject(d);
  const name = d.name('Concept layout, level 3');
  await d.must('proc', 'POST', `${DB}/deliverables/projects/${project.id}`, { name, stage: 'concept' }, [200, 201], 'add a deliverable');
  const deliverableId = await text('SELECT id::text FROM projects.design_deliverables WHERE project_id = $1 AND name = $2', [project.id, name]);
  if (submit) await d.must('proc', 'POST', `${DB}/deliverables/${deliverableId}/submit`, undefined, [200, 201, 204], 'submit the deliverable');
  return { projectId: project.id, deliverableId, name };
}

async function withSelection(d: Dsec, approved: boolean): Promise<{ projectId: string; selectionId: string; itemName: string }> {
  const project = await makeProject(d);
  const itemName = d.name('Workstation, 1500 mm');
  await d.must('proc', 'POST', `${DB}/selections/projects/${project.id}`, { itemName, roomLabel: 'Open plan', unitPricePaise: RS(42_800), quantity: 20 }, [200, 201], 'add a selection');
  const selectionId = await text('SELECT id::text FROM projects.room_selections WHERE project_id = $1 AND item_name = $2', [project.id, itemName]);
  if (approved) await d.must('proc', 'POST', `${DB}/selections/${selectionId}/decide`, { decision: 'approved', note: 'Frozen for ordering' }, [200, 201], 'approve the selection');
  return { projectId: project.id, selectionId, itemName };
}

const STAGES = [
  { name: 'On signing', trigger: 'Agreement signed by both parties', shareBp: 3000 },
  { name: 'GFC drawings issued', trigger: 'Drawings released for construction', shareBp: 4000 },
  { name: 'Snag closure', trigger: 'Snag list signed off', shareBp: 3000 },
];

async function draftAgreement(d: Dsec, withStages: boolean): Promise<{ projectId: string; agreementId: string }> {
  const project = await makeProject(d);
  await d.must('proc', 'PUT', `${DB}/agreement/projects/${project.id}`, { engagementType: 'Design and build', contractValuePaise: RS(3_000_000), notes: d.name('Rates held for ninety days') }, [200, 201], 'save the agreement');
  if (withStages) await d.must('proc', 'PUT', `${DB}/agreement/projects/${project.id}/stages`, { expectedStagesVersion: await stagesVersion(project.id), stages: STAGES }, [200, 201], 'save the stages');
  return { projectId: project.id, agreementId: await text('SELECT id::text FROM projects.commercial_agreements WHERE project_id = $1', [project.id]) };
}

test('T-SEC-445 · Audit: brief saved (PUT /api/v1/design-build/brief/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const scopeSummary = d.name('Two floors, phased handover');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `${DB}/brief/projects/${project.id}`,
    body: { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary },
    entityType: 'client_brief',
    verb: 'saved',
    entityId: bodyId,
    effect: () => countWhere('projects.client_briefs', 'project_id', project.id),
    effectAfter: '1',
    after: [scopeSummary],
  });
});

test('T-SEC-446 · Audit: brief status changed (POST /api/v1/design-build/brief/:briefId/status)', { tag: ['@bug'] }, async ({ d }) => {
  const { briefId } = await withBrief(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/brief/${briefId}/status`,
    body: { status: 'issued' },
    entityType: 'client_brief',
    verb: 'status_changed',
    entityId: briefId,
    effect: () => colsHash('projects.client_briefs', briefId, ['status', 'acknowledged_at']),
    before: ['draft'],
    after: ['issued'],
  });
});

test('T-SEC-447 · Audit: brief statement added (POST /api/v1/design-build/brief/:briefId/statements)', { tag: ['@bug'] }, async ({ d }) => {
  const { briefId } = await withBrief(d);
  const body = d.name('Client supplies the workstation chairs');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/brief/${briefId}/statements`,
    body: { kind: 'client_supplied', body },
    entityType: 'brief_statement',
    verb: 'added',
    entityId: () => text('SELECT id::text FROM projects.brief_statements WHERE brief_id = $1 AND body = $2', [briefId, body]),
    effect: () => countWhere('projects.brief_statements', 'brief_id', briefId),
    effectAfter: '1',
    before: null,
    after: [body],
  });
});

test('T-SEC-448 · Audit: brief statement removed (DELETE /api/v1/design-build/brief/:briefId/statements/:statementId)', { tag: ['@bug'] }, async ({ d }) => {
  const { briefId } = await withBrief(d);
  const body = d.name('Client supplies the workstation chairs');
  await d.must('proc', 'POST', `${DB}/brief/${briefId}/statements`, { kind: 'client_supplied', body }, [200, 201], 'add a statement');
  const statementId = await text('SELECT id::text FROM projects.brief_statements WHERE brief_id = $1 AND body = $2', [briefId, body]);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `${DB}/brief/${briefId}/statements/${statementId}`,
    entityType: 'brief_statement',
    verb: 'removed',
    entityId: statementId,
    effect: () => rowHash('projects.brief_statements', statementId),
    effectAfter: 'absent',
    before: [body],
    after: null,
  });
});

test('T-SEC-449 · Audit: brief rooms saved (PUT /api/v1/design-build/brief/:briefId/rooms)', { tag: ['@bug'] }, async ({ d }) => {
  const { briefId } = await withBrief(d);
  const roomName = d.name('Reception');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `${DB}/brief/${briefId}/rooms`,
    body: { roomName, areaSqft: 450, headcount: 6 },
    entityType: 'brief_room',
    verb: 'saved',
    entityId: () => text('SELECT id::text FROM projects.brief_rooms WHERE brief_id = $1 AND room_name = $2', [briefId, roomName]),
    effect: () => countWhere('projects.brief_rooms', 'brief_id', briefId),
    effectAfter: '1',
    after: [roomName],
  });
});

test('T-SEC-450 · Audit: brief room removed (DELETE /api/v1/design-build/brief/:briefId/rooms/:roomId)', { tag: ['@bug'] }, async ({ d }) => {
  const { briefId } = await withBrief(d);
  const roomName = d.name('Reception');
  await d.must('proc', 'PUT', `${DB}/brief/${briefId}/rooms`, { roomName, areaSqft: 450, headcount: 6 }, [200, 201], 'save a room');
  const roomId = await text('SELECT id::text FROM projects.brief_rooms WHERE brief_id = $1 AND room_name = $2', [briefId, roomName]);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `${DB}/brief/${briefId}/rooms/${roomId}`,
    entityType: 'brief_room',
    verb: 'removed',
    entityId: roomId,
    effect: () => rowHash('projects.brief_rooms', roomId),
    effectAfter: 'absent',
    before: [roomName],
    after: null,
  });
});

test('T-SEC-451 · Audit: deliverable added (POST /api/v1/design-build/deliverables/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('Concept layout, level 3');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/deliverables/projects/${project.id}`,
    body: { name, stage: 'concept' },
    entityType: 'design_deliverable',
    verb: 'added',
    entityId: bodyId,
    effect: () => countWhere('projects.design_deliverables', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [name],
  });
});

test('T-SEC-452 · Audit: deliverable submitted (POST /api/v1/design-build/deliverables/:deliverableId/submit)', { tag: ['@bug'] }, async ({ d }) => {
  const { deliverableId } = await withDeliverable(d, false);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/deliverables/${deliverableId}/submit`,
    entityType: 'design_deliverable',
    verb: 'submitted',
    entityId: deliverableId,
    effect: () => colsHash('projects.design_deliverables', deliverableId, ['status', 'revision_count', 'version_label']),
    before: ['draft'],
  });
});

test('T-SEC-453 · Audit: deliverable reviewed (POST /api/v1/design-build/deliverables/:deliverableId/review)', { tag: ['@bug'] }, async ({ d }) => {
  const { deliverableId } = await withDeliverable(d, true);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/deliverables/${deliverableId}/review`,
    body: { decision: 'approved', feedback: 'Layout accepted.' },
    entityType: 'design_deliverable',
    verb: 'reviewed',
    entityId: deliverableId,
    effect: () => countWhere('projects.design_reviews', 'deliverable_id', deliverableId),
    effectAfter: '1',
    after: ['Layout accepted.'],
  });
});

test('T-SEC-454 · Audit: selection added (POST /api/v1/design-build/selections/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const itemName = d.name('Workstation, 1500 mm');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/selections/projects/${project.id}`,
    body: { itemName, roomLabel: 'Open plan', unitPricePaise: RS(42_800), quantity: 20 },
    entityType: 'room_selection',
    verb: 'added',
    entityId: bodyId,
    effect: () => countWhere('projects.room_selections', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [itemName, RS(42_800)],
  });
});

test('T-SEC-455 · Audit: selection decided (POST /api/v1/design-build/selections/:selectionId/decide)', { tag: ['@bug'] }, async ({ d }) => {
  const { selectionId } = await withSelection(d, false);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/selections/${selectionId}/decide`,
    body: { decision: 'approved', note: 'Frozen for ordering' },
    entityType: 'room_selection',
    verb: 'decided',
    entityId: selectionId,
    effect: () => colsHash('projects.room_selections', selectionId, ['status', 'is_frozen', 'decided_at']),
    after: ['approved'],
  });
});

test('T-SEC-456 · Audit: substitution proposed (POST /api/v1/design-build/selections/:selectionId/substitutions)', { tag: ['@bug'] }, async ({ d }) => {
  const { selectionId } = await withSelection(d, true);
  const proposedSpec = d.name('Workstation, 1400 mm');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/selections/${selectionId}/substitutions`,
    body: { proposedSpec, reason: 'Lead time', priceDeltaPaise: RS(-2_000), leadTimeDeltaDays: -14 },
    entityType: 'selection_substitution',
    verb: 'proposed',
    entityId: bodyId,
    effect: () => countWhere('projects.selection_substitutions', 'selection_id', selectionId),
    effectAfter: '1',
    before: null,
    after: [proposedSpec, RS(-2_000)],
  });
});

test('T-SEC-457 · Audit: substitution decided (POST /api/v1/design-build/substitutions/:substitutionId/decide)', { tag: ['@bug'] }, async ({ d }) => {
  const { selectionId } = await withSelection(d, true);
  const proposedSpec = d.name('Workstation, 1400 mm');
  await d.must('proc', 'POST', `${DB}/selections/${selectionId}/substitutions`, { proposedSpec, reason: 'Lead time', priceDeltaPaise: RS(-2_000), leadTimeDeltaDays: -14 }, [200, 201], 'propose a substitution');
  const substitutionId = await text('SELECT id::text FROM projects.selection_substitutions WHERE selection_id = $1 AND proposed_spec = $2', [selectionId, proposedSpec]);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/substitutions/${substitutionId}/decide`,
    body: { approve: true },
    entityType: 'selection_substitution',
    verb: 'decided',
    entityId: substitutionId,
    effect: () => colsHash('projects.selection_substitutions', substitutionId, ['status', 'decided_at']),
    // a substitution waits as `pending`, the store's and the contract's word; `proposed` is the route's verb (fix-plan, cluster 7)
    before: ['pending'],
  });
});

test('T-SEC-458 · Audit: agreement saved (PUT /api/v1/design-build/agreement/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const notes = d.name('Rates held for ninety days');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `${DB}/agreement/projects/${project.id}`,
    body: { engagementType: 'Design and build', contractValuePaise: RS(3_000_000), notes },
    entityType: 'commercial_agreement',
    verb: 'saved',
    entityId: () => text('SELECT id::text FROM projects.commercial_agreements WHERE project_id = $1', [project.id]),
    effect: () => countWhere('projects.commercial_agreements', 'project_id', project.id),
    effectAfter: '1',
    after: [RS(3_000_000), notes],
  });
});

test('T-SEC-459 · Audit: agreement stages saved (PUT /api/v1/design-build/agreement/projects/:projectId/stages)', { tag: ['@bug'] }, async ({ d }) => {
  const { projectId, agreementId } = await draftAgreement(d, false);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `${DB}/agreement/projects/${projectId}/stages`,
    body: { expectedStagesVersion: await stagesVersion(projectId), stages: STAGES },
    entityType: 'commercial_agreement',
    verb: 'stages_saved',
    entityId: agreementId,
    effect: () => setHash('projects.agreement_stages', 'agreement_id', agreementId),
    after: ['On signing', 'GFC drawings issued', 'Snag closure'],
  });
});

test('T-SEC-460 · Audit: agreement status changed (POST /api/v1/design-build/agreement/projects/:projectId/status)', { tag: ['@bug'] }, async ({ d }) => {
  const { projectId, agreementId } = await draftAgreement(d, true);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/agreement/projects/${projectId}/status`,
    body: { status: 'issued' },
    entityType: 'commercial_agreement',
    verb: 'status_changed',
    entityId: agreementId,
    effect: () => colsHash('projects.commercial_agreements', agreementId, ['status', 'signed_on']),
    before: ['draft'],
    after: ['issued'],
  });
});

test('T-SEC-461 · Audit: joinery package added (POST /api/v1/design-build/joinery/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('Reception desk and wall panelling');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/joinery/projects/${project.id}`,
    body: { name, roomLabel: 'Reception', workshop: 'Peenya workshop', targetInstallDate: isoDate(60) },
    entityType: 'joinery_package',
    verb: 'added',
    entityId: bodyId,
    effect: () => countWhere('projects.joinery_packages', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [name],
  });
});

test('T-SEC-462 · Audit: joinery stage completed (POST /api/v1/design-build/joinery/stages/:stageId/complete)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('Reception desk and wall panelling');
  await d.must('proc', 'POST', `${DB}/joinery/projects/${project.id}`, { name, roomLabel: 'Reception' }, [200, 201], 'add a joinery package');
  const stageId = await text('SELECT s.id::text FROM projects.joinery_stages s JOIN projects.joinery_packages p ON p.id = s.package_id WHERE p.project_id = $1 AND p.name = $2 ORDER BY s.position LIMIT 1', [project.id, name]);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/joinery/stages/${stageId}/complete`,
    body: { notes: 'Shop drawings approved' },
    entityType: 'joinery_stage',
    verb: 'completed',
    entityId: stageId,
    effect: () => colsHash('projects.joinery_stages', stageId, ['status', 'completed_at', 'completed_by']),
    after: ['Shop drawings approved'],
  });
});

test('T-SEC-463 · Audit: milestone added (POST /api/v1/design-build/milestones/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('False ceiling, level 3');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/milestones/projects/${project.id}`,
    body: { name, trade: 'Ceilings', plannedStart: todayIST(), plannedFinish: isoDate(21) },
    entityType: 'delivery_milestone',
    verb: 'added',
    entityId: bodyId,
    effect: () => countWhere('projects.delivery_milestones', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [name],
  });
});

test('T-SEC-464 · Audit: milestone progressed (POST /api/v1/design-build/milestones/:milestoneId/progress)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('False ceiling, level 3');
  await d.must('manager', 'POST', `${DB}/milestones/projects/${project.id}`, { name, trade: 'Ceilings', plannedStart: todayIST(), plannedFinish: isoDate(21) }, [200, 201], 'add a milestone');
  const milestoneId = await text('SELECT id::text FROM projects.delivery_milestones WHERE project_id = $1 AND name = $2', [project.id, name]);
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/milestones/${milestoneId}/progress`,
    body: { status: 'in_progress', actualStart: todayIST() },
    entityType: 'delivery_milestone',
    verb: 'progressed',
    entityId: milestoneId,
    effect: () => colsHash('projects.delivery_milestones', milestoneId, ['status', 'actual_start']),
    after: ['in_progress'],
  });
});

async function withSnag(d: Dsec): Promise<{ projectId: string; itemId: string; description: string }> {
  const project = await makeProject(d);
  const description = d.name('Edge banding chipped on the reception desk');
  await d.must('manager', 'POST', `${DB}/handover/projects/${project.id}/items`, { kind: 'snag', description, severity: 'minor', roomLabel: 'Reception' }, [200, 201], 'raise a snag');
  return { projectId: project.id, itemId: await text('SELECT id::text FROM projects.handover_items WHERE project_id = $1 AND description = $2', [project.id, description]), description };
}

test('T-SEC-465 · Audit: snag added (POST /api/v1/design-build/handover/projects/:projectId/items)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Edge banding chipped on the reception desk');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/handover/projects/${project.id}/items`,
    body: { kind: 'snag', description, severity: 'minor', roomLabel: 'Reception' },
    entityType: 'handover_item',
    verb: 'added',
    entityId: bodyId,
    effect: () => countWhere('projects.handover_items', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [description],
  });
});

test('T-SEC-466 · Audit: snag rectified (POST /api/v1/design-build/handover/items/:itemId/rectify)', { tag: ['@bug'] }, async ({ d }) => {
  const { itemId } = await withSnag(d);
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/handover/items/${itemId}/rectify`,
    body: { afterPhotoUrl: 'https://photos.regress.example/after-1.jpg', notes: 'Edge banding replaced' },
    entityType: 'handover_item',
    verb: 'rectified',
    entityId: itemId,
    effect: () => colsHash('projects.handover_items', itemId, ['status', 'rectified_at', 'after_photo_url']),
    after: ['Edge banding replaced'],
  });
});

test('T-SEC-467 · Audit: handover issued (POST /api/v1/design-build/handover/projects/:projectId/issue)', { tag: ['@bug'] }, async ({ d }) => {
  // a project is handed over from site (RPT-D-22)
  const project = await makeProject(d, 'in_progress');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/handover/projects/${project.id}/issue`,
    body: { notes: 'Handed over with no open snags' },
    entityType: 'handover_record',
    verb: 'issued',
    entityId: () => text('SELECT id::text FROM projects.handover_records WHERE project_id = $1', [project.id]),
    effect: () => countWhere('projects.handover_records', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: ['Handed over with no open snags'],
  });
});

test('T-SEC-468 · Audit: warranty case logged (POST /api/v1/design-build/warranty/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'handed_over');
  const title = d.name('Door closer failed on the server room door');
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/warranty/projects/${project.id}`,
    body: { title, category: 'Hardware', reportedOn: todayIST() },
    entityType: 'warranty_case',
    verb: 'logged',
    entityId: bodyId,
    effect: () => countWhere('projects.warranty_cases', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [title],
  });
});

test('T-SEC-469 · Audit: warranty case decided (POST /api/v1/design-build/warranty/:caseId/decide)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'handed_over');
  const title = d.name('Door closer failed on the server room door');
  await d.must('manager', 'POST', `${DB}/warranty/projects/${project.id}`, { title, category: 'Hardware', reportedOn: todayIST() }, [200, 201], 'raise a warranty case');
  const caseId = await text('SELECT id::text FROM projects.warranty_cases WHERE project_id = $1 AND title = $2', [project.id, title]);
  await expectAudited(d, {
    as: d.cred('manager'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/warranty/${caseId}/decide`,
    body: { status: 'in_progress' },
    entityType: 'warranty_case',
    verb: 'decided',
    entityId: caseId,
    effect: () => colsHash('projects.warranty_cases', caseId, ['status', 'closed_at']),
    after: ['in_progress'],
  });
});

test('T-SEC-470 · Audit: timesheet entry recorded (POST /api/v1/design-build/timesheets/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Concept layout');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/timesheets/projects/${project.id}`,
    body: { workDate: todayIST(), minutes: 90, stage: 'concept', description },
    entityType: 'design_timesheet',
    verb: 'recorded',
    entityId: bodyId,
    effect: () => countWhere('projects.design_timesheets', 'project_id', project.id),
    effectAfter: '1',
    before: null,
    after: [description],
  });
});

test('T-SEC-471 · Audit: client decision recorded by staff (POST /api/v1/design-build/client-actions/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const { projectId, deliverableId } = await withDeliverable(d, true);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `${DB}/client-actions/projects/${projectId}`,
    body: { subjectKind: 'deliverable', subjectId: deliverableId, decision: 'approved', channel: 'email', saidBy: 'Client facilities head', decidedOn: todayIST() },
    entityType: 'client_decision',
    verb: 'recorded',
    entityId: bodyId,
    effect: () => countWhere('projects.client_decisions', 'project_id', projectId),
    effectAfter: '1',
    before: null,
    after: ['Client facilities head', 'approved'],
  });
});
