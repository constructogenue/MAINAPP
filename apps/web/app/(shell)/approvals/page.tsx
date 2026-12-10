import { myEntitlements } from '../../../lib/may-export';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, type BlockedApprovalsStat, type DecisionKind, type WaitingDecision } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import { AppliedFilters, Empty, KebabMenu, ListCard, ListPager, ListTable, ListToolbar, Money, MoneyExact, Notice, PageHeader, Pill, RecordPane, Refusal, Section, Stat, StatRow, Steps, UnreachableState, load, type Column, type Row } from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';
import { columnsIn, terms } from '../../../lib/terms';
import { drawSteps } from '../../../lib/approval-steps';
import { applied, listAddress } from '../../../lib/lists';
import { namesFor } from '../../../lib/names';
import { DecisionPane, WaitingDecisionForm } from './forms';

export const metadata = { title: 'Approvals · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/**
 * Approvals — `docs/design/09-money.html`, "Approvals — the queue".
 *
 * *Clear what is waiting on you, oldest first, without opening each order.*
 *
 * The queue is the server's (`blockedApprovals`, `waitingDecisions`): every
 * order at a stage awaiting a decision, then what the other chains hold (a
 * variation, a payment, an imprest request, a BOQ: J-12), with its stage, how
 * long it has waited and who holds the role that clears it. The list on the
 * pattern; the one beside it (`?order=`, `?decision=`) with its figure, its
 * facts, its steps and the decision — approve, or decline with a reason. A
 * decision that lands opens the next, so the queue advances without a click.
 * Pinned at both levels in the sidebar with its count. Tasks is its second tab.
 *
 * **The queue is the tenant's, not filtered to the caller's role**: the
 * server names who a stage waits on; inventing that filter from
 * `myEntitlements` would fake what the server refuses to.
 */
const BASE = '/approvals';
const FILTER_KEYS = ['step', 'vendor'] as const;
const VALUE = 'Clear what is waiting on you, oldest first, without opening each order.';

const COLUMNS: readonly Column[] = [
  { key: 'order', label: 'Order', p: 1 },
  { key: 'vendor', label: 'Vendor', p: 3 },
  { key: 'project', label: 'Project', p: 3 },
  { key: 'step', label: 'Step', p: 2 },
  { key: 'waiting', label: 'Waiting', p: 2, num: true },
  { key: 'total', label: 'Total', p: 2, num: true },
];

/** The queue's first two heads once it holds more than orders: an order's words would be wrong for the rest. */
const MIXED_COLUMNS: readonly Column[] = [
  { key: 'order', label: 'Waiting', p: 1 },
  { key: 'vendor', label: 'About', p: 3 },
  ...COLUMNS.slice(2).map((c) => (c.key === 'waiting' ? { ...c, label: 'For' } : c)),
];

const KIND_WORD: Readonly<Record<DecisionKind, string>> = {
  change_order: 'Variation',
  payment_request: 'Payment',
  site_imprest: 'Imprest',
  boq_schedule: 'BOQ',
};

/** Where the whole record is, for "open in full". */
function fullHrefOf(i: WaitingDecision): string {
  switch (i.kind) {
    case 'change_order':
      return `/projects/${i.projectId ?? ''}/change-orders`;
    case 'payment_request':
      return `/money/bills?view=due&bill=${i.id}`;
    case 'site_imprest':
      return `/site-controls?projectId=${i.projectId ?? ''}`;
    case 'boq_schedule':
      return `/projects/${i.id}/boq`;
  }
}

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }): Promise<ReactNode> {
  const params = await searchParams;
  const client = await apiAsCaller();

  const [t, chains, blocked, waiting, me] = await Promise.all([
    terms(),
    load(client, API_ROUTES.approvalChains, {}),
    load(client, API_ROUTES.blockedApprovals, {}),
    // everything else a configured chain holds: a variation, a payment, an imprest request, a BOQ (J-12)
    load(client, API_ROUTES.waitingDecisions, {}),
    myEntitlements(),
  ]);
  // every decision needs `approve_po` on the server: without it the pane says so instead of offering buttons. The queue
  // itself stays the tenant's (above); this is whether the caller may press, not what they see.
  const mayDecide = me.kind === 'ok' && me.data.actions.includes('approve_po');
  const { hrefFor, clearAll } = listAddress(BASE, params, FILTER_KEYS);

  if (blocked.kind === 'unreachable') return <UnreachableState />;

  const tabs = (
    <nav className="subtabs" aria-label="Views">
      <a href="/approvals" aria-current="page">
        Approvals
      </a>
      <a href="/tasks">Tasks</a>
    </nav>
  );
  const queue = blocked.kind === 'ok' ? blocked.data : null;
  const others = waiting.kind === 'ok' ? waiting.data.items : [];
  // the server's count and figure across all of it, so no screen adds money
  const all = waiting.kind === 'ok' ? waiting.data : queue;
  const counted = all?.count ?? null;
  const onlyOrders = others.length === 0;
  const header = (
    <PageHeader
      crumbs={[{ href: '/', label: 'Today' }]}
      title="Approvals"
      help={VALUE}
      sub={counted === null ? undefined : counted === 0 ? 'nothing is waiting, on any project' : <>{counted} {onlyOrders ? (counted === 1 ? 'order' : 'orders') : counted === 1 ? 'decision' : 'decisions'} waiting, on every project · oldest first</>}
      actions={
        <Link className="btn" href="/settings/approvals">
          Approval steps
        </Link>
      }
      more={<KebabMenu sortHrefs={[]} refreshHref={hrefFor({})} />}
      tabs={tabs}
    />
  );

  if (blocked.kind === 'refused' && onlyOrders) {
    return (
      <>
        {header}
        <ListCard label="Waiting for you">
          <div className="card-b">
            <Refusal error={blocked.error} />
          </div>
        </ListCard>
      </>
    );
  }
  const items = blocked.kind === 'ok' ? blocked.data.items : [];
  const q = { items, count: all?.count ?? items.length, total: all?.total ?? '0', oldestDays: all?.oldestDays ?? null, owners: all?.owners ?? [] };

  // the step and vendor filters are the page's: the queue read takes none, and the count line says so
  const stepFilter = params['step'] ?? '';
  const vendorFilter = params['vendor'] ?? '';
  const steps = [...new Set([...q.items.map((i) => i.stageName), ...others.map((i) => i.stageName)].filter((s) => s !== ''))].sort();
  const vendorOf = (i: WaitingDecision): string | null => (i.kind === 'payment_request' ? i.detail : null);
  const vendorsHere = [...new Set([...q.items.map((i) => i.vendorName), ...others.map(vendorOf)].filter((v): v is string => v !== null))].sort();
  const shown = q.items.filter((i) => (stepFilter === '' || i.stageName === stepFilter) && (vendorFilter === '' || i.vendorName === vendorFilter));
  const chips = applied(hrefFor, [
    { key: 'step', label: 'Step', value: stepFilter },
    { key: 'vendor', label: t.vendor, value: vendorFilter },
  ]);

  const otherKey = (i: WaitingDecision): string => `${i.kind}:${i.id}`;
  const shownOthers = others.filter((i) => (stepFilter === '' || i.stageName === stepFilter) && (vendorFilter === '' || vendorOf(i) === vendorFilter));

  // the pane holds one: the one asked for, else the first; after a decision the next one opens
  const askedOther = others.find((i) => otherKey(i) === params['decision']);
  const selected = askedOther !== undefined ? undefined : (q.items.find((i) => i.id === params['order']) ?? shown[0]);
  const openOther = askedOther ?? (selected === undefined ? shownOthers[0] : undefined);
  // the person asked for this record, or the page opened the first by itself: a narrow screen shows the queue then (CF-RG-98)
  const paneChosen = askedOther !== undefined || q.items.some((i) => i.id === params['order']);
  const hrefOfOther = (i: WaitingDecision): string => `/approvals?decision=${encodeURIComponent(otherKey(i))}`;
  const entries: readonly string[] = [...shown.map((i) => `/approvals?order=${i.id}`), ...shownOthers.map(hrefOfOther)];
  const openAt = entries.indexOf(selected !== undefined ? `/approvals?order=${selected.id}` : openOther !== undefined ? hrefOfOther(openOther) : '');
  const nextAfter = entries[openAt + 1] ?? entries[openAt - 1] ?? '/approvals';
  const [approval, deviations, whoami, rated] =
    selected === undefined
      ? [null, null, null, null]
      : await Promise.all([
          // the selected order's steps, decided by workflow: this screen draws them
          load(client, API_ROUTES.purchaseOrderApprovalSteps, { params: { id: selected.id } }),
          load(client, API_ROUTES.listRateDeviations, { query: { purchaseOrderId: selected.id, limit: '200' } }),
          load(client, API_ROUTES.whoami, {}),
          // the order against its agreed rates, as the server reads it (J-15-RATE): an order no line of which was priced against
          // an agreed rate has nothing to be above, and is never told "no line above an agreed rate"
          load(client, API_ROUTES.getPurchaseOrder, { params: { id: selected.id } }),
        ]);
  // who decided each step, by name: a lookup for those ids, not the directory (RPT-C-12)
  const named = await namesFor(client, approval !== null && approval.kind === 'ok' ? (approval.data.steps ?? []).map((s) => s.decidedBy) : []);
  const nameOf = new Map([...named].map(([id, n]) => [id, n.name] as const));

  const otherSteps = openOther === undefined ? null : await load(client, API_ROUTES.decisionSteps, { params: { entityType: openOther.kind, entityId: openOther.id } });
  const namedOther = await namesFor(client, otherSteps !== null && otherSteps.kind === 'ok' ? (otherSteps.data.steps ?? []).map((s) => s.decidedBy) : []);

  const orderRows: Row[] = shown.map((i) => ({
    key: i.id,
    href: hrefFor({ order: i.id }),
    open: selected !== undefined && i.id === selected.id,
    mine: true,
    selectLabel: i.number,
    cells: [
      <span key="o">{i.number}</span>,
      <span key="v">{i.vendorName ?? <span className="muted">—</span>}</span>,
      <span key="p" className="nowrap">
        {i.projectCode ?? <span className="muted">No project</span>}
      </span>,
      <Pill key="s" tone="waiting">
        {i.stageName === '' ? 'No stage resolved' : i.stageName}
      </Pill>,
      <span key="w">
        {i.days} {i.days === 1 ? 'day' : 'days'}
      </span>,
      <MoneyExact key="t" wire={i.gross} />,
    ],
    detail: (
      <>
        {i.vendorName ?? '—'} · {i.projectCode ?? 'no project'}
      </>
    ),
  }));
  const otherRows: Row[] = shownOthers.map((i) => ({
    key: otherKey(i),
    href: hrefFor({ decision: otherKey(i) }),
    open: openOther !== undefined && otherKey(openOther) === otherKey(i),
    mine: true,
    selectLabel: i.title,
    cells: [
      <span key="o">{KIND_WORD[i.kind]}: {i.title}</span>,
      <span key="v">{i.detail ?? <span className="muted">—</span>}</span>,
      <span key="p" className="nowrap">
        {i.projectCode ?? <span className="muted">No project</span>}
      </span>,
      <Pill key="s" tone="waiting">
        {i.stageName}
      </Pill>,
      <span key="w">
        {i.days} {i.days === 1 ? 'day' : 'days'}
      </span>,
      i.amount === null ? <span key="t" className="muted">—</span> : <MoneyExact key="t" wire={i.amount} />,
    ],
    detail: (
      <>
        {i.detail ?? '—'} · {i.projectCode ?? 'no project'}
      </>
    ),
  }));
  const rows: Row[] = [...orderRows, ...otherRows];

  const toolbar = (
    <ListToolbar
      formAction={BASE}
      compact={selected !== undefined}
      filters={[
        {
          key: 'step',
          label: 'Step',
          value: stepFilter === '' ? null : stepFilter,
          control: (
            <div className="field">
              <label htmlFor="f-step">Step</label>
              <select id="f-step" name="step" defaultValue={stepFilter}>
                <option value="">All</option>
                {steps.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          ),
        },
        {
          key: 'vendor',
          label: t.vendor,
          value: vendorFilter === '' ? null : vendorFilter,
          control: (
            <div className="field">
              <label htmlFor="f-vendor">{t.vendor}</label>
              <select id="f-vendor" name="vendor" defaultValue={vendorFilter}>
                <option value="">All</option>
                {vendorsHere.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          ),
        },
      ]}
    />
  );

  const body =
    q.count === 0 ? (
      <Empty illustration="approvals" title="Nothing is waiting">
        Every order, variation, payment, imprest request and BOQ is either decided or has not been sent for approval yet.
      </Empty>
    ) : rows.length === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No order matches ${chips.length === 1 ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {chips.length === 1 ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {chips.map((c) => `${c.label} ${c.value}`).join(' · ')}. Widen it, or drop one.
      </Empty>
    ) : (
      <ListTable label="Waiting for you" columns={onlyOrders ? columnsIn(COLUMNS, t) : MIXED_COLUMNS} rows={rows} />
    );

  let pane: ReactNode = undefined;
  if (selected !== undefined) {
    const drawn = drawSteps(approval !== null && approval.kind === 'ok' ? approval.data.steps : null, (id) => nameOf.get(id) ?? 'someone no longer here');
    pane = (
      <RecordPane
        title={selected.number}
        status={<Pill tone="waiting">Waiting for approval</Pill>}
        sub={
          <>
            {selected.vendorName ?? '—'} · {selected.projectCode ?? 'no project'} · at {selected.stageName === '' ? 'no stage' : selected.stageName}
          </>
        }
        backHref={hrefFor({ order: undefined })}
        closeHref={hrefFor({ order: undefined })}
        fullHref={`/purchase-orders/${selected.id}`}
      >
        <div className="figbox">
          <div className="fig">
            <MoneyExact wire={selected.gross} />
          </div>
        </div>
        <dl className="kv">
          <dt>Sent for approval</dt>
          <dd>
            {selected.raisedBy ?? <span className="muted">not a person on file</span>} · {selected.days} {selected.days === 1 ? 'day' : 'days'} ago
          </dd>
          <dt>Rates</dt>
          <dd>
            {rated !== null && rated.kind === 'ok' && rated.data.rateCheck === 'none' ? (
              <span className="muted">No line priced against an agreed rate</span>
            ) : deviations === null || deviations.kind !== 'ok' || rated === null || rated.kind !== 'ok' ? (
              <span className="muted">The rate check could not be read</span>
            ) : deviations.data.items.length === 0 ? (
              <span className="muted">No line above an agreed rate</span>
            ) : (
              deviations.data.items.map((dev) => (
                <div key={`${dev.purchaseOrderId}:${String(dev.lineNo)}`}>
                  <Pill tone="warn">Above agreed rate</Pill> line {dev.lineNo}, by {formatBasisPoints(dev.excessBp)}
                </div>
              ))
            )}
          </dd>
        </dl>
        <p className="u-strong">Approval steps</p>
        {drawn === null ? <p className="muted">No approval chain is configured, so every decision is refused rather than let through by default.</p> : <Steps steps={drawn} />}
        <DecisionPane key={selected.id} orderId={selected.id} version={selected.version} after={nextAfter} mayDecide={mayDecide || (me.kind === 'ok' && me.data.actions.includes('manage_users'))} ownOrder={!(me.kind === 'ok' && me.data.actions.includes('manage_users')) && whoami !== null && whoami.kind === 'ok' && whoami.data.principalId === selected.requesterId} />
      </RecordPane>
    );
  }

  if (openOther !== undefined) {
    const drawn = drawSteps(otherSteps !== null && otherSteps.kind === 'ok' ? otherSteps.data.steps : null, (id) => namedOther.get(id)?.name ?? 'someone no longer here');
    pane = (
      <RecordPane
        title={openOther.title}
        status={<Pill tone="waiting">Waiting for approval</Pill>}
        sub={
          <>
            {KIND_WORD[openOther.kind]} · {openOther.projectCode ?? 'no project'} · at {openOther.stageName}
          </>
        }
        backHref={hrefFor({})}
        closeHref={hrefFor({})}
        fullHref={fullHrefOf(openOther)}
      >
        {openOther.amount === null ? null : (
          <div className="figbox">
            <div className="fig">
              <MoneyExact wire={openOther.amount} />
            </div>
          </div>
        )}
        <dl className="kv">
          <dt>About</dt>
          <dd>{openOther.detail ?? <span className="muted">Not stated</span>}</dd>
          <dt>Raised by</dt>
          <dd>
            {openOther.raisedBy ?? <span className="muted">not a person on file</span>} · {openOther.days} {openOther.days === 1 ? 'day' : 'days'} waiting
          </dd>
          {openOther.kind === 'site_imprest' ? (
            <>
              <dt>Sanction</dt>
              <dd>Approving sanctions what was asked. To sanction less, use the form on the imprest page.</dd>
            </>
          ) : null}
        </dl>
        <p className="u-strong">Approval steps</p>
        {drawn === null ? <p className="muted">No approval chain is configured, so every decision is refused rather than let through by default.</p> : <Steps steps={drawn} />}
        <WaitingDecisionForm
          key={otherKey(openOther)}
          kind={openOther.kind}
          id={openOther.id}
          version={openOther.version}
          after={nextAfter}
          mine={openOther.mine}
          mayDecide={openOther.mayDecide}
          approverRole={openOther.approverRole}
        />
      </RecordPane>
    );
  }

  return (
    <>
      {header}

      {/* the engine treats an inactive chain as none, and a chain belongs to one kind of record: the orders on this desk are refused
          unless a purchase-order chain is active, whatever other chains are (CF-RG-55) */}
      {chains.kind === 'ok' && !chains.data.items.some((c) => c.entityType === 'purchase_order' && c.isActive) ? (
        <Notice tone="warn" title="No approval chain is active for orders, so every decision on an order is refused">
          Order approval rules have not been configured yet. Set the approval steps for purchase orders under Settings › Approvals.
        </Notice>
      ) : null}

      <StatRow n={3}>
        <Stat label="Waiting for approval" value={q.count === 0 ? '0' : <Money wire={q.total} />} note={onlyOrders ? `${String(q.count)} ${q.count === 1 ? 'order' : 'orders'}` : `${String(q.count)} ${q.count === 1 ? 'decision' : 'decisions'} · the figure is what would go out`} disc={{ hue: 'purple', icon: 'tray' }} />
        <Stat label="Oldest waiting" {...(q.oldestDays === null ? { value: 'Nothing', text: true } : { value: `${String(q.oldestDays)} ${q.oldestDays === 1 ? 'day' : 'days'}` })} note={q.oldestDays === null ? 'nothing is waiting' : 'since it was sent for approval'} disc={{ hue: 'yellow', icon: 'due' }} />
        <OwnersStat owners={q.owners} />
      </StatRow>

      <div data-hero>
        <ListCard
          label="Waiting for you"
          toolbar={q.count === 0 ? undefined : toolbar}
          applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
          pager={q.count === 0 ? undefined : <ListPager from={rows.length === 0 ? 0 : 1} to={rows.length} total={chips.length > 0 ? rows.length : q.count} unit="orders" perPage={q.count === 0 ? 1 : q.count} prevHref={null} nextHref={null} {...(chips.length > 0 ? { filteredFrom: q.count } : {})} />}
          {...(pane === undefined ? {} : { pane, paneChosen })}
        >
          {body}
        </ListCard>
      </div>

      {chains.kind === 'ok' && chains.data.items.length > 0 ? (
        <Section title="Configured chains" sub={`${String(chains.data.items.length)} ${chains.data.items.length === 1 ? 'chain' : 'chains'}`} bare>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Chain</th>
                  <th>Applies to</th>
                  <th>Active</th>
                  <th>Stages</th>
                </tr>
              </thead>
              <tbody>
                {chains.data.items.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.entityType.replace(/_/g, ' ')}</td>
                    <td>
                      <Pill tone={c.isActive ? 'ok' : 'idle'}>{c.isActive ? 'Active' : 'Inactive'}</Pill>
                    </td>
                    <td>{c.stages.map((s) => `${String(s.sequence)}. ${s.name} — ${s.approverRole} ×${String(s.minApprovals)}`).join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}
    </>
  );
}

/** "Who they wait on" — the people holding the role each stage names; the role when nobody does. */
function OwnersStat({ owners }: { owners: BlockedApprovalsStat['owners'] }): ReactNode {
  if (owners.length === 0) return <Stat label="Who they wait on" value="Nobody" text note="nothing is waiting" disc={{ hue: 'purple', icon: 'people' }} />;
  return (
    <Stat
      label="Who they wait on"
      text
      value={owners.map((o) => (o.people.length === 0 ? roleLabel(o.role) : namesOf(o))).join(' · ')}
      note={owners.map((o) => (o.holders === 0 ? `${roleLabel(o.role)}: nobody holds it` : `${roleLabel(o.role)}: ${String(o.holders)} ${o.holders === 1 ? 'holds it' : 'hold it'}`)).join(' · ')}
      disc={{ hue: 'purple', icon: 'people' }}
    />
  );
}

/** The first two names, then "and N more" — a stat, not a directory. */
function namesOf(owner: BlockedApprovalsStat['owners'][number]): string {
  const shown = owner.people.slice(0, 2).map((p) => p.name);
  const rest = owner.people.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${String(rest)} more` : shown.join(', ');
}

function roleLabel(role: string): string {
  // the empty string is "no stage resolved" — a label, not a permission
  return role.length === 0 ? 'no stage' : role.replace(/_/g, ' ');
}
