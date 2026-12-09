import { todayIST } from '../support/ids';
import { db } from '../support/db';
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
  row,
  versionOf,
  type Obj,
  type Sec,
} from './_helpers-a';
import { pastReview } from '../support/decisions';

/**
 * T-SEC-030 … T-SEC-055: authorization on the projects service routes — projects, leads, the BOQ,
 * change orders, drawings, estimation, take-off and the project team (plan 70, section (a)).
 */

/** Whether this one login is on this project's team: the team itself is never empty (`makeProject`). */
async function membership(sec: Sec, projectId: string, principal: string): Promise<string> {
  return String(
    await db.value(`SELECT count(*)::int FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, [sec.tenant.id, projectId, principal]),
  );
}

async function makeLead(sec: Sec, stage = 'lead', as: 'proc' | 'admin' = 'proc'): Promise<Obj & { id: string; version: number }> {
  return sec.must<Obj & { id: string; version: number }>(
    as,
    'POST',
    '/api/v1/projects/leads',
    { clientName: sec.name('Anuvanshik Lifesciences'), stage, estimatedValue: RS(2_500_000), probabilityPct: 40, contactName: 'Meenakshi Pillai' },
    201,
    'create lead',
  );
}

async function makeChangeOrder(sec: Sec, projectId: string, submitted: boolean): Promise<Obj & { id: string; version: number }> {
  const co = await sec.must<Obj & { id: string; version: number }>(
    'admin',
    'POST',
    `/api/v1/projects/${projectId}/change-orders`,
    { projectId, number: sec.code('CO', 30), title: 'Additional scope, partitions', costImpact: RS(120_000) },
    201,
    'raise change order',
  );
  if (!submitted) return co;
  const sent = await sec.must<Obj>('admin', 'POST', `/api/v1/projects/${projectId}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit change order');
  await pastReview(co.id);
  return { ...co, ...sent, id: co.id, version: versionOf(sent) };
}

const boqLine = (n: number, description: string): Obj => ({ section: 'Ceilings', itemNo: n, description, uom: 'sqft', quantityWhole: 100, quantityMillionths: 0, rate: RS(120), costRate: RS(90) });

async function makeBoqLine(sec: Sec, projectId: string): Promise<{ id: string; version: number; description: string }> {
  const description = sec.name('False ceiling');
  await sec.must('admin', 'POST', `/api/v1/projects/${projectId}/boq`, { lines: [boqLine(1, description)] }, [200, 201], 'add BOQ line');
  const row = await db.one('SELECT id::text AS id, version FROM projects.boq_items WHERE project_id = $1 AND description = $2', [projectId, description]);
  return { id: String(row['id']), version: Number(row['version']), description };
}

async function principalId(sec: Sec, email: string): Promise<string> {
  return String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [sec.tenant.id, email]));
}

// 030 -------------------------------------------------------------------------
row('T-SEC-030', 'POST /projects', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const code = sec.code('PRJ', 32);
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/projects',
        body: { code, name: sec.name('Whitefield clinic fit-out'), clientName: 'Anuvanshik Lifesciences Private Limited', originalValue: RS(5_000_000) },
        watch: () => markerCount('projects.projects', sec.tenant.id, code),
        after: '1',
      };
    },
  });
});

// 031 -------------------------------------------------------------------------
row('T-SEC-031', 'POST /projects/leads', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const clientName = sec.name('Anuvanshik Lifesciences');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/projects/leads',
        body: { clientName, stage: 'lead', estimatedValue: RS(2_500_000), probabilityPct: 40 },
        watch: () => markerCount('projects.leads', sec.tenant.id, clientName),
        after: '1',
      };
    },
  });
});

// 032 -------------------------------------------------------------------------
row('T-SEC-032', 'PATCH /projects/leads/:leadId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/projects/leads/${lead.id}`,
        body: { clientName: String(lead['clientName']), stage: 'qualified', estimatedValue: RS(3_000_000), probabilityPct: 50, expectedVersion: lead.version },
        watch: () => rowHash('projects.leads', lead.id),
        verify: () => expectRow('projects.leads', lead.id, { stage: 'qualified', estimated_value: RS(3_000_000), probability_pct: '50' }, 'the lead'),
      };
    },
  });
});

