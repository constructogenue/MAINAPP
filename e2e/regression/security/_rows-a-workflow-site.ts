import { activeChainId, db } from '../support/db';
import { todayIST } from '../support/ids';
import { bug } from '../support/known-bugs';
import {
  RS,
  authz,
  colsHash,
  countWhere,
  expect,
  expectRow,
  makeProject,
  markerCount,
  principalIdOf,
  rowHash,
  setHash,
  row,
  uploadDoc,
  uploadObject,
  type Sec,
} from './_helpers-a';

/**
 * T-SEC-056 … T-SEC-070: authorization on the workflow routes (tasks, the document vault, approval chains)
 * and the site-operations routes (plan 70, section (a)).
 */

async function makeTask(sec: Sec): Promise<{ id: string; title: string; version: number; assignedTo: string }> {
  const title = sec.name('Collect the glazing samples');
  const assignedTo = await principalIdOf(sec, 'proc');
  await sec.must('proc', 'POST', '/api/v1/workflow/tasks', { title, assignedTo, priority: 'medium', dueDate: todayIST() }, 201, 'create task');
  const row = await db.one('SELECT id::text AS id, version FROM workflow.tasks WHERE tenant_id = $1 AND title = $2', [sec.tenant.id, title]);
  return { id: String(row['id']), title, version: Number(row['version']), assignedTo };
}

// 056 -------------------------------------------------------------------------
row('T-SEC-056', 'POST /workflow/tasks', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const title = sec.name('Collect the glazing samples');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/workflow/tasks',
        body: { title, assignedTo: await principalIdOf(sec, 'proc'), priority: 'medium', dueDate: todayIST() },
        watch: () => markerCount('workflow.tasks', sec.tenant.id, title),
        after: '1',
      };
    },
  });
});

