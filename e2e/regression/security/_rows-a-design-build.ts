import { briefRead, db, stagesVersion } from '../support/db';
import { todayIST, isoDate } from '../support/ids';
import {
  RS,
  authz,
  colsHash,
  countWhere,
  expectRow,
  makeProject,
  markerCount,
  rowHash,
  setHash,
  setProjectState,
  row,
  type Sec,
} from './_helpers-a';

/**
 * T-SEC-102 … T-SEC-128: authorization on the design-build routes (plan 70, section (a)). The tenant has
 * all eleven design-build modules switched on. Where a create answers with no id the record is read back
 * by the marker it was written with.
 */

const text = async (sql: string, params: readonly unknown[]): Promise<string> => String(await db.value(sql, params));

/** A project with a client brief (written by procurement, which holds `design_build`). */
async function withBrief(sec: Sec): Promise<{ projectId: string; briefId: string }> {
  const project = await makeProject(sec);
  await sec.must('proc', 'PUT', `/api/v1/design-build/brief/projects/${project.id}`, { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary: sec.name('Two floors, phased handover') }, [200, 201], 'save the brief');
  return { projectId: project.id, briefId: await text('SELECT id::text FROM projects.client_briefs WHERE project_id = $1', [project.id]) };
}

async function withDeliverable(sec: Sec, submit: boolean): Promise<{ projectId: string; deliverableId: string }> {
  const project = await makeProject(sec);
  const name = sec.name('Concept layout, level 3');
  await sec.must('proc', 'POST', `/api/v1/design-build/deliverables/projects/${project.id}`, { name, stage: 'concept' }, [200, 201], 'add a deliverable');
  const deliverableId = await text('SELECT id::text FROM projects.design_deliverables WHERE project_id = $1 AND name = $2', [project.id, name]);
  if (submit) await sec.must('proc', 'POST', `/api/v1/design-build/deliverables/${deliverableId}/submit`, undefined, [200, 201, 204], 'submit the deliverable');
  return { projectId: project.id, deliverableId };
}

async function withSelection(sec: Sec, approved = false): Promise<{ projectId: string; selectionId: string }> {
  const project = await makeProject(sec);
  const itemName = sec.name('Workstation, 1500 mm');
  await sec.must('proc', 'POST', `/api/v1/design-build/selections/projects/${project.id}`, { itemName, roomLabel: 'Open plan', unitPricePaise: RS(42_800), quantity: 20 }, [200, 201], 'add a selection');
  const selectionId = await text('SELECT id::text FROM projects.room_selections WHERE project_id = $1 AND item_name = $2', [project.id, itemName]);
  // a substitution is proposed against an approved (frozen) selection
  if (approved) await sec.must('proc', 'POST', `/api/v1/design-build/selections/${selectionId}/decide`, { decision: 'approved', note: 'Frozen for ordering' }, [200, 201], 'approve the selection');
  return { projectId: project.id, selectionId };
}

// 102 -------------------------------------------------------------------------
row('T-SEC-102', 'PUT /design-build/brief/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const scopeSummary = sec.name('Two floors, phased handover');
      return {
        method: 'PUT',
        status: 200,
        path: `/api/v1/design-build/brief/projects/${project.id}`,
        body: { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary },
        watch: () => markerCount('projects.client_briefs', sec.tenant.id, scopeSummary),
        after: '1',
      };
    },
  });
});

// 103 -------------------------------------------------------------------------
row('T-SEC-103', 'POST /design-build/brief/:briefId/status', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { briefId } = await withBrief(sec);
      return { method: 'POST', status: 200, path: `/api/v1/design-build/brief/${briefId}/status`, body: { status: 'issued' }, watch: () => colsHash('projects.client_briefs', briefId, ['status', 'acknowledged_at']), verify: () => expectRow('projects.client_briefs', briefId, { status: 'issued' }, 'the brief') };
    },
  });
});