// 033 -------------------------------------------------------------------------
row('T-SEC-033', 'POST /projects/leads/:leadId/convert', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec, 'negotiation');
      const project = await makeProject(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/projects/leads/${lead.id}/convert`,
        body: { projectId: project.id, expectedVersion: lead.version },
        watch: async () => `${await rowHash('projects.leads', lead.id)}|${await rowHash('projects.projects', project.id)}`,
      };
    },
  });
});

// 034 -------------------------------------------------------------------------
row('T-SEC-034', 'POST /projects/leads/:leadId/merge', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const primary = await makeLead(sec);
      const secondary = await makeLead(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/projects/leads/${primary.id}/merge`,
        body: { secondaryId: secondary.id },
        watch: async () => `${await countWhere(sec, 'projects.lead_merges', 'primary_id', primary.id)}|${await rowHash('projects.leads', secondary.id)}|${await rowHash('projects.leads', primary.id)}`,
      };
    },
  });
});

// 035 -------------------------------------------------------------------------
row('T-SEC-035', 'POST /projects/leads/:leadId/handover', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec, 'negotiation');
      const code = sec.code('PRJ', 32);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/leads/${lead.id}/handover`,
        body: {
          code,
          name: sec.name('Handed-over project'),
          originalValue: RS(2_500_000),
          scopeConfirmed: true,
          commercialsConfirmed: true,
          loiReceived: true,
          loiDate: todayIST(),
          expectedVersion: lead.version,
        },
        watch: async () => `${await countWhere(sec, 'projects.lead_handovers', 'lead_id', lead.id)}|${await markerCount('projects.projects', sec.tenant.id, code)}`,
      };
    },
  });
});

// 036 -------------------------------------------------------------------------
row('T-SEC-036', 'DELETE /projects/leads/:leadId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      return { method: 'DELETE', status: 204, path: `/api/v1/projects/leads/${lead.id}`, watch: () => rowHash('projects.leads', lead.id), after: 'absent' };
    },
  });
});

// 037 -------------------------------------------------------------------------
row('T-SEC-037', 'POST /projects/leads/:leadId/contacts', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/leads/${lead.id}/contacts`,
        body: { name: 'Lalit Bhandari', designation: 'Facilities manager', isPrimary: true },
        watch: () => countWhere(sec, 'projects.lead_contacts', 'lead_id', lead.id),
        after: '1',
      };
    },
  });
});

// 038 -------------------------------------------------------------------------
row('T-SEC-038', 'DELETE /projects/leads/:leadId/contacts/:contactId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      await sec.must('proc', 'POST', `/api/v1/projects/leads/${lead.id}/contacts`, { name: 'Lalit Bhandari', designation: 'Facilities manager' }, [200, 201], 'add contact');
      const contactId = String(await db.value('SELECT id::text FROM projects.lead_contacts WHERE lead_id = $1', [lead.id]));
      return { method: 'DELETE', status: 204, path: `/api/v1/projects/leads/${lead.id}/contacts/${contactId}`, watch: () => rowHash('projects.lead_contacts', contactId), after: 'absent' };
    },
  });
});

// 039 -------------------------------------------------------------------------
row('T-SEC-039', 'POST /projects/leads/:leadId/activities', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/leads/${lead.id}/activities`,
        body: { kind: 'call', summary: 'Walked the floor plate with the architect', occurredOn: todayIST() },
        watch: () => countWhere(sec, 'projects.lead_activities', 'lead_id', lead.id),
        after: '1',
      };
    },
  });
});

// 040 -------------------------------------------------------------------------
row('T-SEC-040', 'POST /projects/leads/:leadId/lost', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const lead = await makeLead(sec);
      return {
        method: 'POST',
        status: 204,
        path: `/api/v1/projects/leads/${lead.id}/lost`,
        body: { stage: 'rejected', reason: 'Awarded to a bidder with an existing framework agreement.', expectedVersion: lead.version },
        watch: () => colsHash('projects.leads', lead.id, ['stage', 'lost_reason', 'version']),
      };
    },
  });
});

// 041 -------------------------------------------------------------------------
row('T-SEC-041', 'POST /projects/:projectId/state', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      return { method: 'POST', status: 200, path: `/api/v1/projects/${project.id}/state`, body: { state: 'won' }, watch: () => colsHash('projects.projects', project.id, ['state', 'version', 'started_on']) };
    },
  });
});

// 042 -------------------------------------------------------------------------
row('T-SEC-042', 'POST /projects/:projectId/boq', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const description = sec.name('False ceiling');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/${project.id}/boq`,
        body: { lines: [boqLine(1, description)] },
        watch: () => markerCount('projects.boq_items', sec.tenant.id, description),
        after: '1',
      };
    },
  });
});

