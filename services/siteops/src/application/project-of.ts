/**
 * Which project a record of this service belongs to (ADR-0018): the host's `authorize` asks before a route that
 * addresses one record runs, and answers 404 when the project is outside the caller's teams.
 *
 * `undefined`: no such record (or an id that cannot be one), left to the handler's own not-found. `null`: a record
 * that belongs to no project.
 */
interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SITEOPS_RECORD_KINDS = ['imprest', 'issue', 'recce', 'report'] as const;
export type SiteopsRecordKind = (typeof SITEOPS_RECORD_KINDS)[number];

const SQL: Record<SiteopsRecordKind, string> = {
  imprest: `SELECT project_id FROM siteops.imprest_requests WHERE id = $1`,
  issue: `SELECT project_id FROM siteops.site_issues WHERE id = $1`,
  recce: `SELECT project_id FROM siteops.site_recces WHERE id = $1`,
  report: `SELECT project_id FROM siteops.daily_reports WHERE id = $1`,
};

/** The project of one record of this service, read in the caller's transaction (tenant RLS applies). */
export async function projectOfSiteopsRecord(tx: TxLike, kind: SiteopsRecordKind, id: string): Promise<string | null | undefined> {
  if (!UUID.test(id)) return undefined;
  const rows = await tx.query<{ project_id: string | null }>(SQL[kind], [id]);
  const row = rows[0];
  return row === undefined ? undefined : row.project_id;
}