// 057 -------------------------------------------------------------------------
row('T-SEC-057', 'PATCH /workflow/tasks/:taskId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const task = await makeTask(sec);
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/workflow/tasks/${task.id}`,
        body: { title: `${task.title} (revised)`, assignedTo: task.assignedTo, priority: 'high', status: 'in_progress', expectedVersion: task.version },
        watch: () => rowHash('workflow.tasks', task.id),
        verify: () => expectRow('workflow.tasks', task.id, { title: `${task.title} (revised)`, priority: 'high', status: 'in_progress' }, 'the task'),
      };
    },
  });
});

// 058 -------------------------------------------------------------------------
row('T-SEC-058', 'DELETE /workflow/tasks/:taskId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const task = await makeTask(sec);
      return { method: 'DELETE', status: 204, path: `/api/v1/workflow/tasks/${task.id}`, watch: () => rowHash('workflow.tasks', task.id), after: 'absent' };
    },
  });
});

// 059 -------------------------------------------------------------------------
row('T-SEC-059', 'POST /workflow/documents/uploads', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    // proc: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'proc'],
    prepare: async () => ({
      method: 'POST',
      status: 201,
      refusal: 'You cannot upload documents.',
      path: '/api/v1/workflow/documents/uploads',
      body: { fileName: `${sec.code('DOC', 30)}.pdf`, contentType: 'application/pdf', sizeBytes: 1024 },
      // the route writes nothing in the database: it hands back a presigned form for object storage
      // an upload is staged at `tenants/<tenant id>/uploads/<uuid>` (`stagingKey`, services/workflow/src/domain/vault.ts); registration files it under `documents/` (RPT-C-31)
      check: (res) => {
        const key = res.body['objectKey'];
        expect(typeof key, 'the form carries an object key').toBe('string');
        expect(key, "under this tenant's prefix").toMatch(new RegExp(`^tenants/${sec.tenant.id}/uploads/[0-9a-f-]{36}$`));
        expect(String(res.body['url'])).toMatch(/^https?:\/\//);
      },
    }),
  });
});

// 060 -------------------------------------------------------------------------
row('T-SEC-060', 'POST /workflow/documents', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    // proc: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'proc'],
    prepare: async () => {
      const object = await uploadObject(sec);
      const project = await makeProject(sec);
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot upload documents.',
        path: '/api/v1/workflow/documents',
        body: { objectKey: object.objectKey, entityType: 'project', entityId: project.id, fileName: object.fileName, projectId: project.id },
        watch: () => markerCount('workflow.documents', sec.tenant.id, object.fileName),
        after: '1',
      };
    },
  });
});

// 061 -------------------------------------------------------------------------
row('T-SEC-061', 'DELETE /workflow/documents/:documentId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'docDeleter',
    refused: ['zero', 'admin', 'director'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const doc = await uploadDoc(sec, { entityType: 'project', entityId: project.id, projectId: project.id });
      return { method: 'DELETE', status: 204, path: `/api/v1/workflow/documents/${doc.id}`, watch: () => rowHash('workflow.documents', doc.id), after: 'absent' };
    },
  });
});

// 062 -------------------------------------------------------------------------
// The BOQ approval chain, so the purchase-order chain the other rows run through stays as it is.
row('T-SEC-062', 'PUT /workflow/chains/:entityType', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => ({
      method: 'PUT',
      status: 200,
      refusal: 'Changing an approval chain needs the "Change company settings" permission.',
      path: '/api/v1/workflow/chains/boq_schedule',
      body: { name: sec.name('BOQ approval'), stages: [{ name: 'Draft', sequence: 1, approverRole: 'finance', minApprovals: 1 }], expectedChainId: await activeChainId(sec.tenant.id, 'boq_schedule') },
      watch: () => setHash(sec, 'workflow.approval_chains', 'entity_type', 'boq_schedule'),
    }),
  });
});

// 063 -------------------------------------------------------------------------
row('T-SEC-063', 'POST /siteops/daily-reports', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const notes = sec.name('Ceiling grid complete on level 3');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/siteops/daily-reports',
        body: { projectId: project.id, reportDate: todayIST(), notes, manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 12 }] },
        watch: async () => `${await markerCount('siteops.daily_reports', sec.tenant.id, notes)}|${await countWhere(sec, 'siteops.daily_manpower', 'floor', 'Level 3')}`,
      };
    },
  });
});

/** `as` is the requester: a sanction by the same login would be refused as self-approval, whatever its role. */
async function requestImprest(sec: Sec, amountRupees = 10_000, as: 'site' | 'proc' = 'site'): Promise<{ id: string; version: number }> {
  const purpose = sec.name('Cash for sundry site expenses');
  await sec.must(as, 'POST', '/api/v1/siteops/imprest', { projectId: (await makeProject(sec)).id, purpose, amountRequested: RS(amountRupees) }, [200, 201], 'request imprest');
  const row = await db.one('SELECT id::text AS id, version FROM siteops.imprest_requests WHERE tenant_id = $1 AND purpose = $2', [sec.tenant.id, purpose]);
  return { id: String(row['id']), version: Number(row['version']) };
}

// 064 -------------------------------------------------------------------------
row('T-SEC-064', 'POST /siteops/imprest', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const purpose = sec.name('Cash for sundry site expenses');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/siteops/imprest',
        body: { projectId: project.id, purpose, amountRequested: RS(10_000) },
        watch: () => markerCount('siteops.imprest_requests', sec.tenant.id, purpose),
        after: '1',
      };
    },
  });
});

// 065 -------------------------------------------------------------------------
row('T-SEC-065', 'POST /siteops/imprest/:imprestId/sanction', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'finance',
    refused: ['zero', 'site'],
    bugs: ['RPT-B-1', 'RPT-C-6'],
    prepare: async () => {
      // raised by procurement, not by the refused `site` login: once the route is fixed, a request sanctioned by its own requester is a different refusal
      const imprest = await requestImprest(sec, 10_000, 'proc');
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/siteops/imprest/${imprest.id}/sanction`,
        body: { amountSanctioned: RS(10_000), expectedVersion: imprest.version },
        watch: () => colsHash('siteops.imprest_requests', imprest.id, ['amount_sanctioned', 'sanctioned_by', 'status', 'version']),
      };
    },
  });

  // step 3: finance sanctions ten times what was requested
  const imprest = await requestImprest(sec, 10_000, 'proc');
  const above = await sec.call(sec.cred('finance'), 'POST', `/api/v1/siteops/imprest/${imprest.id}/sanction`, { amountSanctioned: RS(100_000), expectedVersion: imprest.version });
  const sanctioned = async (): Promise<string | null> => {
    const v = await db.value<string | null>('SELECT amount_sanctioned::text FROM siteops.imprest_requests WHERE id = $1', [imprest.id]);
    return v;
  };
  await bug('RPT-C-6', {
    symptom: async () => {
      expect(above.status, `sanctioning above the request answers ${String(above.status)} today: ${above.text.slice(0, 200)}`).toBe(200);
      expect(await sanctioned()).toBe(RS(100_000));
    },
    fixed: async () => {
      expect(above.status).toBe(400);
      expect(await sanctioned()).toBeNull();
    },
  });
});

