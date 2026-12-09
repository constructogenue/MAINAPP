/**
 * Which project a record of this service belongs to (ADR-0018): the host's `authorize` asks before a route that
 * addresses one record runs, and answers 404 when the project is outside the caller's teams.
 *
 * `undefined`: no such record (or an id that cannot be one), left to the handler's own not-found. `null`: a record
 * that belongs to no project. A document or a task may belong to none.
 */
interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WORKFLOW_RECORD_KINDS = ['document', 'task'] as const;
export type WorkflowRecordKind = (typeof WORKFLOW_RECORD_KINDS)[number];

const SQL: Record<WorkflowRecordKind, string> = {
  document: `SELECT project_id FROM workflow.documents WHERE id = $1`,
  task: `SELECT project_id FROM workflow.tasks WHERE id = $1`,
};

/** The project of one record of this service, read in the caller's transaction (tenant RLS applies). */
export async function projectOfWorkflowRecord(tx: TxLike, kind: WorkflowRecordKind, id: string): Promise<string | null | undefined> {
  if (!UUID.test(id)) return undefined;
  const rows = await tx.query<{ project_id: string | null }>(SQL[kind], [id]);
  const row = rows[0];
  return row === undefined ? undefined : row.project_id;
}
