import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import {
  Empty,
  Icon,
  ListCard,
  ListTable,
  Money,
  PageHeader,
  Pill,
  Refusal,
  Stat,
  StatRow,
  UnreachableState,
  load,
  type Column,
  type Row,
} from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';

export const metadata = { title: 'BOQ · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

const COLS: readonly Column[] = [
  { key: 'project', label: 'Project', p: 1 },
  { key: 'client', label: 'Client', p: 3 },
  { key: 'state', label: 'Stage', p: 2 },
  { key: 'contract', label: 'Contract value', p: 2, num: true },
  { key: 'action', label: '', p: 2 },
];

export default async function FirmBoqPage(): Promise<ReactNode> {
  const res = await load(await apiAsCaller(), API_ROUTES.listProjects, { query: { limit: '200' } });

  if (res.kind === 'unreachable') return <UnreachableState />;
  if (res.kind === 'refused') {
    return (
      <ListCard label="BOQ">
        <div className="card-b">
          <Refusal error={res.error} />
        </div>
      </ListCard>
    );
  }

  const projects = res.data.items;
  const activeCount = projects.filter((p) => p.state === 'in_progress' || p.state === 'won').length;

  const rows: Row[] = projects.map((p) => ({
    key: p.id,
    href: `/projects/${p.id}/boq`,
    cells: [
      <span key="p">
        <Link href={`/projects/${p.id}/boq`}>{p.name}</Link>
        <span className="sub">{p.code}</span>
      </span>,
      p.clientName || '—',
      <Pill key="s" tone={p.state === 'in_progress' || p.state === 'won' ? 'ok' : 'idle'}>
        {p.state.replace(/_/g, ' ')}
      </Pill>,
      <Money key="v" wire={p.contractValue ?? '0'} />,
      <Link key="go" className="btn sm" href={`/projects/${p.id}/boq`}>
        Open BOQ
      </Link>,
    ],
  }));

  return (
    <>
      <PageHeader
        crumbs={[{ href: '/projects', label: 'Projects' }]}
        title="Bill of Quantities (BOQ)"
        help="Select a project to manage its BOQ sections, quantities, rates, and approvals."
        primary={
          <Link className="btn primary" href="/projects?new=1">
            <Icon name="plus" />
            New project
          </Link>
        }
      />

      <StatRow>
        <Stat label="Projects" value={String(projects.length)} />
        <Stat label="Active / Won" value={String(activeCount)} />
      </StatRow>

      <ListCard label="Project BOQs">
        {projects.length === 0 ? (
          <Empty
            illustration="projects"
            title="No projects yet"
            action={
              <Link className="btn primary" href="/projects?new=1">
                Create first project
              </Link>
            }
          >
            Create a project to build its BOQ, takeoff, and purchase orders.
          </Empty>
        ) : (
          <ListTable columns={COLS} rows={rows} label="Project BOQs" />
        )}
      </ListCard>
    </>
  );
}
