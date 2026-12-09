import type { TxLike } from './project-team.js';

/**
 * The project already holding a code, whatever its case (D-11): `QA-P1` and `qa-p1` are one code to a person, and a search
 * finds both. The unique constraint compares exactly, so this asks first, under a lock on the code itself, so two saves of
 * one code in two cases cannot both pass. Every writer of a project's code goes through it: New project and a lead's
 * handover (a code is not edited after). Returns the code as it is on file, or null when none holds it.
 *
 * A unique index on `lower(code)` would hold it in the database too, but it would refuse to build over a tenant whose
 * projects already include two codes differing in case, so the lock and the question hold the rule instead.
 */
export async function projectHoldingCode(tx: TxLike, tenantId: string, code: string): Promise<string | null> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('projects.projects.code:' || $1 || ':' || lower($2), 0))`, [
    tenantId,
    code,
  ]);
  const rows = await tx.query<{ code: string }>(`SELECT code FROM projects.projects WHERE lower(code) = lower($1) LIMIT 1`, [code]);
  return rows[0]?.code ?? null;
}
