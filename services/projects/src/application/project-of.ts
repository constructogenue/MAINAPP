import type { TxLike } from './project-team.js';

/**
 * Which project a record of this service belongs to (ADR-0018): the host's `authorize` asks before a route that
 * addresses one record runs, and answers 404 when the project is outside the caller's teams.
 *
 * `undefined`: no such record (or an id that cannot be one), left to the handler's own not-found. `null`: a record
 * that belongs to no project. A record a child of another reaches its project through the parent.
 */
export type RecordProject = string | null | undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROJECT_RECORD_KINDS = [
  'project',
  'brief',
  'deliverable',
  'handoverItem',
  'joineryStage',
  'milestone',
  'selection',
  'substitution',
  'warrantyCase',
  'changeOrder',
  'boqItem',
] as const;
export type ProjectRecordKind = (typeof PROJECT_RECORD_KINDS)[number];

const SQL: Record<ProjectRecordKind, string> = {
  project: `SELECT id AS project_id FROM projects.projects WHERE id = $1`,
  brief: `SELECT project_id FROM projects.client_briefs WHERE id = $1`,
  deliverable: `SELECT project_id FROM projects.design_deliverables WHERE id = $1`,
  handoverItem: `SELECT project_id FROM projects.handover_items WHERE id = $1`,
  joineryStage: `SELECT p.project_id FROM projects.joinery_stages s
                   JOIN projects.joinery_packages p ON p.tenant_id = s.tenant_id AND p.id = s.package_id
                  WHERE s.id = $1`,
  milestone: `SELECT project_id FROM projects.delivery_milestones WHERE id = $1`,
  selection: `SELECT project_id FROM projects.room_selections WHERE id = $1`,
  substitution: `SELECT r.project_id FROM projects.selection_substitutions s
                   JOIN projects.room_selections r ON r.tenant_id = s.tenant_id AND r.id = s.selection_id
                  WHERE s.id = $1`,
  warrantyCase: `SELECT project_id FROM projects.warranty_cases WHERE id = $1`,
  changeOrder: `SELECT project_id FROM projects.change_orders WHERE id = $1`,
  boqItem: `SELECT project_id FROM projects.boq_items WHERE id = $1`,
};

/** The project of one record of this service, read in the caller's transaction (tenant RLS applies). */
export async function projectOfRecord(tx: TxLike, kind: ProjectRecordKind, id: string): Promise<RecordProject> {
  if (!UUID.test(id)) return undefined;
  const rows = await tx.query<{ project_id: string | null }>(SQL[kind], [id]);
  const row = rows[0];
  return row === undefined ? undefined : row.project_id;
}
