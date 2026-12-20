import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';

interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export type PaymentRequestStage = 'procurement' | 'finance' | 'director' | 'approved' | 'remitted' | 'rejected';

interface Review {
  at: string; actor: string; stage: string; decision: 'approve' | 'reject';
  amount: string; tds: string; reason: string;
}

export interface PaymentRequestRecord {
  readonly reviewedAmount: string | null;
  readonly decisions: Review[];
  readonly id: string;
  readonly requestNo: string;
  readonly vendorId: string;
  readonly vendorName: string;
  readonly projectId: string | null;
  readonly projectName: string;
  readonly purchaseOrderId: string | null;
  readonly poNumber: string;
  readonly poValue: string;
  readonly billId: string | null;
  readonly paymentMode: string;
  readonly requestedAmount: string;
  readonly tdsAmount: string;
  readonly netAmount: string;
  readonly stage: PaymentRequestStage;
  readonly utrReference: string;
  readonly paidOn: string | null;
  readonly posted: boolean;
  readonly remarks: string;
  readonly createdAt: string;
}

export interface PaymentRequestSummary {
  readonly totalAwaiting: string;
  readonly awaitingCount: number;
  readonly procurementTotal: string;
  readonly procurementCount: number;
  readonly financeTotal: string;
  readonly financeCount: number;
  readonly directorTotal: string;
  readonly directorCount: number;
  readonly totalApproved: string;
  readonly approvedCount: number;
  readonly pendingRemittanceTotal: string;
  readonly pendingRemittanceCount: number;
  readonly totalRemitted: string;
  readonly remittedCount: number;
  readonly totalTds: string;
}

type RequestRow = {
  reviewed_amount: string | null;
  decisions: Review[];
  id: string;
  request_no: string;
  vendor_id: string;
  vendor_name: string;
  project_id: string | null;
  project_name: string;
  purchase_order_id: string | null;
  po_number: string;
  po_value: string;
  bill_id: string | null;
  payment_mode: string;
  requested_amount: string;
  tds_amount: string;
  net_amount: string;
  stage: string;
  utr_reference: string;
  paid_on: string | null;
  posted: boolean;
  remarks: string;
  requested_by: string | null;
  created_at: string;
};

const COLUMNS = `reviewed_amount::text AS reviewed_amount, decisions, id, request_no, vendor_id, vendor_name, project_id, project_name,
                 purchase_order_id, po_number, po_value::text AS po_value, bill_id,
                 payment_mode, requested_amount::text AS requested_amount,
                 tds_amount::text AS tds_amount, net_amount::text AS net_amount,
                 stage, utr_reference, paid_on::text AS paid_on, posted, remarks,
                 created_by AS requested_by, created_at::text AS created_at`;

function toRecord(r: RequestRow): PaymentRequestRecord {
  return {
    id: r.id,
    reviewedAmount: r.reviewed_amount,
    decisions: r.decisions,
    requestNo: r.request_no,
    vendorId: r.vendor_id,
    vendorName: r.vendor_name,
    projectId: r.project_id,
    projectName: r.project_name,
    purchaseOrderId: r.purchase_order_id,
    poNumber: r.po_number,
    poValue: r.po_value,
    billId: r.bill_id,
    paymentMode: r.payment_mode,
    requestedAmount: r.requested_amount,
    tdsAmount: r.tds_amount,
    netAmount: r.net_amount,
    stage: r.stage as PaymentRequestStage,
    utrReference: r.utr_reference,
    paidOn: r.paid_on,
    posted: r.posted,
    remarks: r.remarks,
    createdAt: r.created_at,
  };
}

