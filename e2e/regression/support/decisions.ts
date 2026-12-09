import { api, expectStatus } from './api';
import { db, sqlFixture } from './db';
import type { Tenant } from './tenants';

/**
 * The chains besides a purchase order's (J-12): a variation's review, a payment, a BOQ.
 *
 * Most rows that send a variation, pay a bill or order against a BOQ are about what comes after the chain, not the chain. So two ways
 * through, and which one a row takes is part of what it says:
 *
 * - `settleChain` is the real thing, through the routes, as whoever each step names: for a row about the chain, or one that follows a
 *   person through it.
 * - `past...` puts a subject where the chain would have left it, in SQL, with the reason beside it: for a fixture, in a tenant that may
 *   hold nobody the chain names. It moves no version, so a row's figures read as they did before there was a chain to go through.
 */

type Kind = 'change_order' | 'payment_request' | 'site_imprest' | 'boq_schedule';

interface WaitingItem {
  readonly kind: Kind;
  readonly id: string;
  readonly version: number;
  readonly stageName: string;
  readonly approverRole: string;
}

/** Approve at every step left, as whoever each step names in this tenant. Refuses to pass quietly if a step cannot be approved. */
export async function settleChain(tenant: Tenant, kind: Kind, id: string): Promise<void> {
  const admin = tenant.users['admin'];
  if (admin === undefined) throw new Error(`tenant ${tenant.slug} has no admin login to read the queue with`);
  for (let step = 0; step < 8; step += 1) {
    const queue = expectStatus(await api(admin).get<{ items: readonly WaitingItem[] }>('/api/v1/approvals/waiting'), 200, 'read the approvals queue');
    const item = queue.items.find((i) => i.kind === kind && i.id === id);
    if (item === undefined) return;
    const who = (tenant.users as Readonly<Record<string, string | undefined>>)[item.approverRole];
    if (who === undefined) throw new Error(`tenant ${tenant.slug} has no ${item.approverRole} login for ${item.stageName}`);
    expectStatus(
      await api(who).post(`/api/v1/approvals/${kind}/${id}/approve`, { expectedVersion: item.version }),
      200,
      `approve ${kind} ${id} at ${item.stageName}`,
    );
  }
  throw new Error(`${kind} ${id} was still waiting after eight steps`);
}

/** Decline at the step it waits at, as whoever that step names, with why. */
export async function declineChain(tenant: Tenant, kind: Kind, id: string, remarks: string): Promise<void> {
  const admin = tenant.users['admin'];
  if (admin === undefined) throw new Error(`tenant ${tenant.slug} has no admin login to read the queue with`);
  const queue = expectStatus(await api(admin).get<{ items: readonly WaitingItem[] }>('/api/v1/approvals/waiting'), 200, 'read the approvals queue');
  const item = queue.items.find((i) => i.kind === kind && i.id === id);
  if (item === undefined) throw new Error(`${kind} ${id} is not waiting for a decision`);
  const who = (tenant.users as Readonly<Record<string, string | undefined>>)[item.approverRole];
  if (who === undefined) throw new Error(`tenant ${tenant.slug} has no ${item.approverRole} login for ${item.stageName}`);
  expectStatus(await api(who).post(`/api/v1/approvals/${kind}/${id}/decline`, { expectedVersion: item.version, remarks }), 200, `decline ${kind} ${id} at ${item.stageName}`);
}

const ownerOf = async (sql: string, id: string): Promise<string> => String(await db.value(sql, [id]));

/** A sent variation, with the client: the firm's review is not this row's subject. */
export async function pastReview(changeOrderId: string): Promise<void> {
  const tenant = await ownerOf(`SELECT tenant_id::text FROM projects.change_orders WHERE id = $1`, changeOrderId);
  await sqlFixture(
    "a fixture past the firm's review: this row is about what happens once the client has it",
    tenant,
    `UPDATE projects.change_orders SET state = 'pending_client', submitted_at = now()
      WHERE tenant_id = $1::text::uuid AND id = $2 AND state = 'pending_review'`,
    [changeOrderId],
  );
}