// 043 -------------------------------------------------------------------------
row('T-SEC-043', 'PATCH /projects/:projectId/boq/:itemId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const line = await makeBoqLine(sec, project.id);
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/projects/${project.id}/boq/${line.id}`,
        body: { ...boqLine(1, line.description), quantityWhole: 250, expectedVersion: line.version },
        watch: () => colsHash('projects.boq_items', line.id, ['quantity_micros', 'version']),
      };
    },
  });
});

// 044 -------------------------------------------------------------------------
row('T-SEC-044', 'DELETE /projects/:projectId/boq/:itemId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const line = await makeBoqLine(sec, project.id);
      return { method: 'DELETE', status: 204, path: `/api/v1/projects/${project.id}/boq/${line.id}`, watch: () => rowHash('projects.boq_items', line.id), after: 'absent' };
    },
  });
});

// 045 -------------------------------------------------------------------------
row('T-SEC-045', 'POST /projects/:projectId/change-orders', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const number = sec.code('CO', 30);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/${project.id}/change-orders`,
        body: { projectId: project.id, number, title: 'Additional scope, partitions', costImpact: RS(120_000) },
        watch: () => markerCount('projects.change_orders', sec.tenant.id, number),
        after: '1',
      };
    },
  });
});

// 046 -------------------------------------------------------------------------
row('T-SEC-046', 'POST /projects/:projectId/change-orders/:changeOrderId/submit', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const co = await makeChangeOrder(sec, project.id, false);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`,
        body: { expectedVersion: co.version },
        watch: () => colsHash('projects.change_orders', co.id, ['state', 'version', 'submitted_at']),
      };
    },
  });
});

// 047 -------------------------------------------------------------------------
row('T-SEC-047', 'POST /projects/:projectId/change-orders/:changeOrderId/decide', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    nobodyAllowed: true,
    refused: ['admin', 'manager', 'zero'],
    bugs: ['RPT-B-1', 'RPT-C-28'],
    prepare: async () => {
      const project = await makeProject(sec);
      const co = await makeChangeOrder(sec, project.id, true);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/projects/${project.id}/change-orders/${co.id}/decide`,
        body: { decision: 'approve', signedBy: 'Client MD', expectedVersion: co.version },
        // the change order's decision columns, and the contract value as the API derives it (what the plan says moves)
        watch: async () => {
          const value = await sec.call(sec.cred('admin'), 'GET', `/api/v1/projects/${project.id}/change-orders`);
          return `${await colsHash('projects.change_orders', co.id, ['state', 'decided_by', 'decided_at', 'version'])}|${JSON.stringify((value.body as Obj)['contract'])}`;
        },
      };
    },
  });
});