// 104 -------------------------------------------------------------------------
row('T-SEC-104', 'POST /design-build/brief/:briefId/statements', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { briefId } = await withBrief(sec);
      const body = sec.name('Client supplies the workstation chairs');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/brief/${briefId}/statements`,
        body: { kind: 'client_supplied', body },
        watch: () => markerCount('projects.brief_statements', sec.tenant.id, body),
        after: '1',
      };
    },
  });
});

// 105 -------------------------------------------------------------------------
row('T-SEC-105', 'DELETE /design-build/brief/:briefId/statements/:statementId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { briefId } = await withBrief(sec);
      const body = sec.name('Client supplies the workstation chairs');
      await sec.must('proc', 'POST', `/api/v1/design-build/brief/${briefId}/statements`, { kind: 'client_supplied', body }, [200, 201], 'add a statement');
      const statementId = await text('SELECT id::text FROM projects.brief_statements WHERE brief_id = $1 AND body = $2', [briefId, body]);
      return { method: 'DELETE', status: 204, path: `/api/v1/design-build/brief/${briefId}/statements/${statementId}`, watch: () => rowHash('projects.brief_statements', statementId), after: 'absent' };
    },
  });
});

// 106 -------------------------------------------------------------------------
row('T-SEC-106', 'PUT /design-build/brief/:briefId/rooms', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { briefId } = await withBrief(sec);
      const roomName = sec.name('Reception');
      return {
        method: 'PUT',
        status: 201,
        path: `/api/v1/design-build/brief/${briefId}/rooms`,
        body: { roomName, areaSqft: 450, headcount: 6 },
        watch: () => markerCount('projects.brief_rooms', sec.tenant.id, roomName),
        after: '1',
      };
    },
  });
});

// 107 -------------------------------------------------------------------------
row('T-SEC-107', 'DELETE /design-build/brief/:briefId/rooms/:roomId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { briefId } = await withBrief(sec);
      const roomName = sec.name('Reception');
      await sec.must('proc', 'PUT', `/api/v1/design-build/brief/${briefId}/rooms`, { roomName, areaSqft: 450, headcount: 6 }, [200, 201], 'save a room');
      const roomId = await text('SELECT id::text FROM projects.brief_rooms WHERE brief_id = $1 AND room_name = $2', [briefId, roomName]);
      return { method: 'DELETE', status: 204, path: `/api/v1/design-build/brief/${briefId}/rooms/${roomId}`, watch: () => rowHash('projects.brief_rooms', roomId), after: 'absent' };
    },
  });
});

// 108 -------------------------------------------------------------------------
row('T-SEC-108', 'POST /design-build/deliverables/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const name = sec.name('Concept layout, level 3');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/deliverables/projects/${project.id}`,
        body: { name, stage: 'concept' },
        watch: () => markerCount('projects.design_deliverables', sec.tenant.id, name),
        after: '1',
      };
    },
  });
});

// 109 -------------------------------------------------------------------------
row('T-SEC-109', 'POST /design-build/deliverables/:deliverableId/submit', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { deliverableId } = await withDeliverable(sec, false);
      return { method: 'POST', status: 200, path: `/api/v1/design-build/deliverables/${deliverableId}/submit`, watch: () => colsHash('projects.design_deliverables', deliverableId, ['status', 'revision_count', 'version_label']), verify: () => expectRow('projects.design_deliverables', deliverableId, { status: 'submitted' }, 'the deliverable') };
    },
  });
});

// 110 -------------------------------------------------------------------------
row('T-SEC-110', 'POST /design-build/deliverables/:deliverableId/review', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { deliverableId } = await withDeliverable(sec, true);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/deliverables/${deliverableId}/review`,
        body: { decision: 'approved', feedback: 'Layout accepted.' },
        watch: () => countWhere(sec, 'projects.design_reviews', 'deliverable_id', deliverableId),
        after: '1',
      };
    },
  });
});

// 111 -------------------------------------------------------------------------
row('T-SEC-111', 'POST /design-build/selections/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const itemName = sec.name('Workstation, 1500 mm');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/selections/projects/${project.id}`,
        body: { itemName, roomLabel: 'Open plan', unitPricePaise: RS(42_800), quantity: 20 },
        watch: () => markerCount('projects.room_selections', sec.tenant.id, itemName),
        after: '1',
      };
    },
  });
});

