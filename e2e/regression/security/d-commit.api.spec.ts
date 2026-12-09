import { db, orderVersion, companyVersion } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { gstin, pan, todayIST } from '../support/ids';
import {
  RS,
  changedTables,
  countWhere,
  expect,
  makeLead,
  makePo,
  makeProject,
 
  tenantFingerprint,
  test,
  type Dsec,
  type Obj,
} from './_helpers-d';

/**
 * T-SEC-329 … 331: a write that answers a 4xx commits nothing. The handler's work is in the request's transaction
 * (`tenantMiddleware`), which rolled back only at 500 until RPT-D-2, so a service that did some of its writes and then
 * refused left those writes behind. Now only a refusal that says so (`keepRefusal`) commits.
 */

/** A lead at stage `won`, with no project. Today a lead is created at any stage (RPT-D-23); once that is closed a lead gets there by being converted. */
async function wonLead(d: Dsec): Promise<{ id: string; version: number }> {
  if (isOpen('RPT-D-23')) {
    const lead = await makeLead(d, 'won');
    return { id: String(lead.id), version: Number(lead.version) };
  }
  const lead = await makeLead(d, 'negotiation');
  const project = await makeProject(d);
  await d.must('sales', 'POST', `/api/v1/projects/leads/${lead.id}/convert`, { projectId: project.id, expectedVersion: lead.version }, [200, 201], 'convert the lead');
  return { id: String(lead.id), version: Number(await db.value('SELECT version FROM projects.leads WHERE id = $1', [lead.id])) };
}

test('T-SEC-329 · Refused handover of a Won lead still creates the project', { tag: ['@bug'] }, async ({ d }) => {
  const lead = await wonLead(d);
  const code = d.code('PRJ', 32);
  const handover = (): Promise<Awaited<ReturnType<Dsec['call']>>> =>
    d.call(d.cred('sales'), 'POST', `/api/v1/projects/leads/${lead.id}/handover`, {
      code,
      name: d.name('Handed-over project'),
      originalValue: RS(2_500_000),
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: true,
      loiDate: todayIST(),
      expectedVersion: lead.version,
    });
  // a Won lead is a converted one once RPT-D-23 is closed (a lead is won by being handed over), and a second handover says so
  const refusal = { code: 'CONFLICT', message: isOpen('RPT-D-23') ? 'a lead at stage won cannot be converted' : 'this lead has already been converted' };
  const first = await handover();
  expect(first.status, first.text).toBe(409);
  expect(first.body).toMatchObject(refusal);
  const projects = await countWhere('projects.projects', 'code', code);
  const retry = await handover();
  await bug(['RPT-D-2', 'CF-CRM-03'], {
    symptom: async () => {
      expect(projects, 'the refused handover left a project with that code').toBe('1');
      expect(await db.value('SELECT state FROM projects.projects WHERE tenant_id = $1 AND code = $2', [d.tenant.id, code]), 'an orphan project').toBe('won');
      expect(retry.status, retry.text).toBe(400);
      expect(retry.body, 'and a retry says the code is taken').toMatchObject({ code: 'VALIDATION_FAILED', message: 'A project already uses that code.' });
    },
    fixed: async () => {
      expect(projects, 'the refused handover created no project').toBe('0');
      expect(retry.status, 'the retry is refused for the same reason, not for a taken code').toBe(409);
      expect(retry.body).toMatchObject(refusal);
    },
  });
});

test('T-SEC-330 · Refused client decision still stores its evidence row', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const name = d.name('Concept layout, level 3');
  const deliverable = await d.must<Obj & { id: string }>('proc', 'POST', `/api/v1/design-build/deliverables/projects/${project.id}`, { name, stage: 'concept' }, [200, 201], 'add a deliverable that is not issued for review');
  const res = await d.call<Obj>(d.cred('admin'), 'POST', `/api/v1/design-build/client-actions/projects/${project.id}`, {
    subjectKind: 'deliverable',
    subjectId: deliverable.id,
    decision: 'approved',
    channel: 'email',
    saidBy: 'Client facilities head',
    decidedOn: todayIST(),
  });
  // a refusal by the record's state is a conflict (CF-RG-85)
  expect(res.status, res.text).toBe(409);
  expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'That deliverable has not been issued for review yet.' });
  expect(await db.value('SELECT status FROM projects.design_deliverables WHERE id = $1', [deliverable.id]), 'the deliverable did not move').toBe('draft');
  const rows = await db.many('SELECT recorded_by::text AS recorded_by, said_by, decision FROM projects.client_decisions WHERE project_id = $1', [project.id]);
  await bug(['RPT-D-2', 'CF-PRJ-02'], {
    symptom: async () => {
      expect(rows.length, 'a phantom decision was stored').toBe(1);
      expect(rows[0]).toMatchObject({ said_by: 'Client facilities head', decision: 'approved' });
      expect(rows[0]?.['recorded_by'], 'recorded by the admin who made the refused call').toBe(
        String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [d.tenant.id, d.cred('admin')])),
      );
    },
    fixed: async () => {
      expect(rows, 'a refused decision stored nothing').toEqual([]);
    },
  });
});

