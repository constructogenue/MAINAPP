import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../lib/api';
import { Empty, PageHeader, Refusal, Section, UnreachableState, load } from '@cog/design-system';
import { AddRoleForm, RoleGrantsForm } from '../forms';

export const metadata = { title: 'Roles · Settings' };
export const dynamic = 'force-dynamic';

/** Settings › Roles — firm-wide role & permission matrix. */
const HEADER = (
  <PageHeader
    crumbs={[{ href: '/settings', label: 'Settings' }]}
    title="Roles & permissions"
    sub="Select a role to configure which screens and actions it can access."
    primary={
      <Link className="btn primary" href="/settings/roles?new=1">
        + Add role
      </Link>
    }
  />
);

export default async function RolesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const roles = await load(await apiAsCaller(), API_ROUTES.listRoles, {});

  if (roles.kind === 'unreachable') return <UnreachableState />;
  if (roles.kind === 'refused') {
    return (
      <>
        {HEADER}
        <Section title="Roles">
          <Refusal error={roles.error} />
        </Section>
      </>
    );
  }

  const live = roles.data.items.filter((role) => !role.retired);
  const adding = params['new'] === '1';
  const activeRole = live.find((r) => r.key === params['role']) ?? live[0] ?? null;

  return (
    <>
      {HEADER}

      {adding ? (
        <Section bare title="Add a role" action={<Link className="btn sm" href="/settings/roles">Cancel</Link>}>
          <div className="card-b">
            <AddRoleForm />
          </div>
        </Section>
      ) : null}

      {live.length === 0 ? (
        <Empty illustration="documents" title="No roles">
          Add your first role above to configure permissions.
        </Empty>
      ) : (
        <>
          <nav className="subtabs" aria-label="Select role">
            {live.map((role) => (
              <Link
                key={role.key}
                href={`/settings/roles?role=${encodeURIComponent(role.key)}`}
                {...(activeRole?.key === role.key ? { 'aria-current': 'page' as const } : {})}
              >
                {role.label}
              </Link>
            ))}
          </nav>

          {activeRole ? (
            <Section bare key={activeRole.key} title={activeRole.label}>
              <div className="card-b">
                <RoleGrantsForm
                  roleKey={activeRole.key}
                  label={activeRole.label}
                  status={activeRole.status}
                  modules={activeRole.modules}
                  actions={activeRole.actions}
                  grantsVersion={activeRole.grantsVersion}
                />
              </div>
            </Section>
          ) : null}
        </>
      )}
    </>
  );
}