export async function listPaymentRequests(
  tx: TxLike,
  opts: { stage?: string | undefined } = {},
): Promise<{ items: PaymentRequestRecord[]; summary: PaymentRequestSummary }> {
  const stage = opts.stage?.trim() || null;
  const rows = await tx.query<RequestRow>(
    `SELECT ${COLUMNS}
       FROM finance.payment_requests
      WHERE ($1::text IS NULL OR stage = $1)
      ORDER BY created_at DESC, id DESC`,
    [stage],
  );

  const [agg] = await tx.query<{
    total_awaiting: string;
    awaiting_count: number;
    procurement_total: string;
    procurement_count: number;
    finance_total: string;
    finance_count: number;
    director_total: string;
    director_count: number;
    total_approved: string;
    approved_count: number;
    pending_remittance_total: string;
    pending_remittance_count: number;
    total_remitted: string;
    remitted_count: number;
    total_tds: string;
  }>(
    `SELECT
       COALESCE(SUM(net_amount) FILTER (WHERE stage IN ('procurement', 'finance', 'director')), 0)::text AS total_awaiting,
       COUNT(*) FILTER (WHERE stage IN ('procurement', 'finance', 'director'))::int AS awaiting_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage = 'procurement'), 0)::text AS procurement_total,
       COUNT(*) FILTER (WHERE stage = 'procurement')::int AS procurement_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage = 'finance'), 0)::text AS finance_total,
       COUNT(*) FILTER (WHERE stage = 'finance')::int AS finance_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage = 'director'), 0)::text AS director_total,
       COUNT(*) FILTER (WHERE stage = 'director')::int AS director_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage IN ('approved', 'remitted')), 0)::text AS total_approved,
       COUNT(*) FILTER (WHERE stage IN ('approved', 'remitted'))::int AS approved_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage = 'approved'), 0)::text AS pending_remittance_total,
       COUNT(*) FILTER (WHERE stage = 'approved')::int AS pending_remittance_count,
       COALESCE(SUM(net_amount) FILTER (WHERE stage = 'remitted'), 0)::text AS total_remitted,
       COUNT(*) FILTER (WHERE stage = 'remitted')::int AS remitted_count,
       COALESCE(SUM(tds_amount) FILTER (WHERE stage IN ('approved', 'remitted')), 0)::text AS total_tds
     FROM finance.payment_requests`,
  );

  return {
    items: rows.map(toRecord),
    summary: {
      totalAwaiting: agg?.total_awaiting ?? '0',
      awaitingCount: agg?.awaiting_count ?? 0,
      procurementTotal: agg?.procurement_total ?? '0',
      procurementCount: agg?.procurement_count ?? 0,
      financeTotal: agg?.finance_total ?? '0',
      financeCount: agg?.finance_count ?? 0,
      directorTotal: agg?.director_total ?? '0',
      directorCount: agg?.director_count ?? 0,
      totalApproved: agg?.total_approved ?? '0',
      approvedCount: agg?.approved_count ?? 0,
      pendingRemittanceTotal: agg?.pending_remittance_total ?? '0',
      pendingRemittanceCount: agg?.pending_remittance_count ?? 0,
      totalRemitted: agg?.total_remitted ?? '0',
      remittedCount: agg?.remitted_count ?? 0,
      totalTds: agg?.total_tds ?? '0',
    },
  };
}

