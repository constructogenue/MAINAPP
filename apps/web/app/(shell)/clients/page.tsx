import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import {
  AppliedFilters,
  type Column,
  Empty,
  Icon,
  ListCard,
  ListTable,
  ListToolbar,
  load,
  Money,
  PageHeader,
  Pill,
  Refusal,
  type Row,
  Section,
  Stat,
  StatRow,
  UnreachableState,
} from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';
import { applied, listAddress } from '../../../lib/lists';
import { NewClientForm } from './forms';

export const metadata = { title: 'Clients · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

const BASE = '/clients';
const FILTER_KEYS = ['status', 'q'] as const;

const COLUMNS: readonly Column[] = [
  { key: 'client', label: 'Client', p: 1 },
  { key: 'contact', label: 'Contact', p: 3 },
  { key: 'gstin', label: 'GSTIN / City', p: 3 },
  { key: 'onboarding', label: 'Onboarding', p: 2 },
  { key: 'projects', label: 'Projects', p: 2, num: true },
  { key: 'value', label: 'Contract value', p: 2, num: true },
];

export default async function ClientsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const client = await apiAsCaller();

  const statusAsked = params['status'] ?? '';
  const statusFilter =
    statusAsked === 'active' || statusAsked === 'inactive' || statusAsked === 'onboarding' ? statusAsked : '';
  const q = (params['q'] ?? '').trim();

  const res = await load(client, API_ROUTES.listClients, {
    query: {
      limit: '100',
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(q ? { q } : {}),
    },
  });

  const { hrefFor, clearAll } = listAddress(BASE, params, FILTER_KEYS);

  if (res.kind === 'unreachable') return <UnreachableState />;

  const items = res.kind === 'ok' ? res.data.items : [];
  const summary = res.kind === 'ok' ? res.data.summary : undefined;
  const chips = applied(hrefFor, [
    { key: 'status', label: 'Status', value: statusFilter },
    { key: 'q', label: 'Search', value: q },
  ]);

  const rows: Row[] = items.map((c) => ({
    key: c.id,
    href: `/clients/${c.id}`,
    cells: [
      <span key="client">
        <Link href={`/clients/${c.id}`}>{c.name}</Link>
        <span className="sub">
          {c.code}
          {c.companyName && c.companyName !== c.name ? ` · ${c.companyName}` : ''}
        </span>
      </span>,
      <span key="contact">
        {c.contactPerson || '—'}
        {c.phone || c.email ? <span className="sub">{[c.phone, c.email].filter(Boolean).join(' · ')}</span> : null}
      </span>,
      <span key="gstin">
        {c.gstin || 'No GSTIN'}
        {c.city ? <span className="sub">{[c.city, c.state].filter(Boolean).join(', ')}</span> : null}
      </span>,
      <Pill
        key="onboarding"
        tone={c.onboardingStatus === 'completed' ? 'ok' : c.onboardingStatus === 'invited' ? 'active' : 'warn'}
      >
        {c.onboardingStatus === 'completed' ? 'Completed' : c.onboardingStatus === 'invited' ? 'Portal invited' : 'Pending'}
      </Pill>,
      String(c.projectCount ?? 0),
      <Money key="value" wire={c.totalContractValue ?? '0'} />,
    ],
  }));

  const statusTabs = (
    <nav className="subtabs" aria-label="Client status">
      {[
        ['', 'All'],
        ['active', 'Active'],
        ['onboarding', 'Onboarding'],
        ['inactive', 'Inactive'],
      ].map(([val, label]) => (
        <a key={val} href={hrefFor({ status: val || undefined })} {...(statusFilter === val ? { 'aria-current': 'page' as const } : {})}>
          {label}
        </a>
      ))}
    </nav>
  );

  const header = (
    <PageHeader
      crumbs={[{ href: '/clients', label: 'Clients' }]}
      title="Clients"
      help="Client master, GSTIN & billing details, onboarding status, and linked projects across Sales and Delivery."
      sub={
        summary ? (
          <>
            {summary.total} clients · {summary.active} active · <Money wire={summary.totalContractValue} /> total contract value
          </>
        ) : undefined
      }
      primary={
        <div className="row">
          <Link className="btn" href="/settings/client-access">
            Client portal access
          </Link>
          <Link className="btn primary" href={`${hrefFor({ new: '1' })}#new-client`}>
            <Icon name="plus" />
            New client
          </Link>
        </div>
      }
      tabs={statusTabs}
    />
  );

  if (res.kind === 'refused') {
    return (
      <>
        {header}
        <ListCard label="Clients">
          <div className="card-b">
            <Refusal error={res.error} />
          </div>
        </ListCard>
      </>
    );
  }

  return (
    <>
      {header}

      {summary ? (
        <StatRow>
          <Stat label="Total clients" value={String(summary.total)} />
          <Stat label="Active" value={String(summary.active)} />
          <Stat label="Onboarding pending" value={String(summary.onboarding)} />
          <Stat label="Client value" value={<Money wire={summary.totalContractValue} />} />
        </StatRow>
      ) : null}

      {params['new'] === '1' ? (
        <Section title="Register new client" sub="Create a client profile wired to CRM leads, projects, and client billing.">
          <div id="new-client">
            <NewClientForm />
          </div>
        </Section>
      ) : null}

      <ListCard
        label="Clients"
        toolbar={
          <ListToolbar
            formAction={BASE}
            search={{
              name: 'q',
              placeholder: 'Search client, GSTIN, city, contact…',
              value: q,
              label: 'Search clients',
            }}
            hidden={statusFilter ? { status: statusFilter } : {}}
          />
        }
        applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
      >
        {items.length === 0 ? (
          <Empty
            illustration="projects"
            title="No clients yet"
            action={
              <Link className="btn primary" href={`${hrefFor({ new: '1' })}#new-client`}>
                New client
              </Link>
            }
          >
            Register your first client or create a lead/project to populate the client directory.
          </Empty>
        ) : (
          <ListTable columns={COLUMNS} rows={rows} label="Clients" />
        )}
      </ListCard>
    </>
  );
}