// 112 -------------------------------------------------------------------------
row('T-SEC-112', 'POST /design-build/selections/:selectionId/decide', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { selectionId } = await withSelection(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/selections/${selectionId}/decide`,
        body: { decision: 'approved', note: 'Frozen for ordering' },
        watch: () => colsHash('projects.room_selections', selectionId, ['status', 'is_frozen', 'decided_at', 'decided_by']),
        verify: () => expectRow('projects.room_selections', selectionId, { status: 'approved', is_frozen: 'true' }, 'the selection'),
      };
    },
  });
});

// 113 -------------------------------------------------------------------------
row('T-SEC-113', 'POST /design-build/selections/:selectionId/substitutions', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { selectionId } = await withSelection(sec, true);
      const proposedSpec = sec.name('Workstation, 1400 mm');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/selections/${selectionId}/substitutions`,
        body: { proposedSpec, reason: 'Lead time', priceDeltaPaise: RS(-2_000), leadTimeDeltaDays: -14 },
        watch: () => markerCount('projects.selection_substitutions', sec.tenant.id, proposedSpec),
        after: '1',
      };
    },
  });
});

// 114 -------------------------------------------------------------------------
row('T-SEC-114', 'POST /design-build/substitutions/:substitutionId/decide', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { selectionId } = await withSelection(sec, true);
      const proposedSpec = sec.name('Workstation, 1400 mm');
      await sec.must('proc', 'POST', `/api/v1/design-build/selections/${selectionId}/substitutions`, { proposedSpec, reason: 'Lead time', priceDeltaPaise: RS(-2_000), leadTimeDeltaDays: -14 }, [200, 201], 'propose a substitution');
      const substitutionId = await text('SELECT id::text FROM projects.selection_substitutions WHERE selection_id = $1 AND proposed_spec = $2', [selectionId, proposedSpec]);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/substitutions/${substitutionId}/decide`,
        body: { approve: true },
        watch: async () => `${await colsHash('projects.selection_substitutions', substitutionId, ['status', 'decided_at', 'decided_by'])}|${await colsHash('projects.room_selections', selectionId, ['unit_price_paise', 'status'])}`,
        verify: () => expectRow('projects.selection_substitutions', substitutionId, { status: 'approved' }, 'the substitution'),
      };
    },
  });
});

// 115 -------------------------------------------------------------------------
row('T-SEC-115', 'PUT /design-build/agreement/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const notes = sec.name('Rates held for ninety days');
      return {
        method: 'PUT',
        status: 200,
        path: `/api/v1/design-build/agreement/projects/${project.id}`,
        body: { engagementType: 'Design and build', contractValuePaise: RS(3_000_000), notes },
        watch: () => markerCount('projects.commercial_agreements', sec.tenant.id, notes),
        after: '1',
      };
    },
  });
});

const STAGES = [
  { name: 'On signing', trigger: 'Agreement signed by both parties', shareBp: 3000 },
  { name: 'GFC drawings issued', trigger: 'Drawings released for construction', shareBp: 4000 },
  { name: 'Snag closure', trigger: 'Snag list signed off', shareBp: 3000 },
];

async function draftAgreement(sec: Sec, withStages: boolean): Promise<{ projectId: string; agreementId: string }> {
  const project = await makeProject(sec);
  await sec.must('proc', 'PUT', `/api/v1/design-build/agreement/projects/${project.id}`, { engagementType: 'Design and build', contractValuePaise: RS(3_000_000), notes: sec.name('Rates held for ninety days') }, [200, 201], 'save the agreement');
  if (withStages) await sec.must('proc', 'PUT', `/api/v1/design-build/agreement/projects/${project.id}/stages`, { expectedStagesVersion: await stagesVersion(project.id), stages: STAGES }, [200, 201], 'save the stages');
  return { projectId: project.id, agreementId: await text('SELECT id::text FROM projects.commercial_agreements WHERE project_id = $1', [project.id]) };
}

// 116 -------------------------------------------------------------------------
row('T-SEC-116', 'PUT /design-build/agreement/projects/:projectId/stages', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { projectId, agreementId } = await draftAgreement(sec, false);
      return { method: 'PUT', status: 200, path: `/api/v1/design-build/agreement/projects/${projectId}/stages`, body: { expectedStagesVersion: await stagesVersion(projectId), stages: STAGES }, watch: () => setHash(sec, 'projects.agreement_stages', 'agreement_id', agreementId) };
    },
  });
});

// 117 -------------------------------------------------------------------------
row('T-SEC-117', 'POST /design-build/agreement/projects/:projectId/status', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { projectId, agreementId } = await draftAgreement(sec, true);
      return { method: 'POST', status: 200, path: `/api/v1/design-build/agreement/projects/${projectId}/status`, body: { status: 'issued' }, watch: () => colsHash('projects.commercial_agreements', agreementId, ['status', 'signed_on']), verify: () => expectRow('projects.commercial_agreements', agreementId, { status: 'issued' }, 'the agreement') };
    },
  });
});

// 118 -------------------------------------------------------------------------
row('T-SEC-118', 'POST /design-build/joinery/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const name = sec.name('Reception desk and wall panelling');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/joinery/projects/${project.id}`,
        body: { name, roomLabel: 'Reception', workshop: 'Peenya workshop', targetInstallDate: isoDate(60) },
        watch: () => markerCount('projects.joinery_packages', sec.tenant.id, name),
        after: '1',
      };
    },
  });
});