/** One refused or unguarded write, and the table it would change if it landed. */
interface Attempt {
  readonly label: string;
  readonly as: string;
  readonly method: 'POST' | 'PUT';
  readonly path: string;
  readonly body: Obj;
  /** The 403 the route answers today, when a guard exists. */
  readonly refused?: { code: string; message: string };
  /** The table the call would write, when no guard stops it today (RPT-B-1). */
  readonly writes?: string;
}

test('T-SEC-331 · Refused writes across the authz rows commit nothing', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: the plan reuses the route audit of section (a) (T-SEC-134), which diffs the database for every
  // refused call. That audit belongs to part a and is being rewritten, so this test makes its own diff: a hash of
  // every row the tenant holds in every tenant table, before and after each call (`tenantFingerprint`), over a
  // representative call per guard that exists and per route that has none yet.
  const seed = d.name('refused');
  const project = await makeProject(d);
  const attempts: Attempt[] = [
    { label: "company details, by a login with no role", as: d.cred('zero'), method: 'PUT', path: '/api/v1/settings/company', body: { expectedVersion: await companyVersion(d.tenant.id), address: seed }, refused: { code: 'FORBIDDEN', message: "You cannot change the organisation's details." } },
    { label: 'a trade package, by a login with no role', as: d.cred('zero'), method: 'POST', path: '/api/v1/settings/trade-packages', body: { code: d.code('TRD', 16), name: seed.slice(0, 80), sortOrder: 40 }, refused: { code: 'FORBIDDEN', message: 'You cannot change the trade list.' } },
    { label: 'a role, by a login with no role', as: d.cred('zero'), method: 'POST', path: '/api/v1/identity/roles', body: { key: d.roleKey(), label: 'Site coordinator' }, refused: { code: 'FORBIDDEN', message: 'Changing roles needs the "Manage people and roles" permission.' } },
    { label: 'a stock location, by a login with no role', as: d.cred('zero'), method: 'POST', path: '/api/v1/purchase-orders/stock/locations', body: { name: seed, kind: 'store' }, refused: { code: 'FORBIDDEN', message: 'You cannot register a stock location.' } },
    // proc holds Documents without `upload_document` (sales no longer reaches Documents: N-06)
    { label: 'an upload, by procurement', as: d.cred('proc'), method: 'POST', path: '/api/v1/workflow/documents/uploads', body: { fileName: `${d.code('DOC', 20)}.pdf`, contentType: 'application/pdf', sizeBytes: 100 }, refused: { code: 'FORBIDDEN', message: 'You cannot upload documents.' } },
    {
      label: 'a tax invoice, by procurement',
      as: d.cred('proc'),
      method: 'POST',
      path: '/api/v1/money/client-invoices',
      body: { projectId: project.id, invoiceDate: todayIST(), expectedOn: todayIST(), certifiedOn: todayIST(), description: seed, taxableAmount: RS(100_000), placeOfSupply: '29', clientGstin: gstin(seed, '29') },
      refused: { code: 'FORBIDDEN', message: 'You cannot raise invoices.' },
    },
    // no guard yet (RPT-B-1): a login with no role is let through
    { label: 'a vendor, by a login with no role', as: d.cred('zero'), method: 'POST', path: '/api/v1/purchase-orders/vendors', body: { name: seed, code: d.code('VEN', 32), gstin: gstin(seed, '29', 'F'), pan: pan(seed, 'F') }, writes: 'procurement.vendors' },
    { label: 'a lead, by a login with no role', as: d.cred('zero'), method: 'POST', path: '/api/v1/projects/leads', body: { clientName: seed, stage: 'lead', estimatedValue: RS(100_000), probabilityPct: 10 }, writes: 'projects.leads' },
  ];
  const po = await makePo(d, { state: 'pending' });
  attempts.push({ label: "an approval, by sales (the chain's stage names finance)", as: d.cred('sales'), method: 'POST', path: `/api/v1/purchase-orders/${po.id}/approve`, body: { expectedVersion: await orderVersion(po.id) }, refused: { code: 'FORBIDDEN', message: 'approval refused: not-entitled' } });

  for (const a of attempts) {
    const before = await tenantFingerprint(d.tenant.id);
    const res = await d.call<Obj>(a.as, a.method, a.path, a.body);
    const after = await tenantFingerprint(d.tenant.id);
    const changed = changedTables(before, after);
    if (a.refused !== undefined) {
      expect(res.status, `${a.label}: ${res.text.slice(0, 300)}`).toBe(403);
      expect(res.body, a.label).toMatchObject(a.refused);
      expect(changed, `${a.label}: a refused call changed no table`).toEqual([]);
    } else {
      await bug('RPT-B-1', {
        symptom: async () => {
          expect(res.status, `${a.label}: ${res.text.slice(0, 300)}`).toBe(201);
          expect(changed, `${a.label}: nothing refused it, so it wrote`).toEqual([a.writes]);
        },
        fixed: async () => {
          expect(res.status, a.label).toBe(403);
          expect(res.body, a.label).toMatchObject({ code: 'FORBIDDEN' });
          expect(changed, `${a.label}: a refused call changed no table`).toEqual([]);
        },
      });
    }
  }
});
