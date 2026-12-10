import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, DEFAULT_CHAINS } from '@cog/contracts';
import { apiAsCaller } from '../../../../lib/api';
import { Empty, Notice, PageHeader, Refusal, Section, Stepper, UnreachableState, load } from '@cog/design-system';
import { ChainForm } from '../forms';

/** The design's vocabulary for the entity types a chain can gate — never the raw enum. */
const ENTITY_TYPE_LABELS: Record<string, string> = {
  purchase_order: 'Purchase orders',
  payment_request: 'Payment requests',
  change_order: 'Change orders',
  boq_schedule: 'BOQ schedules',
  site_imprest: 'Site imprest',
};

function entityTypeLabel(entityType: string): string {
  return ENTITY_TYPE_LABELS[entityType] ?? entityType.replace(/_/g, ' ');
}

export const metadata = { title: 'Approval chains · Settings' };
export const dynamic = 'force-dynamic';

/** Settings › Approval steps — the hub's card, opened. */
const HEADER = <PageHeader crumbs={[{ href: '/settings', label: 'Settings' }]} title="Approval steps" sub="One chain of steps for the firm’s orders." />;

/**
 * The approval chains — the other half of what PO-13 was blocking.
 *
 * The engine has been complete since M1 and refused every decision for one
 * reason: nothing could write a chain, so `assertChainConfigured` found no
 * stages and failed closed. It was correct and useless. This screen is where a
 * chain comes from, and a provisional one is seeded when an organisation is
 * created so the refusal is not the first thing anybody meets.
 *
 * **One stage advances per approval, and no role is exempt.** The legacy loops
 * forward while the caller holds the next role and exempts `admin` and
 * `director` from the break, so one call from an administrator carries a
 * request through every stage of its chain (APPR-01). A three-stage approval
 * one person can satisfy alone is not a control.
 */
export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const client = await apiAsCaller();
  const [chains, roles] = await Promise.all([
    load(client, API_ROUTES.approvalChains, {}),
    load(client, API_ROUTES.listRoles, {}),
  ]);

  if (chains.kind === 'unreachable') return <UnreachableState />;
  if (chains.kind === 'refused') {
    return (
      <>
        {HEADER}
        <Section title="Approval steps">
          <Refusal error={chains.error} />
        </Section>
      </>
    );
  }

  const roleOptions =
    roles.kind === 'ok'
      ? roles.data.items
          .filter((role) => !role.retired)
          .map((role) => [role.key, role.label] as const)
      : [];
  const roleLabel = (key: string): string =>
    roleOptions.find(([value]) => value === key)?.[1] ?? (key === '' ? 'No role: decides nothing' : key);

  // Every entity type that HAS a chain, plus every one that could. A missing
  // chain is the interesting case — it refuses every approval — so it is shown
  // as an empty form rather than omitted.
  // The chain in force for each entity type. The list holds every version — a save
  // deactivates the old chain and inserts a new one, and the approvals desk shows
  // them all with their state — so only the active one may stand for its type
  // here: the form edits what is enforced, and saving it writes it (CF-RG-08).
  const configured = new Map(chains.data.items.filter((chain) => chain.isActive).map((chain) => [chain.entityType, chain]));
  const entityTypes = [
    ...new Set([...DEFAULT_CHAINS.map((c) => c.entityType), ...configured.keys()]),
  ];

  const activeType = entityTypes.includes(params['chain'] ?? '') ? (params['chain'] as string) : (entityTypes[0] ?? null);
  const chain = activeType === null ? undefined : configured.get(activeType);
  const fallback = activeType === null ? undefined : DEFAULT_CHAINS.find((c) => c.entityType === activeType);
  const stages = chain?.stages ?? fallback?.stages ?? [];

  return (
    <>
      {HEADER}
      {entityTypes.length === 0 || activeType === null ? (
        <Empty illustration="approvals" title="No chains">
          Nothing can be approved until one exists.
        </Empty>
      ) : (
        <>
          <nav className="subtabs" aria-label="Approval workflows">
            {entityTypes.map((entityType) => (
              <Link
                key={entityType}
                href={`/settings/approvals?chain=${encodeURIComponent(entityType)}`}
                {...(activeType === entityType ? { 'aria-current': 'page' as const } : {})}
              >
                {entityTypeLabel(entityType)}
              </Link>
            ))}
          </nav>

          <Section bare key={activeType} title={entityTypeLabel(activeType)}>
            <div className="card-b">
              {chain === undefined ? (
                <Notice tone="bad" title="No active approval chain">
                  Configure and save the stages below to enable approvals for {entityTypeLabel(activeType).toLowerCase()}.
                </Notice>
              ) : null}
              {stages.length === 0 ? null : (
                <Stepper
                  steps={stages.map((stage) => ({
                    label: stage.name,
                    note: `${roleLabel(stage.approverRole)} · ${stage.minApprovals} approver${stage.minApprovals === 1 ? '' : 's'}`,
                    state: 'later',
                  }))}
                />
              )}
              <ChainForm
                entityType={activeType}
                chainId={chain?.id ?? null}
                name={chain?.name ?? fallback?.name ?? ''}
                stages={stages}
                roles={roleOptions}
              />
            </div>
          </Section>
        </>
      )}
    </>
  );
}
