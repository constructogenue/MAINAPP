import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';

interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export interface ProjectInflowRecord {
  readonly id: string;
  readonly projectId: string;
  readonly receivedOn: string;
  readonly amount: string;
  readonly tdsDeducted: string;
  readonly mode: string;
  readonly reference: string;
  readonly notes: string;
  readonly createdAt: string;
}

type InflowRow = {
  id: string;
  project_id: string;
  received_on: string;
  amount: string;
  tds_deducted: string;
  mode: string;
  reference: string;
  notes: string;
  created_at: string;
};

const COLUMNS = `id, project_id, received_on::text AS received_on,
                 amount::text AS amount, tds_deducted::text AS tds_deducted,
                 mode, reference, notes, created_at::text AS created_at`;

function toRecord(r: InflowRow): ProjectInflowRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    receivedOn: r.received_on,
    amount: r.amount,
    tdsDeducted: r.tds_deducted,
    mode: r.mode,
    reference: r.reference,
    notes: r.notes,
    createdAt: r.created_at,
  };
}

export async function listProjectInflows(
  tx: TxLike,
  projectId: string,
): Promise<{ items: ProjectInflowRecord[]; totalAmount: string }> {
  const rows = await tx.query<InflowRow>(
    `SELECT ${COLUMNS}
       FROM finance.project_inflows
      WHERE project_id = $1
      ORDER BY received_on DESC, created_at DESC`,
    [projectId],
  );
  const [agg] = await tx.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount), 0)::text AS total
       FROM finance.project_inflows
      WHERE project_id = $1`,
    [projectId],
  );
  return { items: rows.map(toRecord), totalAmount: agg?.total ?? '0' };
}

export async function recordProjectInflow(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  input: {
    readonly receivedOn: string;
    readonly amount: string;
    readonly tdsDeducted?: string | undefined;
    readonly mode?: string | undefined;
    readonly reference?: string | undefined;
    readonly notes?: string | undefined;
  },
): Promise<ProjectInflowRecord> {
  const id = randomUUID();
  const [row] = await tx.query<InflowRow>(
    `INSERT INTO finance.project_inflows (
       tenant_id, id, project_id, received_on, amount, tds_deducted, mode, reference, notes, created_by
     ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10)
     RETURNING ${COLUMNS}`,
    [
      ctx.tenantId,
      id,
      projectId,
      input.receivedOn,
      input.amount,
      input.tdsDeducted ?? '0',
      input.mode ?? 'NEFT',
      input.reference ?? '',
      input.notes ?? '',
      ctx.principal.id,
    ],
  );
  if (!row) throw new Error('insert project inflow failed');
  return toRecord(row);
}
