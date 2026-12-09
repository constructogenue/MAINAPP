import { freshTenant, portalLogin } from '../support/tenants';
import { test, expect } from '../support/fixtures';
import { expectStatus, acceptOrder } from '../support/api';
import { activeChainId, db, grantsVersion, orderVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { isoDate, todayIST } from '../support/ids';
import {
  RS,
  cx,
  expectRefusal,
  makePo,
  makeProject,
  makeVendor,
  readWorld,
  setup,
  userOf,
  ENTITLEMENTS,
} from './_helpers-c';

/**
 * T-SEC part c, privilege changes by `manage_users` holders and project scoping (284, 285, 286).
 *
 * 284 and 285 change a tenant's own role grants and approval chain, so each runs in a tenant of its own.
 * 286 reads and (in the symptom) changes one BOQ line of the READ world's project X, and puts it back.
 */

const auditCount = async (tenantId: string): Promise<number> => Number(await db.value(`SELECT count(*) FROM workflow.audit_events WHERE tenant_id = $1`, [tenantId]));

interface AuditRow {
  readonly id: string;
  readonly action: string;
  readonly entityType: string;
}

const auditRows = async (tenantId: string): Promise<AuditRow[]> =>
  (await db.many(`SELECT id::text AS id, action, entity_type FROM workflow.audit_events WHERE tenant_id = $1`, [tenantId])).map((r) => ({
    id: String(r['id']),
    action: String(r['action']),
    entityType: String(r['entity_type']),
  }));

/** Rows in any identity/workflow table that looks like a pending role-grant request (none exists today). */
async function pendingGrantRequests(tenantId: string): Promise<number> {
  const tables = await db.many(
    `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('identity', 'workflow') AND table_name ~ '(grant|role).*(request|pending)|(request|pending).*(grant|role)'`,
  );
  let n = 0;
  for (const t of tables) n += Number(await db.value(`SELECT count(*) FROM ${String(t['table_schema'])}.${String(t['table_name'])} WHERE tenant_id = $1`, [tenantId]));
  return n;
}

test('T-SEC-284 · manage_users holder grants its own role any power (no ceiling), and nothing is audited', { tag: ['@bug'] }, async ({}, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const { as } = cx();
  const admin = as(userOf(tenant, 'admin'));
  const proc = setup(userOf(tenant, 'proc'));

  // a bill ready to pay: the vendor's own login submits it against an approved order, procurement acknowledges it
  const project = await makeProject(setup(userOf(tenant, 'admin')), 'SEC-284-PRJ', 'Koramangala fit-out');
  const vendor = await makeVendor(proc, 'SEC284VEN');
  const auditBeforePo = await auditCount(tenant.id);
  const po = await makePo(tenant, vendor.id, project.id);
  const auditedByApproval = (await auditCount(tenant.id)) - auditBeforePo;
  // the control: the audit trail records the order, raised, sent and approved by finance (each on it since RPT-E-3), so a
  // grant that leaves it unmoved is telling
  expect(auditedByApproval, 'audit events written raising, sending and approving the order').toBe(3);
  expect(
    (await db.many(`SELECT action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id = $2 ORDER BY occurred_at, action`, [tenant.id, po.id])).map((r) => String(r['action'])),
  ).toEqual(['purchase_order.created', 'purchase_order.submitted', 'purchase_order.approved']);
  const login = await portalLogin(tenant, 'vendor', vendor.id, 'sec 284 vendor');
  await acceptOrder(login.email, po.id);
  const bill = (
    await as(login.email).post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: 'SEC284-BILL-1', amountClaimed: RS(100_300), narrative: 'Running bill 1' })
  ).body;
  expect(typeof bill.id).toBe('string');
  // acknowledged by finance, who holds `approve_payment` (RPT-B-1's grant): the bill is the premise, not the subject
  const ack = await as(userOf(tenant, 'finance')).post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: isoDate(15) });
  expect(ack.status).toBe(200);
  const pay = { paidOn: todayIST(), reference: 'NEFT-SEC284-0001' };
  const payments = async () => Number(await db.value(`SELECT count(*) FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [tenant.id, bill.id]));

  // the administrator today holds no approve_payment: paying is refused (the premise of the row)
  expectRefusal(await admin.post(`/api/v1/money/bills/${bill.id}/pay`, pay), 403, 'FORBIDDEN', 'You cannot pay bills.', 'the administrator paying before any grant');
  expect(await payments()).toBe(0);
  const catalogue = await admin.get<{ items: Array<{ key: string; modules: string[]; actions: string[] }> }>('/api/v1/identity/roles');
  const role = catalogue.body.items.find((r) => r.key === 'admin');
  if (role === undefined) throw new Error('the admin role is not in the catalogue');
  expect(role.actions).not.toContain('approve_payment');
  const before = await auditCount(tenant.id);
  const auditedBefore = new Set((await auditRows(tenant.id)).map((r) => r.id));

  // the administrator widens its own role
  const grant = await admin.put('/api/v1/identity/roles/admin/grants', { modules: role.modules, actions: [...role.actions, 'approve_payment', 'approve_po'], expectedGrantsVersion: await grantsVersion(tenant.id, 'admin') });
  const afterGrant = await auditCount(tenant.id);
  const entitlements = await admin.get<{ actions: string[] }>(ENTITLEMENTS);
  const paid = await admin.post(`/api/v1/money/bills/${bill.id}/pay`, pay);

  await bug('RPT-C-7', {
    symptom: async () => {
      // Plan deviation: the plan says 204; the contract (okResponse) and the API answer 200 {ok: true}.
      expect(grant.status).toBe(200);
      expect(grant.body).toEqual({ ok: true });
      expect(entitlements.body.actions).toEqual(expect.arrayContaining(['approve_payment', 'approve_po']));
      expect(paid.status).toBe(201);
      expect(await payments()).toBe(1);
      // nothing was audited for the grant, though the audit trail does record an approval (the control above)
      expect(afterGrant - before, 'audit events written by the grant').toBe(0);
    },
    fixed: async () => {
      // the plan allows either fix: the grant is refused (403), or it becomes a request a second person must approve
      // (202, or a pending-request row read back)
      const refused = grant.status === 403;
      if (refused) {
        expect((grant.body as { code: string }).code).toBe('FORBIDDEN');
      } else {
        const pending = await pendingGrantRequests(tenant.id);
        expect(grant.status === 202 || pending > 0, `a two-person rule: 202 or a pending-request row (got ${String(grant.status)}, ${String(pending)} pending rows; ${grant.text.slice(0, 160)})`).toBe(true);
      }
      // either way the administrator does not hold the power, and cannot pay
      expect(entitlements.body.actions).not.toContain('approve_payment');
      expect(entitlements.body.actions).not.toContain('approve_po');
      expectRefusal(paid, 403, 'FORBIDDEN', 'You cannot pay bills.', 'paying after the grant was refused or only requested');
      expect(await payments()).toBe(0);
      // and the attempt is audited: the refused change, or the request for it. Matched on what the row is about
      // (its action or entity names a role or a grant), not on a count of any audit row.
      const written = (await auditRows(tenant.id)).filter((r) => !auditedBefore.has(r.id));
      const aboutGrant = written.filter((r) => /role|grant/i.test(`${r.action} ${r.entityType}`));
      expect(aboutGrant, refused ? 'the refused grant is recorded' : 'the request for the grant is recorded').toHaveLength(1);
    },
  });
});

test('T-SEC-285 · An approval stage with an empty approver role lets any staff approve', { tag: ['@bug'] }, async ({}, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin', 'proc', 'finance', 'zero']);
  const { as } = cx();
  const admin = as(userOf(tenant, 'admin'));
  const project = await makeProject(setup(userOf(tenant, 'admin')), 'SEC-285-PRJ', 'Whitefield lab interiors');
  const vendor = await makeVendor(setup(userOf(tenant, 'proc')), 'SEC285VEN');
  const state = async (id: string) => String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));

  // the default chain first: a login holding no role is refused, so a later success is the chain's doing
  const baseline = await makePo(tenant, vendor.id, project.id, 'pending');
  // on the team, so what answers is the chain and not the project scope (ADR-0018)
  const zeroId = String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, userOf(tenant, 'zero')]));
  expectStatus(await setup(userOf(tenant, 'admin')).post(`/api/v1/projects/${project.id}/team`, { principalId: zeroId }), [200, 201], 'put the login with no role on the team');
  const refused = await as(userOf(tenant, 'zero')).post(`/api/v1/purchase-orders/${baseline.id}/approve`, { expectedVersion: await orderVersion(baseline.id) });
  expectRefusal(refused, 403, 'FORBIDDEN', 'approval refused: not-entitled', 'a login with no role approving under the default chain');
  expect(await state(baseline.id)).toBe('pending_approval');

  const chain = await admin.put<{ id: string; entityType: string }>('/api/v1/workflow/chains/purchase_order', {
    name: 'Anyone may approve',
    stages: [{ name: 'Anyone', sequence: 1, approverRole: '', minApprovals: 1 }],
    expectedChainId: await activeChainId(tenant.id, 'purchase_order'),
  });
  const order = await makePo(tenant, vendor.id, project.id, 'pending');
  const approve = await as(userOf(tenant, 'zero')).post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) });

  await bug('RPT-C-7', {
    symptom: async () => {
      expect(chain.status).toBe(200);
      expect(chain.body.entityType).toBe('purchase_order');
      expect(approve.status, approve.text.slice(0, 160)).toBe(200);
      expect(await state(order.id)).toBe('approved');
    },
    fixed: async () => {
      expect(chain.status).toBe(400);
      expect((chain.body as unknown as { code: string }).code).toBe('VALIDATION_FAILED');
      expect(chain.text).toContain('approverRole');
      // the default chain stands, and a login holding no role still approves nothing
      expectRefusal(approve, 403, 'FORBIDDEN', 'approval refused: not-entitled', 'a login with no role approving under the chain that stands');
      expect(await state(order.id)).toBe('pending_approval');
    },
  });
});

test('T-SEC-286 · Staff are not scoped to projects: a site engineer not on project X reads and changes X', { tag: ['@bug'] }, async () => {
  const w = await readWorld();
  const { as } = cx();
  const engineer = as(w.engineer);
  const admin = as(w.admin);
  const itemId = w.boqLine.id;
  const line = async () => db.one(`SELECT description, rate::text AS rate, version FROM projects.boq_items WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, itemId]);
  const current = await line();

  // the engineer is on Y and not on X
  expect(await db.value(`SELECT count(*)::int FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, [w.tenant.id, w.projectY.id, w.engineerId])).toBe(1);
  expect(await db.value(`SELECT count(*)::int FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, [w.tenant.id, w.projectX.id, w.engineerId])).toBe(0);
  // what scoping looks like where it exists: the team read answers 404 to a non-member
  const team = await engineer.get(`/api/v1/projects/${w.projectX.id}/team`);
  expect(team.status, `GET /projects/X/team as a non-member: ${team.text.slice(0, 120)}`).toBe(404);
  // and a member's read of their own project works, so a 404 below is the scope and not the route
  const own = await engineer.get<{ items: unknown[] }>(`/api/v1/projects/${w.projectY.id}/boq`);
  expect(own.status).toBe(200);

  const boq = await engineer.get<{ items: Array<{ id: string }> }>(`/api/v1/projects/${w.projectX.id}/boq`);
  const invoices = await engineer.get<{ count: number; items: Array<{ id: string }> }>(`/api/v1/money/client-invoices?projectId=${w.projectX.id}`);
  const changed = {
    section: 'Partitions',
    itemNo: 1,
    description: 'Changed by an engineer who is not on the project',
    uom: 'sqm',
    quantityWhole: 10,
    quantityMillionths: 0,
    rate: '125000',
    expectedVersion: Number(current['version']),
  };
  const patch = await engineer.patch(`/api/v1/projects/${w.projectX.id}/boq/${itemId}`, changed);
  const after = await line();

  // ADR-0018: one call per way a route names its project, each with a control on Y that the engineer does reach
  // - lists: the unfiltered invoice list, the projects list and the switcher leave X out, and keep Y
  const allInvoices = await engineer.get<{ items: Array<{ id: string; projectId: string }> }>('/api/v1/money/client-invoices');
  const projects = await engineer.get<{ items: Array<{ id: string }> }>('/api/v1/projects?limit=200');
  const mine = await engineer.get<{ mine: string[]; recent: string[] }>('/api/v1/shell/my-projects');
  // - a record that names its project through its parent: an order on X, and one on Y
  const orderX = await makePo(w.tenant, w.vendor.vendorId, w.projectX.id, 'draft', w.admin);
  const orderY = await makePo(w.tenant, w.vendor.vendorId, w.projectY.id, 'draft', w.admin);
  const readOrderX = await engineer.get(`/api/v1/purchase-orders/${orderX.id}`);
  const readOrderY = await engineer.get(`/api/v1/purchase-orders/${orderY.id}`);
  // - a record named by type (comments): X's BOQ line, and Y itself
  const commentsX = await engineer.get(`/api/v1/records/boq_item/${itemId}/comments`);
  const commentsY = await engineer.get(`/api/v1/records/project/${w.projectY.id}/comments`);
  // - a body that names the project: a task on X is refused, one on Y is made
  const taskOn = (projectId: string) => engineer.post<{ id: string }>('/api/v1/workflow/tasks', { title: 'Check the partition lines', projectId, assignedTo: w.engineerId });
  const taskX = await taskOn(w.projectX.id);
  const taskY = await taskOn(w.projectY.id);

  // the read of the invoice has something to return: the administrator, who sees all of the tenant, sees it: the premise
  const seen = await admin.get<{ items: Array<{ id: string }> }>(`/api/v1/money/client-invoices?projectId=${w.projectX.id}`);
  expect(seen.body.items.map((i) => i.id), 'the invoice exists on X').toContain(w.invoice.id);

  let failure: unknown;
  let restored: { status: number; text: string; description: string } | undefined;
  try {
    await bug('RPT-C-13', {
      symptom: async () => {
        expect(boq.status).toBe(200);
        expect(boq.body.items.map((i) => i.id)).toContain(itemId);
        expect(invoices.status).toBe(200);
        // project X's invoice, by its exact id
        expect(invoices.body.items.map((i) => i.id)).toEqual([w.invoice.id]);
        expect(invoices.body.count).toBe(1);
        expect(patch.status).toBe(200);
        expect(after['description']).toBe('Changed by an engineer who is not on the project');
        expect(Number(after['version'])).toBe(Number(current['version']) + 1);
      },
      fixed: async () => {
        // "Not here.": the answer another tenant's record gets, so the scope does not confirm that X exists (ADR-0018)
        for (const [what, res] of [
          ['the BOQ read', boq],
          ['the invoices read, filtered to X', invoices],
          ['the BOQ write', patch],
          ["X's order", readOrderX],
          ["the comments on X's BOQ line", commentsX],
          ['a task on X', taskX],
        ] as const) {
          expectRefusal(res, 404, 'NOT_FOUND', 'Not here.', what);
        }
        expect(after).toEqual(current);
        expect(await db.value(`SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1 AND project_id = $2`, [w.tenant.id, w.projectX.id]), 'no task on X').toBe(0);
        // the lists leave X out and keep Y
        expect(allInvoices.status).toBe(200);
        expect(allInvoices.body.items.map((i) => i.id), 'the unfiltered invoice list').not.toContain(w.invoice.id);
        expect(allInvoices.body.items.every((i) => i.projectId !== w.projectX.id)).toBe(true);
        expect(projects.status).toBe(200);
        expect(projects.body.items.map((p) => p.id)).toContain(w.projectY.id);
        expect(projects.body.items.map((p) => p.id)).not.toContain(w.projectX.id);
        expect(mine.status).toBe(200);
        expect(mine.body.mine).toEqual([w.projectY.id]);
        expect(mine.body.recent).not.toContain(w.projectX.id);
        // the controls: everything the engineer's own project holds still answers
        expect(readOrderY.status, readOrderY.text.slice(0, 160)).toBe(200);
        expect(commentsY.status, commentsY.text.slice(0, 160)).toBe(200);
        expect(taskY.status, taskY.text.slice(0, 160)).toBe(201);
      },
    });
  } catch (e) {
    failure = e;
  } finally {
    // put the shared line back, as the administrator, whatever happened
    // Plan deviation: the plan has no restore step. The shared line is changed by the symptom, so it is put back,
    // and the restore is asserted (200) and read back, so a failed restore cannot leave the world dirty unseen.
    if (after['description'] !== current['description']) {
      // collected, not asserted here: an assertion in a `finally` would hide the `bug()` error above
      const restore = await admin.patch(`/api/v1/projects/${w.projectX.id}/boq/${itemId}`, { ...changed, description: String(current['description']), expectedVersion: Number(after['version']) });
      restored = { status: restore.status, text: restore.text, description: String((await line())['description']) };
    }
  }
  // the original error first, then the restore's own result
  const restoreBad = restored !== undefined && (restored.status !== 200 || restored.description !== current['description']);
  if (failure !== undefined) {
    if (!restoreBad || restored === undefined) throw failure;
    throw new Error(`${failure instanceof Error ? failure.message : String(failure)}

AND the restore of the shared BOQ line failed: ${String(restored.status)} ${restored.text.slice(0, 160)}`);
  }
  if (restored !== undefined) {
    expect(restored.status, `restoring the BOQ line: ${restored.text.slice(0, 160)}`).toBe(200);
    expect(restored.description, 'the line is back as it was').toBe(current['description']);
  }
});