// 048 -------------------------------------------------------------------------
row('T-SEC-048', 'POST /projects/:projectId/drawings', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const drawingNo = sec.code('DWG', 40);
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/${project.id}/drawings`,
        body: { projectId: project.id, drawingNo, title: 'Reflected ceiling plan, level 3', category: 'interior', revision: 'R0' },
        watch: () => markerCount('projects.gfc_drawings', sec.tenant.id, drawingNo),
        after: '1',
      };
    },
  });
});

// 049 -------------------------------------------------------------------------
row('T-SEC-049', 'POST /projects/:projectId/drawings/:drawingId/withdraw', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const drawingNo = sec.code('DWG', 40);
      await sec.must('admin', 'POST', `/api/v1/projects/${project.id}/drawings`, { projectId: project.id, drawingNo, title: 'Reflected ceiling plan, level 3', category: 'interior', revision: 'R0' }, [200, 201], 'issue drawing');
      const drawingId = String(await db.value('SELECT id::text FROM projects.gfc_drawings WHERE project_id = $1 AND drawing_no = $2', [project.id, drawingNo]));
      return { method: 'POST', status: 200, path: `/api/v1/projects/${project.id}/drawings/${drawingId}/withdraw`, watch: () => colsHash('projects.gfc_drawings', drawingId, ['status']) };
    },
  });
});

const estimationBody = (itemName: string): Obj => ({ itemName, trade: 'Ceilings', uom: 'sqft', materialCost: RS(60), labourCost: RS(25), equipmentCost: RS(5), overheadBp: 1000, marginBp: 1500 });

// 050 -------------------------------------------------------------------------
row('T-SEC-050', 'POST /projects/estimation/items', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const itemName = sec.name('Gypsum false ceiling');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/projects/estimation/items',
        body: estimationBody(itemName),
        watch: () => markerCount('projects.estimation_items', sec.tenant.id, itemName),
        after: '1',
      };
    },
  });
});

// 051 -------------------------------------------------------------------------
row('T-SEC-051', 'DELETE /projects/estimation/items/:itemId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const itemName = sec.name('Gypsum false ceiling');
      await sec.must('admin', 'POST', '/api/v1/projects/estimation/items', estimationBody(itemName), 201, 'add estimation item');
      const itemId = String(await db.value('SELECT id::text FROM projects.estimation_items WHERE tenant_id = $1 AND item_name = $2', [sec.tenant.id, itemName]));
      return { method: 'DELETE', status: 204, path: `/api/v1/projects/estimation/items/${itemId}`, watch: () => rowHash('projects.estimation_items', itemId), after: 'absent' };
    },
  });
});

// 052 -------------------------------------------------------------------------
row('T-SEC-052', 'POST /projects/:projectId/takeoff', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const title = sec.name('Level 3 plan');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/projects/${project.id}/takeoff`,
        body: { projectId: project.id, title, floorName: 'Level 3' },
        watch: () => markerCount('projects.takeoff_sheets', sec.tenant.id, title),
        after: '1',
      };
    },
  });
});

// 053 -------------------------------------------------------------------------
row('T-SEC-053', 'PUT /projects/:projectId/takeoff/:sheetId/items', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const title = sec.name('Level 3 plan');
      await sec.must('admin', 'POST', `/api/v1/projects/${project.id}/takeoff`, { projectId: project.id, title, floorName: 'Level 3' }, [200, 201], 'open take-off sheet');
      const sheetId = String(await db.value('SELECT id::text FROM projects.takeoff_sheets WHERE project_id = $1 AND title = $2', [project.id, title]));
      // the version the sheet holds: a save over any other is refused as stale, and every caller here sends the real one
      const expectedVersion = Number(await db.value('SELECT version FROM projects.takeoff_sheets WHERE id = $1', [sheetId]));
      return {
        method: 'PUT',
        status: 200,
        path: `/api/v1/projects/${project.id}/takeoff/${sheetId}/items`,
        body: { items: [{ description: 'False ceiling, gypsum', uom: 'sqft', quantityWhole: 1250, quantityMillionths: 500_000, wastageBp: 500, costRate: RS(118), clientRate: RS(145) }], expectedVersion },
        watch: () => setHash(sec, 'projects.takeoff_items', 'sheet_id', sheetId),
      };
    },
  });
});

// 054 -------------------------------------------------------------------------
row('T-SEC-054', 'POST /projects/:projectId/team', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const project = await makeProject(sec);
      const member = await principalId(sec, sec.cred('engineer'));
      // `makeProject` puts the scoped logins on its team (ADR-0018): this one comes off, for the call to put back
      await sec.must('admin', 'DELETE', `/api/v1/projects/${project.id}/team/${member}`, undefined, 204, 'take the engineer off the team');
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot change project teams.',
        path: `/api/v1/projects/${project.id}/team`,
        body: { principalId: member, designation: 'Site engineer' },
        watch: () => membership(sec, project.id, member),
        after: '1',
      };
    },
  });
});

// 055 -------------------------------------------------------------------------
row('T-SEC-055', 'DELETE /projects/:projectId/team/:principalId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const project = await makeProject(sec);
      const member = await principalId(sec, sec.cred('engineer'));
      await sec.must('admin', 'POST', `/api/v1/projects/${project.id}/team`, { principalId: member, designation: 'Site engineer' }, [200, 201, 204], 'add team member');
      return { method: 'DELETE', status: 204, refusal: 'You cannot change project teams.', path: `/api/v1/projects/${project.id}/team/${member}`, watch: () => membership(sec, project.id, member), after: '0' };
    },
  });
});

