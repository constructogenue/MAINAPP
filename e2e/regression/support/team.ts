import { expectStatus, api } from './api';
import { db } from './db';

/**
 * The default roles that reach only the projects whose team they are on (ADR-0018, RPT-C-13): a tenant provisioned
 * for the suite gives every other default role `see_all_projects`.
 */
export const SCOPED_ROLES = ['manager', 'site', 'engineer', 'designer'] as const;

/**
 * Put the tenant's scoped staff logins on a project's team, through the Team route, as the tenant's administrator.
 *
 * Every shared project helper calls this, so a test that acts as the manager, site, engineer or designer on a
 * project a helper made does so as a member, which is how the product is used. A test about who is NOT on a project
 * (T-SEC-286) makes its project without a helper, or takes a login off the team.
 *
 * It takes only the project: most helpers are handed an API client, not a tenant, so the tenant, its administrator
 * and its scoped logins are read from the database (read only; the write is the route's).
 */
export async function teamUp(projectId: string): Promise<void> {
  const tenantId = await db.value<string>(`SELECT tenant_id::text FROM projects.projects WHERE id = $1`, [projectId]);
  const manager = await db.maybe(
    `SELECT email FROM identity.principals
      WHERE tenant_id = $1 AND kind = 'staff' AND disabled_at IS NULL AND roles && ARRAY['admin', 'director']::text[]
      ORDER BY ('admin' = ANY(roles)) DESC, email
      LIMIT 1`,
    [tenantId],
  );
  const scoped = await db.many(
    `SELECT id::text AS id, email FROM identity.principals
      WHERE tenant_id = $1 AND kind = 'staff' AND disabled_at IS NULL AND roles && $2::text[]
        AND NOT EXISTS (SELECT 1 FROM projects.project_members m WHERE m.tenant_id = $1 AND m.project_id = $3 AND m.principal_id = identity.principals.id)
      ORDER BY email`,
    [tenantId, [...SCOPED_ROLES], projectId],
  );
  if (scoped.length === 0) return;
  if (manager === undefined) {
    throw new Error(`teamUp: tenant ${tenantId} has scoped logins but no administrator or director to add them to project ${projectId}`);
  }
  const admin = api(String(manager['email']));
  for (const p of scoped) {
    expectStatus(
      await admin.post(`/api/v1/projects/${projectId}/team`, { principalId: String(p['id']) }),
      [200, 201],
      `put ${String(p['email'])} on project ${projectId}`,
    );
  }
}
