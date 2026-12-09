import { searchPattern, type TenantTx } from '@cog/service-kit';

/**
 * The people a search names, by the name the screens show or the address behind it: the documents vault finds a file by who
 * uploaded it (D-09). People are identity's and documents workflow's, which may not read the other's tables, so the
 * composition root answers this and hands workflow the ids (`peopleNamed` in `workflowRoutes`), as it names records for the
 * activity log (`record-labels.ts`).
 *
 * Read in the request's own transaction, so only this tenant's people are found.
 */
export async function peopleNamed(tx: TenantTx, q: string): Promise<readonly string[]> {
  const pattern = searchPattern(q);
  if (pattern === null) return [];
  const rows = await tx.query<{ id: string }>(
    `SELECT id::text AS id FROM identity.principals WHERE display_name ILIKE $1 OR email ILIKE $1`,
    [pattern],
  );
  return rows.map((r) => r.id);
}