async function sanctionedImprest(sec: Sec): Promise<{ id: string; version: number }> {
  const imprest = await requestImprest(sec);
  await sec.must('finance', 'POST', `/api/v1/siteops/imprest/${imprest.id}/sanction`, { amountSanctioned: RS(10_000), expectedVersion: imprest.version }, [200, 201], 'sanction imprest');
  const version = Number(await db.value('SELECT version FROM siteops.imprest_requests WHERE id = $1', [imprest.id]));
  return { id: imprest.id, version };
}

// 066 -------------------------------------------------------------------------
row('T-SEC-066', 'POST /siteops/imprest/:imprestId/reconcile', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const imprest = await sanctionedImprest(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/siteops/imprest/${imprest.id}/reconcile`,
        body: { amountReconciled: RS(9_500), expectedVersion: imprest.version },
        watch: () => colsHash('siteops.imprest_requests', imprest.id, ['amount_reconciled', 'reconciled_by', 'status', 'version']),
      };
    },
  });
});

// 067 -------------------------------------------------------------------------
row('T-SEC-067', 'POST /siteops/measurements', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const description = sec.name('Partition wall, level 3');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/siteops/measurements',
        body: { projectId: project.id, description, uom: 'sqft', quantityWhole: 480, quantityMillionths: 0, signedByClient: 'Client site representative', measuredOn: todayIST() },
        watch: () => markerCount('siteops.measurement_records', sec.tenant.id, description),
        after: '1',
      };
    },
  });
});

// 068 -------------------------------------------------------------------------
row('T-SEC-068', 'POST /siteops/recces', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const observations = sec.name('Slab to slab height 3.2 m');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/siteops/recces',
        body: { projectId: project.id, recceOn: todayIST(), clientPresent: true, siteCondition: 'bare_shell', observations },
        watch: () => markerCount('siteops.site_recces', sec.tenant.id, observations),
        after: '1',
      };
    },
  });
});

// 069 -------------------------------------------------------------------------
row('T-SEC-069', 'POST /siteops/issues', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const title = sec.name('Glazing panel delivered cracked');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/siteops/issues',
        body: { projectId: project.id, title, severity: 'major' },
        watch: () => markerCount('siteops.site_issues', sec.tenant.id, title),
        after: '1',
      };
    },
  });
});

// 070 -------------------------------------------------------------------------
row('T-SEC-070', 'POST /siteops/issues/:issueId/resolve', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'manager',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const title = sec.name('Glazing panel delivered cracked');
      await sec.must('manager', 'POST', '/api/v1/siteops/issues', { projectId: project.id, title, severity: 'major' }, [200, 201], 'raise issue');
      const issueId = String(await db.value('SELECT id::text FROM siteops.site_issues WHERE tenant_id = $1 AND title = $2', [sec.tenant.id, title]));
      return {
        method: 'POST',
        status: 204,
        path: `/api/v1/siteops/issues/${issueId}/resolve`,
        body: { resolution: 'Panel replaced by the glazing vendor.' },
        watch: () => colsHash('siteops.site_issues', issueId, ['resolved_on', 'resolved_by', 'resolution']),
      };
    },
  });
});