/** A project's BOQ lines, orderable: "BOQ approval" is not this row's subject. */
export async function pastBoqApproval(projectId: string): Promise<void> {
  const tenant = await ownerOf(`SELECT tenant_id::text FROM projects.projects WHERE id = $1`, projectId);
  await sqlFixture(
    'a fixture past BOQ approval: this row is about what happens once the lines can be ordered against',
    tenant,
    `UPDATE projects.boq_items SET awaiting_approval = false WHERE tenant_id = $1::text::uuid AND project_id = $2`,
    [projectId],
  );
}

/**
 * A bill is paid on or after the day it was sent (D-07), and a fixture bill is sent today (India's calendar). One paid on an
 * earlier day is first given a submission on the day before it. A bill sent on or before the day it is paid is left as it is.
 */
export async function submittedBeforePayment(billId: string, paidOn: string): Promise<void> {
  // a date that is not one (2027-02-30, a test of its refusal) is the API's to refuse: nothing to plant before it
  const day = new Date(`${paidOn}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== paidOn) return;
  const tenant = await ownerOf(`SELECT tenant_id::text FROM procurement.vendor_bills WHERE id = $1`, billId);
  await sqlFixture(
    'a bill is paid on or after the day it was sent (D-07); its submission planted before the payment',
    tenant,
    `UPDATE procurement.vendor_bills SET submitted_at = (($3::date - 1) + time '10:30') AT TIME ZONE 'Asia/Kolkata'
      WHERE tenant_id = $1 AND id = $2 AND (submitted_at AT TIME ZONE 'Asia/Kolkata')::date > $3::date`,
    [billId, paidOn],
  );
}

/** An acknowledged bill, approved for payment at every step of its chain: the chain is not this row's subject. */
export async function pastPaymentChain(billId: string): Promise<void> {
  const tenant = await ownerOf(`SELECT tenant_id::text FROM procurement.vendor_bills WHERE id = $1`, billId);
  await sqlFixture(
    'a fixture past Payment approval: this row is about the payment, not the chain before it',
    tenant,
    `INSERT INTO workflow.approval_history
       (tenant_id, id, entity_type, entity_id, approval_round, stage_name, decision, approver_id, requester_id, remarks)
     SELECT $1::text::uuid, gen_random_uuid(), 'payment_request', $2, 1, s.name, 'approved', gen_random_uuid()::text, 'a fixture', 'a fixture'
       FROM workflow.approval_stages s
       JOIN workflow.approval_chains c ON c.tenant_id = s.tenant_id AND c.id = s.chain_id
       CROSS JOIN LATERAL generate_series(1, s.min_approvals) AS each_approver
      WHERE c.entity_type = 'payment_request' AND c.is_active`,
    [billId],
  );
}

/**
 * What staff read of a vendor's latest answer to an order (CF-PO-07): "Accepted by <vendor> on <day>", or "Rejected by the
 * vendor: <remarks>, on <day>" ("Rejected by the vendor on <day>" with no remarks, and a closing full stop of theirs not
 * doubled), the day in India. Built from the answer as stored, so a test pins the whole sentence, not a pattern of it.
 */
export async function vendorAnswerSaid(tenantId: string, orderId: string): Promise<string> {
  const r = await db.one(
    `SELECT a.decision, a.remarks, ((a.decided_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS day, v.name AS vendor
       FROM procurement.purchase_order_acceptances a
       JOIN procurement.purchase_orders o ON o.tenant_id = a.tenant_id AND o.id = a.purchase_order_id
       JOIN procurement.vendors v ON v.tenant_id = o.tenant_id AND v.id = o.vendor_id
      WHERE a.tenant_id = $1 AND a.purchase_order_id = $2
      ORDER BY a.decided_at DESC, a.id DESC
      LIMIT 1`,
    [tenantId, orderId],
  );
  const day = String(r['day']);
  if (r['decision'] === 'accepted') return `Accepted by ${String(r['vendor'])} on ${day}`;
  const why = String(r['remarks'] ?? '').trim().replace(/[.\s]+$/, '');
  return why === '' ? `Rejected by the vendor on ${day}` : `Rejected by the vendor: ${why}, on ${day}`;
}
