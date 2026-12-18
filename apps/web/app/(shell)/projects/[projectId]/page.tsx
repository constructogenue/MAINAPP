import { projectForRender } from '../../../../lib/project-for-render';
import { myEntitlements } from '../../../../lib/may-export';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { RecordDiscussion } from '../../../_components/record-discussion';
import {
  API_ROUTES,
  type CashAgainstPayablesStat,
  type ProjectSignatoriesResponse,
  type DailyReportsResponse,
  type MilestoneListResponse,
  type MoneyByMonthResponse,
  type MoneyPeriod,
  type ProjectLeadHandover,
  type ProjectRollupResponse,
  type ProjectTeamResponse,
  type SiteIssueListResponse,
  type SiteTodayResponse,
  type UnsignedVariationsResponse,
} from '@cog/contracts';
import { ZERO, add, compare, formatBasisPoints, formatCompactRupees, formatIndianRupees, fromWire, shareBasisPoints } from '@cog/money';
import {
  AbsentPanel,
  Card,
  CardAction,
  Columns,
  DashGrid,
  Icon,
  Lines,
  Money,
  MoneyExact,
  PageHeader,
  MoneyIn,
  MoneyOut,
  PeriodPicker,
  Pill,
  RatioBar,
  Section,
  ShortfallBar,
  Tile,
  DayDate,
  indiaDay,
  load,
  type DashSpan,
  type Loaded,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { terms } from '../../../../lib/terms';
import { TodayHero } from '../../today-hero';
import { isReadOnly, ReadOnlyBanner } from './header';
import { StageForms } from './stage-form';
import { DeleteProjectButton, EditProjectDrawer } from '../form';
import { RecordInflowDrawer } from './inflow-drawer';
import { orderStateLabel, orderStateTone } from '../../purchase-orders/status';
import { healthLabel, healthTone, projectStateLabel, projectStateTone } from '../vocabulary';

export const dynamic = 'force-dynamic';

/**
 * A project's Overview — its Today, on the same grid in the same card
 * language (`docs/design/04-today.html`, part 4; VALUE-MAP "Overview").
 *
 * The hero is the thing on this project that needs you — `/today/hero`
 * asked of one project, ranked by the same rule as the firm's. Then four
 * tiles: ordered and billed against the contract, margin at risk on this
 * project, the variations awaiting the client's signature, payables this
 * week on this project; then its milestones beside its site this week; then
 * money in and out on this project beside the team and who signs for the
 * client. One form per fact: the variation the client is sitting on is the
 * tile, not a list as well.
 *
 * **The stage moves live in the page header**, beside the title, not in the
 * hero: the hero's action is reserved for the one thing that needs you, and
 * moving a project to its next state is always available, whatever the hero
 * says this morning.
 *
 * Every figure is the server's — the rollup's shares, the ageing buckets, the
 * chart's indices — and the four reads that once drew "BOQ value / BOQ cost /
 * Current contract / Drawings issued" as cards went with the cards: the BOQ
 * and the drawings have their own tabs, and the contract is on the first tile.
 */

const VALUE = {
  hero: 'The one figure that needs you this morning, and whose door to knock on.',
  orderedBilled: 'Where this project stands: how much of the contract is ordered, and how much of it is billed.',
  margin: 'Raise a variation or renegotiate the rate before the next order goes out on a project already past its cost budget.',
  unsigned: 'Work done that cannot be billed until the client signs — chase the signature, not the site.',
  payables: 'Decide what gets paid on Friday, with what is already overdue in front of you.',
  milestones: 'Which site slips before the client notices — the stages due or slipping this week.',
  site: 'A site with no report is the first sign of a problem: which sites reported, who was on them, what is open.',
  moneyInOut: 'The trend of money coming in against money going out, month by month, without a bank feed.',
  team: 'Who is on this project, and who signs for the client.',
  fromSales: 'What sales confirmed when they handed this job over, and what they said delivery needs to know.',
} as const;

export default async function ProjectOverview({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const query = await searchParams;
  const period: MoneyPeriod = query['period'] === 'q' ? 'q' : 'fy';
  const client = await apiAsCaller();

  const [t, project, hero, me, rollup, cash, unsigned, milestones, reports, issues, site, money, team, clients, tenantModules, imprest, fromSales, clientMaster, projectOrders, projectInflows] = await Promise.all([
    terms(),
    projectForRender(projectId),
    load(client, API_ROUTES.todayHero, { query: { projectId } }),
    myEntitlements(),
    load(client, API_ROUTES.projectRollup, { query: { ids: projectId } }),
    load(client, API_ROUTES.cashAgainstPayables, { query: { projectId } }),
    load(client, API_ROUTES.unsignedVariations, { query: { projectId } }),
    load(client, API_ROUTES.milestonesForProject, { params: { projectId } }),
    load(client, API_ROUTES.listDailyReports, { query: { projectId, limit: '7' } }),
    load(client, API_ROUTES.listSiteIssues, { query: { projectId } }),
    load(client, API_ROUTES.siteToday, {}),
    load(client, API_ROUTES.moneyByMonth, { query: { period, projectId } }),
    load(client, API_ROUTES.projectTeam, { params: { projectId } }),
    load(client, API_ROUTES.projectSignatories, { params: { projectId } }),
    load(client, API_ROUTES.modules, {}),
    // site cash spent this week, the server's sum over the project's reconciliations (J-14); one request is enough to carry it
    load(client, API_ROUTES.listImprest, { params: { projectId }, query: { limit: '1' } }),
    // what sales recorded at handover, for delivery (J-02)
    load(client, API_ROUTES.projectLeadHandover, { params: { projectId } }),
    load(client, API_ROUTES.listClients, { query: { limit: '200' } }),
    load(client, API_ROUTES.listPurchaseOrders, { query: { projectId, limit: '20' } }),
    load(client, API_ROUTES.listProjectInflows, { params: { projectId } }),
  ]);
  // delivery milestones is an optional workflow: switched off, its read answers 404, which is not "nothing due" (CF-PRJ-19)
  const milestonesOn = tenantModules.kind !== 'ok' || tenantModules.data.items.some((m) => m.key === 'delivery_milestones' && m.enabled);

  const modules = new Set(me.kind === 'ok' ? me.data.modules : []);
  const has = (module: string): boolean => me.kind !== 'ok' || modules.has(module);
  // a named power, held or not; like `has`, a grants read that failed draws the control and leaves the refusal to the server
  const can = (action: string): boolean => me.kind !== 'ok' || me.data.actions.includes(action);
  const code = project.kind === 'ok' ? project.data.code : '';
  const clientName = project.kind === 'ok' ? project.data.clientName : '';
  const today = new Date();
  const dateLine = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(today);
  const periodHref = (p: MoneyPeriod): string => `/projects/${projectId}?period=${p}`;

  // each panel is drawn by the module its read answers to (`route-grants.ts`), so no panel stands for a refusal: a
  // role given a project section reaches this page (N-03) without reaching every figure on it
  const tiles: Array<(span: DashSpan) => ReactNode> = [];
  if (has('projects')) {
    tiles.push((span) => <OrderedBilledTile span={span} rollup={rollup} projectId={projectId} clientName={clientName} />);
    tiles.push((span) => <MarginTile span={span} rollup={rollup} projectId={projectId} boq={t.boq} />);
  }
  if (has('change_orders')) tiles.push((span) => <UnsignedTile span={span} unsigned={unsigned} projectId={projectId} words={[t.unsignedVariations, t.variations, t.variationLower]} />);
  // this project's payables are Payments' (`route-grants.ts`)
  if (has('payments')) tiles.push((span) => <PayablesTile span={span} cash={cash} />);
  const tileSpan: DashSpan = tiles.length === 4 ? 3 : tiles.length === 3 ? 4 : tiles.length === 2 ? 6 : 12;
  const moneyInOut = has('payments') && has('client_billing');

  return (
    <>
      {project.kind === 'ok' ? (
        <PageHeader
          crumbs={[{ href: `/projects/${projectId}`, label: project.data.code }]}
          title="Overview"
          // the project's state beside the title, as every record's page names its own: a move shows here at once (CF-PRJ-04)
          status={<Pill tone={projectStateTone(project.data.state)}>{projectStateLabel(project.data.state)}</Pill>}
          sub={
            <>
              {project.data.name} — what on it needs you, then the rest.{' '}
              {project.data.startedOn === null ? 'Not started on site.' : `On site since ${project.data.startedOn}.`}{' '}
              {project.data.handedOverOn === null ? '' : `Handed over on ${project.data.handedOverOn}.`}
            </>
          }
          // moving a project's stage answers to the Projects module: not offered to a role here through a section (N-03)
          actions={
            has('projects') ? (
              <>
                <RecordInflowDrawer projectId={projectId} projectCode={project.data.code} />
                <EditProjectDrawer
                  project={project.data}
                  clientNames={clientMaster.kind === 'ok' ? clientMaster.data.items.map((c) => c.name) : []}
                />
                <StageForms projectId={projectId} code={project.data.code} moves={project.data.moves} />
                {!isReadOnly(project.data) ? <DeleteProjectButton projectId={projectId} code={project.data.code} /> : null}
              </>
            ) : undefined
          }
          // raising an order needs `create_po`: offered only to who holds it (N-05)
          // and not on a project that is no longer worked, where the server refuses it (CF-PRJ-20)
          primary={
            can('create_po') && has('purchase_orders') && has('boq') && !isReadOnly(project.data) ? (
              <Link className="btn primary" href={`/projects/${projectId}/boq`}>
                <Icon name="plus" />
                Raise an order
              </Link>
            ) : undefined
          }
        />
      ) : null}
      {project.kind === 'ok' ? <ReadOnlyBanner project={project.data} /> : null}

      {rollup.kind === 'ok' && rollup.data.items[0] ? (
        (() => {
          const r = rollup.data.items[0];
          const pct = r.orderedPct ?? 0;
          const collectionPct = r.collectionPct ?? 0;
          const inflowPaise = fromWire(r.inflow || '0');
          const outflowPaise = fromWire(r.outflow || '0');
          const totalFlow = add(inflowPaise, outflowPaise);
          const outflowBp = compare(totalFlow, ZERO) > 0 ? shareBasisPoints(outflowPaise, totalFlow) : 0;
          const outflowShare = formatBasisPoints(outflowBp).replace(/\s/g, '');
          const inflowShare = formatBasisPoints(10000 - outflowBp).replace(/\s/g, '');
          return (
            <div>
              <div className="pts-fin-grid">
                <div className="pts-fin-card">
                  <div>
                    <div className="pts-fin-head" style={{ color: '#059669' }}>
                      <span>CLIENT INFLOW (REVENUE)</span>
                      <span>{collectionPct}% collected</span>
                    </div>
                    <div className="erp-sub" style={{ marginTop: '6px' }}>CONTRACT VALUE</div>
                    <div className="pts-fin-big">{r.contractValue === null ? '—' : <Money wire={r.contractValue} />}</div>
                  </div>
                  <div>
                    <div className="pts-fin-sub2">
                      <div>
                        <span className="pts-proj-m-lbl">Inflow Received</span>
                        <strong style={{ color: '#059669' }}><Money wire={r.inflow} /></strong>
                      </div>
                      <div>
                        <span className="pts-proj-m-lbl">Billed</span>
                        <strong><Money wire={r.billed} /></strong>
                      </div>
                    </div>
                    <div className="pts-bar-track" style={{ marginTop: '10px' }}>
                      <div className="pts-bar-fill" style={{ width: `${collectionPct > 100 ? 100 : collectionPct}%`, background: '#059669' }} />
                    </div>
                  </div>
                </div>

                <div className="pts-fin-card">
                  <div>
                    <div className="pts-fin-head" style={{ color: '#d97706' }}>
                      <span>PO COMMITTED &amp; PAYABLE</span>
                      <span>{r.orderCount} POs</span>
                    </div>
                    <div className="erp-sub" style={{ marginTop: '6px' }}>TOTAL PO COMMITTED</div>
                    <div className="pts-fin-big"><Money wire={r.committed} /></div>
                  </div>
                  <div>
                    <div className="pts-fin-sub2">
                      <div>
                        <span className="pts-proj-m-lbl">Paid Outflow</span>
                        <strong style={{ color: '#059669' }}><Money wire={r.outflow} /></strong>
                      </div>
                      <div>
                        <span className="pts-proj-m-lbl">Pending Payable</span>
                        <strong style={{ color: '#d97706' }}><Money wire={r.pendingOutflow ?? '0'} /></strong>
                      </div>
                    </div>
                    <div className="pts-bar-track" style={{ marginTop: '10px' }}>
                      <div className="pts-bar-fill" style={{ width: `${pct > 100 ? 100 : pct}%`, background: '#d97706' }} />
                    </div>
                  </div>
                </div>

                <div className="pts-fin-card">
                  <div>
                    <div className="pts-fin-head" style={{ color: '#6d28d9' }}>
                      <span>NET CASH POSITION</span>
                      <span style={{ color: BigInt(r.netCash ?? '0') >= 0n ? '#059669' : '#b91c1c' }}>
                        {BigInt(r.netCash ?? '0') >= 0n ? 'Surplus' : 'Deficit'}
                      </span>
                    </div>
                    <div className="erp-sub" style={{ marginTop: '6px' }}>NET CASH IN HAND</div>
                    <div className="pts-fin-big" style={{ color: BigInt(r.netCash ?? '0') >= 0n ? '#059669' : '#b91c1c' }}>
                      <Money wire={r.netCash ?? '0'} />
                    </div>
                  </div>
                  <div>
                    <div className="pts-fin-sub2">
                      <div>
                        <span className="pts-proj-m-lbl">Actual GM</span>
                        <strong style={{ color: '#6d28d9' }}>{r.actualGmPct ?? 0}%</strong>
                      </div>
                      <div>
                        <span className="pts-proj-m-lbl">Planned GM (BOQ)</span>
                        <strong>{r.plannedGmPct ?? 0}%</strong>
                      </div>
                    </div>
                    <div className="erp-sub" style={{ marginTop: '8px', fontSize: '11px' }}>
                      TDS: <Money wire={r.tds} /> · At Risk: {r.margin.atRisk === null ? '—' : <Money wire={r.margin.atRisk} />}
                    </div>
                  </div>
                </div>

                <div className="pts-fin-card">
                  <div>
                    <div className="pts-fin-head" style={{ color: '#0284c7' }}>
                      <span>BUDGET DISCIPLINE</span>
                      <span>{pct}% Utilized</span>
                    </div>
                    <div className="erp-sub" style={{ marginTop: '6px' }}>COST BUDGET (BOQ)</div>
                    <div className="pts-fin-big">
                      {r.margin.costBudget === null ? '—' : <Money wire={r.margin.costBudget} />}
                    </div>
                  </div>
                  <div>
                    <div className="pts-fin-sub2">
                      <div>
                        <span className="pts-proj-m-lbl">Ordered %</span>
                        <strong>{r.orderedPct === null ? '—' : `${r.orderedPct}%`}</strong>
                      </div>
                      <div>
                        <span className="pts-proj-m-lbl">Health</span>
                        <Pill tone={healthTone(r.health)}>{healthLabel(r.health)}</Pill>
                      </div>
                    </div>
                    <div className="pts-bar-track" style={{ marginTop: '10px' }}>
                      <div
                        className="pts-bar-fill"
                        style={{ width: `${pct > 100 ? 100 : pct}%`, background: pct > 100 ? '#e11d48' : '#0284c7' }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div className="pts-arch-card">
                <div className="pts-arch-head">
                  <strong>CASHFLOW BALANCE ARCHITECTURE</strong>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                    <span style={{ color: '#059669' }}>Inflow: <strong><Money wire={r.inflow} /></strong></span>
                    <span style={{ color: '#e11d48' }}>Outflow: <strong><Money wire={r.outflow} /></strong></span>
                    <span style={{ color: '#d97706' }}>Payable: <strong><Money wire={r.pendingOutflow ?? '0'} /></strong></span>
                  </div>
                </div>
                <div className="pts-bar-track" style={{ height: '10px', display: 'flex' }}>
                  <div style={{ width: outflowShare, background: '#fb7185' }} />
                  <div style={{ width: inflowShare, background: '#34d399' }} />
                </div>
              </div>
            </div>
          );
        })()
      ) : null}

      {projectOrders.kind === 'ok' && projectOrders.data.items.length > 0 ? (
        <Section
          title={`Purchase Orders for ${code} (${projectOrders.data.items.length})`}
          action={<Link className="btn sm" href={`/projects/${projectId}/orders`}>View all orders</Link>}
        >
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>PO Number</th>
                  <th>Vendor</th>
                  <th>PO Date</th>
                  <th>Status</th>
                  <th className="num">PO Value</th>
                  <th className="num">Paid</th>
                  <th className="num">Balance</th>
                </tr>
              </thead>
              <tbody>
                {projectOrders.data.items.map((po) => (
                  <tr key={po.id}>
                    <td data-label="PO Number">
                      <Link href={`/projects/${projectId}/orders/${po.id}`}>
                        <strong>{po.number}</strong>
                      </Link>
                    </td>
                    <td data-label="Vendor">{po.vendorName ?? 'Vendor'}</td>
                    <td data-label="PO Date"><DayDate iso={po.createdAt} /></td>
                    <td data-label="Status"><Pill tone={orderStateTone(po.state)}>{orderStateLabel(po.state)}</Pill></td>
                    <td data-label="PO Value" className="num"><MoneyExact wire={po.gross} /></td>
                    <td data-label="Paid" className="num"><MoneyExact wire={po.paid ?? '0'} /></td>
                    <td data-label="Balance" className="num"><MoneyExact wire={po.balance ?? po.gross} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      {projectInflows.kind === 'ok' && projectInflows.data.items.length > 0 ? (
        <Section
          title={`Client Inflows Recorded (${projectInflows.data.items.length})`}
          action={<RecordInflowDrawer projectId={projectId} projectCode={code} />}
        >
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Mode</th>
                  <th>UTR / Reference</th>
                  <th>Notes</th>
                  <th className="num">Amount</th>
                  <th className="num">TDS</th>
                </tr>
              </thead>
              <tbody>
                {projectInflows.data.items.map((inf) => (
                  <tr key={inf.id}>
                    <td data-label="Date"><DayDate iso={inf.receivedOn} /></td>
                    <td data-label="Mode"><Pill tone="idle">{inf.mode}</Pill></td>
                    <td data-label="UTR / Reference">{inf.reference || '—'}</td>
                    <td data-label="Notes">{inf.notes || '—'}</td>
                    <td data-label="Amount" className="num"><strong><MoneyExact wire={inf.amount} /></strong></td>
                    <td data-label="TDS" className="num"><MoneyExact wire={inf.tdsDeducted} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      <DashGrid>
        {has('projects') && milestonesOn ? <MilestonesCard milestones={milestones} projectId={projectId} span={has('operations') ? 6 : 12} /> : null}
        {has('operations') ? (
          <SiteWeekCard
            reports={reports}
            issues={issues}
            site={site}
            spentThisWeek={imprest.kind === 'ok' ? imprest.data.spentThisWeek : null}
            projectId={projectId}
            span={has('projects') && milestonesOn ? 6 : 12}
          />
        ) : null}

        {moneyInOut ? <MoneyInOut money={money} period={period} periodHref={periodHref} span={has('project_team') ? 8 : 12} /> : null}
        {has('project_team') ? <TeamCard team={team} clients={clients} projectId={projectId} clientName={clientName} span={moneyInOut ? 4 : 12} /> : null}
        {/* a project raised directly has no lead behind it, and no card */}
        {has('projects') && !(fromSales.kind === 'ok' && fromSales.data.handover === null) ? <FromSalesCard fromSales={fromSales} span={12} /> : null}
      </DashGrid>
      <RecordDiscussion entityType="project" entityId={projectId} revalidateTo={`/projects/${projectId}`} />
    </>
  );
}

/** What sales recorded at handover (J-02): the confirmations, the letter of intent and the note, as they were handed over. */
function FromSalesCard({ fromSales, span }: { fromSales: Loaded<ProjectLeadHandover>; span: DashSpan }): ReactNode {
  if (fromSales.kind !== 'ok' || fromSales.data.handover === null) {
    return (
      <Card title="From sales" help={VALUE.fromSales} span={span}>
        <NotRead what="What sales handed over" />
      </Card>
    );
  }
  const h = fromSales.data.handover;
  const yes = (held: boolean): string => (held ? 'Confirmed' : 'Not confirmed');
  return (
    <Card title="From sales" help={VALUE.fromSales} span={span}>
      <dl className="kv">
        <dt>Handed over</dt>
        <dd>
          {indiaDay(h.handedAt)}
          {h.handedBy === null ? '' : `, by ${h.handedBy}`}
        </dd>
        <dt>Scope</dt>
        <dd>{yes(h.scopeConfirmed)}</dd>
        <dt>Commercials</dt>
        <dd>{yes(h.commercialsConfirmed)}</dd>
        <dt>Letter of intent</dt>
        <dd>{h.loiReceived ? (h.loiDate === null ? 'Received' : `Received, dated ${h.loiDate}`) : 'Not received'}</dd>
      </dl>
      {h.notes === '' ? <p className="muted">No note for delivery.</p> : <p>{h.notes}</p>}
    </Card>
  );
}

function TileSlot({ children }: { children: ReactNode }): ReactNode {
  return children;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

function NotRead({ what }: { what: string }): ReactNode {
  return <AbsentPanel>{what} did not load.</AbsentPanel>;
}

// --------------------------------------------------------------- the tiles --

function OrderedBilledTile({
  span,
  rollup,
  projectId,
  clientName,
}: {
  span: DashSpan;
  rollup: Loaded<ProjectRollupResponse>;
  projectId: string;
  clientName: string;
}): ReactNode {
  const disc = { hue: 'blue', icon: 'contract' } as const;
  const item = rollup.kind === 'ok' ? rollup.data.items.find((p) => p.id === projectId) : undefined;
  if (item === undefined) {
    return <Tile title="Ordered and billed" help={VALUE.orderedBilled} span={span} disc={disc} figure="—" meaning="Not read" />;
  }
  if (item.contractValue === null || item.orderedPct === null || item.billedPct === null) {
    return (
      <Tile
        title="Ordered and billed"
        help={VALUE.orderedBilled}
        span={span}
        disc={disc}
        figure={<Money wire={item.committed} />}
        meaning="ordered · no contract value yet to set it against"
        split={[
          { label: 'Ordered', value: <Money wire={item.committed} /> },
          { label: 'Billed', value: <Money wire={item.billed} /> },
        ]}
        action={<CardAction href={`/projects/${projectId}/commercials`}>Contract</CardAction>}
      />
    );
  }
  return (
    <Tile
      title="Ordered and billed"
      help={VALUE.orderedBilled}
      span={span}
      disc={disc}
      figure={`${String(item.orderedPct)}%`}
      meaning={
        <>
          ordered · <b>{item.billedPct}%</b> billed to {clientName}
        </>
      }
      bar={<RatioBar pct={item.orderedPct > 100 ? 100 : item.orderedPct} label={`${String(item.orderedPct)}% of the contract ordered`} />}
      split={[
        { label: 'Contract', value: <Money wire={item.contractValue} /> },
        { label: 'Ordered', value: <Money wire={item.committed} /> },
        { label: 'Billed', value: <Money wire={item.billed} /> },
      ]}
      action={<CardAction href={`/projects/${projectId}/procurement`}>Orders</CardAction>}
    />
  );
}

function MarginTile({ span, rollup, projectId, boq }: { span: DashSpan; rollup: Loaded<ProjectRollupResponse>; projectId: string; boq: string }): ReactNode {
  const disc = { hue: 'yellow', icon: 'margin' } as const;
  const item = rollup.kind === 'ok' ? rollup.data.items.find((p) => p.id === projectId) : undefined;
  if (item === undefined) {
    return <Tile title="Margin at risk" help={VALUE.margin} span={span} disc={disc} figure="—" meaning="Not read" />;
  }
  const m = item.margin;
  if (m.status === 'no-boq' || m.atRisk === null || m.costBudget === null) {
    return (
      <Tile
        title="Margin at risk"
        help={VALUE.margin}
        span={span}
        disc={disc}
        figure="—"
        meaning={`no ${boq} yet, so no cost budget to measure approved orders against`}
        action={<CardAction href={`/projects/${projectId}/boq`}>{boq}</CardAction>}
      />
    );
  }
  const over = m.atRisk !== '0';
  return (
    <Tile
      title="Margin at risk"
      help={VALUE.margin}
      span={span}
      disc={disc}
      figure={<Money wire={m.atRisk} />}
      meaning={
        over ? (
          <>
            approved past the cost budget{m.status === 'partial' ? ` · budget partial, ${plural(m.unpricedLines, 'line')} unpriced` : ''}
          </>
        ) : (
          <>nothing approved past the cost budget{m.status === 'partial' ? ` · budget partial, ${plural(m.unpricedLines, 'line')} unpriced` : ''}</>
        )
      }
      {...(over && m.coveredPct !== null
        ? { bar: <ShortfallBar coveredPct={m.coveredPct} label="the cost budget against what is approved — the short part is past it" /> }
        : {})}
      split={[
        { label: 'Cost budget', value: <Money wire={m.costBudget} /> },
        { label: 'Approved', value: <Money wire={m.committedApproved} /> },
      ]}
      action={<CardAction href={`/projects/${projectId}/procurement`}>Orders</CardAction>}
    />
  );
}

function UnsignedTile({ span, unsigned, projectId, words }: { span: DashSpan; unsigned: Loaded<UnsignedVariationsResponse>; projectId: string; words: readonly [string, string, string] }): ReactNode {
  const [title, many, singular] = words;
  const disc = { hue: 'purple', icon: 'tray' } as const;
  if (unsigned.kind !== 'ok') {
    return <Tile title={title} help={VALUE.unsigned} span={span} disc={disc} module="change_orders" figure="—" meaning="Not read" />;
  }
  const u = unsigned.data;
  const first = u.items[0];
  return (
    <Tile
      title={title}
      help={VALUE.unsigned}
      span={span}
      disc={disc}
      module="change_orders"
      figure={<Money wire={u.total} />}
      meaning={
        first === undefined ? (
          'nothing waiting on a signature'
        ) : (
          <>
            {plural(u.count, singular, many.toLowerCase())} · <b>{first.number}</b> with {first.clientName} for signature
            {u.oldest === null || u.oldest.daysWaiting === null ? null : <> · {plural(u.oldest.daysWaiting, 'day')}</>}
          </>
        )
      }
      action={<CardAction href={`/projects/${projectId}/change-orders`}>{many}</CardAction>}
    />
  );
}

function PayablesTile({ span, cash }: { span: DashSpan; cash: Loaded<CashAgainstPayablesStat> }): ReactNode {
  const disc = { hue: 'red', icon: 'bill' } as const;
  if (cash.kind !== 'ok') {
    return <Tile title="Payables this week" help={VALUE.payables} span={span} disc={disc} figure="—" meaning="Not read" />;
  }
  const p = cash.data.payables;
  const first = p.upcoming.find((u) => !u.overdue);
  return (
    <Tile
      title="Payables this week"
      help={VALUE.payables}
      span={span}
      disc={disc}
      figure={<Money wire={p.dueThisWeek.total} />}
      meaning={
        p.dueThisWeek.count === 0 ? (
          'nothing falls due this week on this project'
        ) : (
          <>
            {plural(p.dueThisWeek.count, 'bill')}
            {first === undefined ? null : (
              <>
                {' · '}
                <b>{first.vendorName}</b>, {dayDate(first.dueOn)}
              </>
            )}
          </>
        )
      }
      split={[
        { label: 'Overdue', value: <Money wire={p.overdue.total} />, overdue: true },
        { label: 'To acknowledge', value: <Money wire={p.toAcknowledge.total} /> },
      ]}
      action={<CardAction href="/money/bills">Bills</CardAction>}
    />
  );
}

// -------------------------------------------------------------- milestones --

function MilestonesCard({ milestones, projectId, span }: { milestones: Loaded<MilestoneListResponse>; projectId: string; span: DashSpan }): ReactNode {
  const action = <CardAction href={`/projects/${projectId}/milestones`}>Milestones</CardAction>;
  if (milestones.kind === 'unreachable' || (milestones.kind === 'refused' && milestones.error.code !== 'NOT_FOUND')) {
    return (
      <Card title="Milestones this week" help={VALUE.milestones} span={span} module="projects">
        <NotRead what="Milestones" />
      </Card>
    );
  }
  // Due or slipping: in the fortnight's lookahead, late, or delayed — the
  // server's flags, in the order the list came (planned start).
  const items = milestones.kind === 'ok' ? milestones.data.items.filter((m) => m.status !== 'complete' && (m.inLookahead || m.status === 'delayed' || m.daysLate !== null)) : [];
  if (items.length === 0) {
    return (
      <Card title="Milestones this week" help={VALUE.milestones} span={span} module="projects" action={action}>
        <AbsentPanel>
          No milestone on this project is due or slipping this week. Give each milestone a date and the ones due or slipping
          show here.
        </AbsentPanel>
      </Card>
    );
  }
  return (
    <Card title="Milestones this week" help={VALUE.milestones} span={span} module="projects" action={action}>
      <ul className="list day">
        {items.slice(0, 6).map((m) => (
          <li key={m.id}>
            <span className="kind" aria-hidden="true" />
            <div>
              <Link href={`/projects/${projectId}/milestones`}>{m.name}</Link>
              <small>
                {m.trade === '' ? 'no trade named' : m.trade}
                {m.status === 'delayed' && m.delayReason !== '' ? ` · ${m.delayReason}` : ''}
              </small>
            </div>
            <span className="when">
              {m.daysLate !== null && m.daysLate > 0 ? <span className="late">{plural(m.daysLate, 'day')} late</span> : null}
              {m.status === 'delayed' && m.daysLate !== null && m.daysLate > 0 ? `was ${dayDate(m.plannedFinish)}` : dayDate(m.plannedFinish)}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------- site this week --

function SiteWeekCard({
  reports,
  issues,
  site,
  spentThisWeek,
  projectId,
  span,
}: {
  reports: Loaded<DailyReportsResponse>;
  issues: Loaded<SiteIssueListResponse>;
  site: Loaded<SiteTodayResponse>;
  /** Site cash spent this week, as the server summed it; null when this login cannot read imprest (J-14). */
  spentThisWeek: string | null;
  projectId: string;
  span: DashSpan;
}): ReactNode {
  const action = <CardAction href="/site-reports">Reports</CardAction>;
  // site cash is spent whether or not a report was filed, or could be read: said in every state of the card (J-14)
  const cash =
    spentThisWeek === null ? null : (
      <p>
        <b>{formatIndianRupees(spentThisWeek)}</b> site cash spent this week, from imprest
      </p>
    );
  if (reports.kind !== 'ok') {
    return (
      <Card title="Site this week" help={VALUE.site} span={span} module="operations">
        <NotRead what="Site reports" />
        {cash}
      </Card>
    );
  }
  // newest first on the wire; drawn oldest first, the last seven reports
  const days = [...reports.data.items].reverse();
  if (days.length === 0) {
    return (
      <Card title="Site this week" help={VALUE.site} span={span} module="operations" action={action}>
        <AbsentPanel>No daily report on this project yet. The site engineer’s reports show here, day by day, once one is filed.</AbsentPanel>
        {cash}
      </Card>
    );
  }
  // Whether this site reported today is the server's answer, on the firm-wide
  // read that names every site; a project not in progress is not a site.
  const thisSite = site.kind === 'ok' ? site.data.sites.find((s) => s.projectId === projectId) : undefined;
  const latest = days[days.length - 1];
  const peak = days.reduce((max, d) => (d.headCount !== null && d.headCount > max ? d.headCount : max), 0);
  // the counts are the server's, over every open issue of the project — never the page (later-list item 8);
  // the page supplies only the title of one blocking issue to name
  const counts = issues.kind === 'ok' ? issues.data.summary : { open: 0, blocking: 0 };
  const firstBlocking = issues.kind === 'ok' ? issues.data.items.find((i) => i.resolvedOn === null && i.severity === 'blocking') : undefined;
  return (
    <Card title="Site this week" help={VALUE.site} span={span} module="operations" action={action}>
      <p className="lead-line">
        {thisSite === undefined ? (
          <>
            <b>Not on site</b> yet
          </>
        ) : (
          <>
            <b>{thisSite.reportedToday ? 'Reported' : 'Not yet reported'}</b> today
            {!thisSite.reportedToday && latest !== undefined ? ` · last report ${dayDate(latest.reportDate)}` : ''}
          </>
        )}
      </p>
      <Columns
        label="On site, by day"
        labels={days.map((d) => weekday(d.reportDate))}
        series={[{ name: 'On site', values: days.map((d) => d.headCount), full: days.map((d) => (d.headCount === null ? 'no head count' : `${String(d.headCount)} on site`)) }]}
        ticks={peak > 0 ? [{ index: 10000, label: String(peak) }] : []}
        max={peak}
        short
        sr={`On site by day: ${days.map((d) => `${weekday(d.reportDate)} ${d.headCount === null ? 'no head count' : String(d.headCount)}`).join(', ')}.`}
      />
      <p className="issues-line">
        <b>{counts.open}</b> open {counts.open === 1 ? 'issue' : 'issues'}
        {counts.blocking > 0 ? (
          <>
            {' · '}
            <b>{counts.blocking} blocking</b>
            {firstBlocking === undefined ? '' : `: ${firstBlocking.title}`}
          </>
        ) : null}
      </p>
      {cash}
    </Card>
  );
}

// --------------------------------------------------------- money in and out --

function MoneyInOut({
  money,
  period,
  periodHref,
  span,
}: {
  money: Loaded<MoneyByMonthResponse>;
  period: MoneyPeriod;
  periodHref: (p: MoneyPeriod) => string;
  span: DashSpan;
}): ReactNode {
  if (money.kind !== 'ok') {
    return (
      <Card title="Money in and out" help={VALUE.moneyInOut} span={span}>
        <NotRead what="Money in and out" />
      </Card>
    );
  }
  const m = money.data;
  return (
    <Card title="Money in and out" help={VALUE.moneyInOut} span={span} action={<PeriodPicker value={period} label={m.label} hrefFor={periodHref} />}>
      <div className="chart-with-figs">
        {m.ticks.length === 0 ? (
          <figure className="chart lines">
            <div className="empty-plot">Nothing recorded on this project in {m.label} yet</div>
          </figure>
        ) : (
          <Lines
            label="Month"
            labels={m.months.map((x) => x.label)}
            series={[
              { name: 'Collected', index: m.months.map((x) => x.collectedIndex), full: m.months.map((x) => formatIndianRupees(x.collected)) },
              { name: 'Paid out', index: m.months.map((x) => x.paidOutIndex), full: m.months.map((x) => formatIndianRupees(x.paidOut)) },
            ]}
            ticks={m.ticks.map((t) => ({ index: t.index, label: formatCompactRupees(t.wire) }))}
            sr={`Money in and out by month, ${m.label}: ${m.months.map((x) => `${x.label} collected ${formatIndianRupees(x.collected)}, paid out ${formatIndianRupees(x.paidOut)}`).join('; ')}.`}
          />
        )}
        <dl className="cash-figs">
          <div>
            <dt>Collected</dt>
            <dd>
              <MoneyIn>
                <Money wire={m.collected} />
              </MoneyIn>
            </dd>
          </div>
          <div>
            <dt>Paid out</dt>
            <dd>
              <MoneyOut>
                <Money wire={m.paidOut} />
              </MoneyOut>
            </dd>
          </div>
          <div>
            <dt>Net</dt>
            <dd>
              <Money wire={m.net} />
            </dd>
          </div>
        </dl>
      </div>
      {m.siteCash === '0' ? null : (
        <p className="hint">
          Paid out includes <Money wire={m.siteCash} /> site cash spent from imprest.
        </p>
      )}
      <p className="hint">Receipts recorded against this project’s invoices, payments against its bills net of TDS and retention, and site cash reconciled from imprest — not a bank statement.</p>
    </Card>
  );
}

// -------------------------------------------------------------------- team --

function TeamCard({
  team,
  clients,
  projectId,
  clientName,
  span,
}: {
  team: Loaded<ProjectTeamResponse>;
  clients: Loaded<ProjectSignatoriesResponse>;
  projectId: string;
  clientName: string;
  span: DashSpan;
}): ReactNode {
  const action = <CardAction href={`/projects/${projectId}/team`}>Team</CardAction>;
  // the team answers not-found to someone not on it (N-04): this page read the project, so that is what it means
  if (team.kind === 'refused' && team.error.code === 'NOT_FOUND') {
    return (
      <Card title="Team" help={VALUE.team} span={span}>
        <p className="muted">You are not on this project, so its team is not shown to you.</p>
      </Card>
    );
  }
  if (team.kind !== 'ok') {
    return (
      <Card title="Team" help={VALUE.team} span={span}>
        <NotRead what="The team" />
      </Card>
    );
  }
  // the project's own signatories (RPT-C-12), enabled ones only; when they could not be read the card does not claim none
  const signatories = clients.kind === 'ok' ? clients.data.items : [];
  const members = team.data.items;
  if (members.length === 0 && signatories.length === 0) {
    return (
      <Card title="Team" help={VALUE.team} span={span} action={action}>
        <AbsentPanel
          action={
            <Link className="btn" href={`/projects/${projectId}/team`}>
              Add a member
            </Link>
          }
        >
          Nobody is on this project yet. Add the team, and give {clientName === '' ? 'the client' : clientName} a login to sign for them.
        </AbsentPanel>
      </Card>
    );
  }
  return (
    <Card title="Team" help={VALUE.team} span={span} action={action}>
      <ul className="who-list">
        {members.slice(0, 8).map((m) => (
          <li key={m.id}>
            <span className="avatar">{m.email.slice(0, 1).toUpperCase()}</span>
            <span>
              <b>{m.email}</b> <small>{m.designation === '' ? 'on the project' : m.designation}</small>
            </span>
          </li>
        ))}
        {signatories.map((c) => (
          <li key={c.id}>
            <span className="avatar">{clientName.slice(0, 1).toUpperCase()}</span>
            <span>
              <b>{c.email}</b> <small>signs for {clientName === '' ? 'the client' : clientName}</small>
            </span>
          </li>
        ))}
        {clients.kind === 'ok' && signatories.length === 0 ? (
          <li>
            <span className="avatar">{clientName.slice(0, 1).toUpperCase()}</span>
            <span>
              <b>{clientName === '' ? 'The client' : clientName}</b> <small>no client login yet</small>
            </span>
          </li>
        ) : null}
      </ul>
    </Card>
  );
}

// ------------------------------------------------------------------- dates --

function dayDate(iso: string): string {
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(
    new Date(`${iso}T00:00:00+05:30`),
  );
}

function weekday(iso: string): string {
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(`${iso}T00:00:00+05:30`));
}
