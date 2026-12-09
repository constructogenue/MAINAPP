import type { ReactNode } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import {
  Empty,
  ListCard,
  ListTable,
  load,
  Money,
  PageHeader,
  Pill,
  Refusal,
  Section,
  Stat,
  StatRow,
  UnreachableState,
  type Column,
  type Row,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { DeleteClientButton, EditClientForm } from '../forms';

export const metadata = { title: 'Client · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

const PROJECT_COLS: readonly Column[] = [
  { key: 'project', label: 'Project', p: 1 },
  { key: 'state', label: 'Stage', p: 2 },
  { key: 'contract', label: 'Contract value', p: 2, num: true },
];

const LEAD_COLS: readonly Column[] = [
  { key: 'lead', label: 'Lead', p: 1 },
  { key: 'stage', label: 'Stage', p: 2 },
  { key: 'value', label: 'Estimated value', p: 2, num: true },
];

export default async function ClientDetailPage({
  params,
}: {
  params: Promise<{ clientId: string }>;
}): Promise<ReactNode> {
  const { clientId } = await params;
  const api = await apiAsCaller();
  const res = await load(api, API_ROUTES.getClient, { params: { clientId } });

  if (res.kind === 'unreachable') return <UnreachableState />;
  if (res.kind === 'refused') {
    if (res.error.code === 'NOT_FOUND') notFound();
    return (
      <ListCard label="Client">
        <div className="card-b">
          <Refusal error={res.error} />
        </div>
      </ListCard>
    );
  }

  const client = res.data;

  const projectRows: Row[] = client.projects.map((p) => ({
    key: p.id,
    href: `/projects/${p.id}`,
    cells: [
      <span key="p">
        <Link href={`/projects/${p.id}`}>{p.name}</Link>
        <span className="sub">{p.code}</span>
      </span>,
      <Pill key="s" tone={p.state === 'in_progress' || p.state === 'won' ? 'ok' : 'idle'}>
        {p.state.replace(/_/g, ' ')}
      </Pill>,
      <Money key="c" wire={p.contractValue ?? p.originalValue ?? '0'} />,
    ],
  }));

  const leadRows: Row[] = client.leads.map((l) => ({
    key: l.id,
    href: `/crm/${l.id}`,
    cells: [
      <span key="l">
        <Link href={`/crm/${l.id}`}>{l.clientName}</Link>
        {l.city ? <span className="sub">{l.city}</span> : null}
      </span>,
      <Pill key="s" tone={l.stage === 'won' ? 'ok' : 'active'}>
        {l.stage.replace(/_/g, ' ')}
      </Pill>,
      <Money key="v" wire={l.estimatedValue} />,
    ],
  }));

  return (
    <>
      <PageHeader
        crumbs={[
          { href: '/clients', label: 'Clients' },
          { href: `/clients/${client.id}`, label: client.name },
        ]}
        title={client.name}
        sub={`${client.code}${client.gstin ? ` · GSTIN ${client.gstin}` : ''}${client.city ? ` · ${client.city}` : ''}`}
        primary={
          <div className="row">
            <DeleteClientButton clientId={client.id} name={client.name} />
            <Link className="btn" href="/settings/client-access">
              Invite to Client Portal
            </Link>
            <Link className="btn primary" href="/projects?new=1#new-project">
              New project
            </Link>
          </div>
        }
      />

      <StatRow>
        <Stat label="Status" value={client.status} text />
        <Stat label="Onboarding" value={client.onboardingStatus} text />
        <Stat label="Linked projects" value={String(client.projects.length)} />
        <Stat label="Linked leads" value={String(client.leads.length)} />
      </StatRow>

      <Section title="Client Profile & Billing Details" sub="Update GSTIN, PAN, billing address, payment terms, and onboarding status.">
        <EditClientForm client={client} />
      </Section>

      <Section title="Linked Projects" sub="All delivery projects connected to this client." bare>
        {client.projects.length === 0 ? (
          <Empty illustration="projects" title="No projects linked yet">
            Create a project or convert a won lead for this client.
          </Empty>
        ) : (
          <ListTable columns={PROJECT_COLS} rows={projectRows} label="Client projects" />
        )}
      </Section>

      <Section title="Linked Pre-Sales Leads" sub="CRM pipeline opportunities for this client." bare>
        {client.leads.length === 0 ? (
          <Empty illustration="search" title="No leads linked yet">
            Leads created with this client appear here.
          </Empty>
        ) : (
          <ListTable columns={LEAD_COLS} rows={leadRows} label="Client leads" />
        )}
      </Section>
    </>
  );
}