export async function createPaymentRequest(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    readonly vendorId: string;
    readonly vendorName: string;
    readonly projectId?: string | null | undefined;
    readonly projectName?: string | undefined;
    readonly purchaseOrderId?: string | null | undefined;
    readonly poNumber?: string | undefined;
    readonly poValue?: string | undefined;
    readonly billId?: string | null | undefined;
    readonly paymentMode?: string | undefined;
    readonly requestedAmount: string;
    readonly tdsAmount?: string | undefined;
    readonly remarks?: string | undefined;
  },
): Promise<PaymentRequestRecord> {
  const id = randomUUID();
  const [countRow] = await tx.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM finance.payment_requests`);
  const seq = (countRow?.n ?? 0) + 1;
  const requestNo = `PRQ-${String(seq).padStart(4, '0')}`;
  const requested = BigInt(input.requestedAmount);
  const tds = BigInt(input.tdsAmount ?? '0');
  const net = requested > tds ? requested - tds : 0n;

  const [row] = await tx.query<RequestRow>(
    `INSERT INTO finance.payment_requests (
       tenant_id, id, request_no, vendor_id, vendor_name, project_id, project_name,
       purchase_order_id, po_number, po_value, bill_id, payment_mode,
       requested_amount, tds_amount, net_amount, stage, remarks, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'procurement', $16, $17)
     RETURNING ${COLUMNS}`,
    [
      ctx.tenantId,
      id,
      requestNo,
      input.vendorId,
      input.vendorName,
      input.projectId ?? null,
      input.projectName ?? '',
      input.purchaseOrderId ?? null,
      input.poNumber ?? '',
      input.poValue ?? '0',
      input.billId ?? null,
      input.paymentMode ?? 'NEFT',
      requested.toString(),
      tds.toString(),
      net.toString(),
      input.remarks ?? '',
      ctx.principal.id,
    ],
  );
  if (!row) throw new Error('insert payment request failed');
  return toRecord(row);
}

const NEXT_STAGE: Readonly<Record<string, PaymentRequestStage>> = {
  procurement: 'finance',
  finance: 'director',
  director: 'approved',
};

export async function decidePaymentRequest(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  input: { decision: 'approve' | 'reject'; expectedStage: string; approvedAmount?: string | undefined; tdsAmount?: string | undefined; reason?: string | undefined },
  approverRoles: readonly string[] = [],
): Promise<PaymentRequestRecord | null> {
  const [existing] = await tx.query<RequestRow>(
    `SELECT ${COLUMNS} FROM finance.payment_requests WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!existing) return null;

  const next = NEXT_STAGE[existing.stage];
  if (!next || existing.stage !== input.expectedStage) return null;
  const senior = approverRoles.some((role) => ['director', 'admin', 'super_admin'].includes(role));
  const role = existing.stage === 'procurement' ? 'proc' : existing.stage;
  if (!senior && !approverRoles.includes(role)) return null;

  const reject = input.decision === 'reject';
  if (!reject && existing.requested_by === ctx.principal.id && !approverRoles.includes('super_admin')) {
    return null;
  }
  const reason = input.reason?.trim() ?? '';
  if (reject && !reason) return null;
  const amount = reject ? existing.reviewed_amount ?? existing.requested_amount : input.approvedAmount;
  const tds = reject ? existing.tds_amount : input.tdsAmount;
  if (!amount || !tds || BigInt(amount) <= 0n || BigInt(amount) > BigInt(existing.requested_amount)
      || BigInt(tds) < 0n || BigInt(tds) > BigInt(amount)) return null;
  const stage = reject ? 'rejected' : senior ? 'approved' : next;
  const entry: Review = {
    at: new Date().toISOString(), actor: ctx.principal.id, stage: existing.stage,
    decision: input.decision, reason, amount, tds,
  };
  const [updated] = await tx.query<RequestRow>(
    `UPDATE finance.payment_requests
        SET stage = $2, reviewed_amount = CASE WHEN $2 = 'rejected' THEN reviewed_amount ELSE $4::bigint END,
            tds_amount = $5::bigint, net_amount = $4::bigint - $5::bigint,
            decisions = decisions || $6::jsonb,
            approved_by = CASE WHEN $2 = 'approved' THEN $3 ELSE approved_by END,
            updated_at = now()
      WHERE id = $1
      RETURNING ${COLUMNS}`,
    [id, stage, ctx.principal.id, amount, tds, JSON.stringify([entry])],
  );
  return updated ? toRecord(updated) : null;
}

export async function remitPaymentRequest(
  tx: TxLike,
  id: string,
  input: { readonly utrReference: string; readonly paidOn: string },
): Promise<PaymentRequestRecord | null> {
  const [updated] = await tx.query<RequestRow>(
    `UPDATE finance.payment_requests
        SET stage = 'remitted',
            utr_reference = $2,
            paid_on = $3::date,
            posted = true,
            updated_at = now()
      WHERE id = $1 AND stage = 'approved'
      RETURNING ${COLUMNS}`,
    [id, input.utrReference.trim(), input.paidOn],
  );
  return updated ? toRecord(updated) : null;
}

export async function postPaymentRequest(tx: TxLike, id: string): Promise<PaymentRequestRecord | null> {
  const [updated] = await tx.query<RequestRow>(
    `UPDATE finance.payment_requests
        SET posted = true, updated_at = now()
      WHERE id = $1 AND stage = 'remitted' AND NOT posted
      RETURNING ${COLUMNS}`,
    [id],
  );
  return updated ? toRecord(updated) : null;
}