// 119 -------------------------------------------------------------------------
row('T-SEC-119', 'POST /design-build/joinery/stages/:stageId/complete', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const name = sec.name('Reception desk and wall panelling');
      await sec.must('proc', 'POST', `/api/v1/design-build/joinery/projects/${project.id}`, { name, roomLabel: 'Reception' }, [200, 201], 'add a joinery package');
      const stageId = await text(
        'SELECT s.id::text FROM projects.joinery_stages s JOIN projects.joinery_packages p ON p.id = s.package_id WHERE p.project_id = $1 AND p.name = $2 ORDER BY s.position LIMIT 1',
        [project.id, name],
      );
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/joinery/stages/${stageId}/complete`,
        body: { notes: 'Shop drawings approved' },
        watch: () => colsHash('projects.joinery_stages', stageId, ['status', 'completed_at', 'completed_by']),
        verify: () => expectRow('projects.joinery_stages', stageId, { status: 'completed' }, 'the stage'),
      };
    },
  });
});

// 120 -------------------------------------------------------------------------
row('T-SEC-120', 'POST /design-build/milestones/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const name = sec.name('False ceiling, level 3');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/milestones/projects/${project.id}`,
        body: { name, trade: 'Ceilings', plannedStart: todayIST(), plannedFinish: isoDate(21) },
        watch: () => markerCount('projects.delivery_milestones', sec.tenant.id, name),
        after: '1',
      };
    },
  });
});

// 121 -------------------------------------------------------------------------
row('T-SEC-121', 'POST /design-build/milestones/:milestoneId/progress', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const name = sec.name('False ceiling, level 3');
      await sec.must('manager', 'POST', `/api/v1/design-build/milestones/projects/${project.id}`, { name, trade: 'Ceilings', plannedStart: todayIST(), plannedFinish: isoDate(21) }, [200, 201], 'add a milestone');
      const milestoneId = await text('SELECT id::text FROM projects.delivery_milestones WHERE project_id = $1 AND name = $2', [project.id, name]);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/milestones/${milestoneId}/progress`,
        body: { status: 'in_progress', actualStart: todayIST() },
        watch: () => colsHash('projects.delivery_milestones', milestoneId, ['status', 'actual_start']),
        verify: () => expectRow('projects.delivery_milestones', milestoneId, { status: 'in_progress', actual_start: todayIST() }, 'the milestone'),
      };
    },
  });
});

async function withSnag(sec: Sec): Promise<{ projectId: string; itemId: string }> {
  const project = await makeProject(sec);
  const description = sec.name('Edge banding chipped on the reception desk');
  await sec.must('manager', 'POST', `/api/v1/design-build/handover/projects/${project.id}/items`, { kind: 'snag', description, severity: 'minor', roomLabel: 'Reception' }, [200, 201], 'raise a snag');
  return { projectId: project.id, itemId: await text('SELECT id::text FROM projects.handover_items WHERE project_id = $1 AND description = $2', [project.id, description]) };
}

// 122 -------------------------------------------------------------------------
row('T-SEC-122', 'POST /design-build/handover/projects/:projectId/items', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const description = sec.name('Edge banding chipped on the reception desk');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/handover/projects/${project.id}/items`,
        body: { kind: 'snag', description, severity: 'minor', roomLabel: 'Reception' },
        watch: () => markerCount('projects.handover_items', sec.tenant.id, description),
        after: '1',
      };
    },
  });
});

// 123 -------------------------------------------------------------------------
row('T-SEC-123', 'POST /design-build/handover/items/:itemId/rectify', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { itemId } = await withSnag(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/handover/items/${itemId}/rectify`,
        body: { afterPhotoUrl: 'https://photos.regress.example/after-1.jpg', notes: 'Edge banding replaced' },
        watch: () => colsHash('projects.handover_items', itemId, ['status', 'rectified_at', 'after_photo_url']),
        verify: () => expectRow('projects.handover_items', itemId, { status: 'rectified', after_photo_url: 'https://photos.regress.example/after-1.jpg' }, 'the snag'),
      };
    },
  });
});

// 124 -------------------------------------------------------------------------
row('T-SEC-124', 'POST /design-build/handover/projects/:projectId/issue', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      // a project is handed over from site (RPT-D-22): won, then started
      for (const state of ['won', 'in_progress']) await setProjectState(sec, project.id, state);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/handover/projects/${project.id}/issue`,
        body: { notes: 'Handed over with no open snags' },
        watch: () => countWhere(sec, 'projects.handover_records', 'project_id', project.id),
        after: '1',
      };
    },
  });
});

async function handedOver(sec: Sec): Promise<string> {
  const project = await makeProject(sec);
  for (const state of ['won', 'in_progress', 'handed_over']) await setProjectState(sec, project.id, state);
  return project.id;
}

// 125 -------------------------------------------------------------------------
row('T-SEC-125', 'POST /design-build/warranty/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const projectId = await handedOver(sec);
      const title = sec.name('Door closer failed on the server room door');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/warranty/projects/${projectId}`,
        body: { title, category: 'Hardware', reportedOn: todayIST() },
        watch: () => markerCount('projects.warranty_cases', sec.tenant.id, title),
        after: '1',
      };
    },
  });
});

// 126 -------------------------------------------------------------------------
row('T-SEC-126', 'POST /design-build/warranty/:caseId/decide', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const projectId = await handedOver(sec);
      const title = sec.name('Door closer failed on the server room door');
      await sec.must('manager', 'POST', `/api/v1/design-build/warranty/projects/${projectId}`, { title, category: 'Hardware', reportedOn: todayIST() }, [200, 201], 'raise a warranty case');
      const caseId = await text('SELECT id::text FROM projects.warranty_cases WHERE project_id = $1 AND title = $2', [projectId, title]);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/design-build/warranty/${caseId}/decide`,
        body: { status: 'in_progress' },
        watch: () => colsHash('projects.warranty_cases', caseId, ['status', 'closed_at']),
        verify: () => expectRow('projects.warranty_cases', caseId, { status: 'in_progress' }, 'the warranty case'),
      };
    },
  });
});

// 127 -------------------------------------------------------------------------
row('T-SEC-127', 'POST /design-build/timesheets/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/timesheets/projects/${project.id}`,
        body: { workDate: todayIST(), minutes: 90, stage: 'concept', description: sec.name('Concept layout') },
        watch: () => countWhere(sec, 'projects.design_timesheets', 'project_id', project.id),
        after: '1',
      };
    },
  });
});

// 128 -------------------------------------------------------------------------
row('T-SEC-128', 'POST /design-build/client-actions/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const { projectId, deliverableId } = await withDeliverable(sec, true);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/design-build/client-actions/projects/${projectId}`,
        body: { subjectKind: 'deliverable', subjectId: deliverableId, decision: 'approved', channel: 'email', saidBy: 'Client facilities head', decidedOn: todayIST() },
        watch: async () => `${await countWhere(sec, 'projects.client_decisions', 'project_id', projectId)}|${await colsHash('projects.design_deliverables', deliverableId, ['status', 'approved_at'])}`,
      };
    },
  });
});
