import { myEntitlements } from '../../lib/may-export';
import { type ReactNode } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  API_ROUTES,
  type MoneyByMonthResponse,
  type MoneyPeriod,
  type PayablesAgeingResponse,
  type ProjectRollupResponse,
  type ReceivablesAgeingResponse,
  type TaskListResponse,
} from '@cog/contracts';
import { formatCompactRupees, formatIndianRupees } from '@cog/money';
import { AbsentPanel, Card, CardAction, DashGrid, Empty, Icon, Lines, Money, MoneyIn, MoneyOut, OverdueStrip, OweCard, PageHeader, PeriodPicker, Refusal, Stat, StatRow, UnreachableState, load, type DashSpan, type Loaded } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';
import { GettingStarted } from './setup';
import { namesFor } from '../../lib/names';
import { ProjectLedger } from './_components/project-ledger';

export const metadata = { title: 'Today · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/**
 * Today — the first screen, and the only one anybody opens without being
 * sent there.
 *
 * **One grid, one card, one form per fact — and every figure on it was
 * computed by the server** (`docs/design/04-today.html`, 19 September 2026).
 * The rows are the rows a director acts in: the hero at 12 — whatever
 * `/today/hero` ranked first this morning; four tiles at 3·3·3·3 — margin at
 * risk, payables this week, overdue receivables, unsigned variations; the
 * money owed each way at 6·6; money in and out at 8 beside cash by account
 * at 4; ordered against contract beside milestones this week; site today
 * beside your day; spend by trade package beside the pipeline. Each panel is
 * one read, the reads run together, and nothing is joined across services
 * here. Each panel's help icon carries its value line — the sentence, in the
 * client's words, that says what a director does after looking at it.
 *
 * **What the model lacks on a tenant, the panel says in product words.** A
 * read that answers empty draws the panel's empty state; only cash by account
 * has no read at all, because the model holds no cash position, and that
 * panel says so instead of estimating. A panel whose module the signed-in
 * person lacks is not drawn, and its row re-flows: each panel answers to the
 * module its read is granted on (`route-grants.ts`) — the pipeline `crm`, site
 * today `operations`, unsigned variations `change_orders`, milestones and
 * ordered against contract `projects`, margin `projects`, payables `payments`,
 * receivables `client_billing`, spend by trade `purchase_orders`, money in and
 * out both money modules. The hero leaves out what the person does not reach. This page adds nothing up and compares no dates for
 * money: every share on a bar, every day count and every index on a chart
 * arrived from the service that owns the figure.
 */

/** Each panel's value line, verbatim from the design set (`docs/design/build/panels.mjs`, VALUE). */
const VALUE = {
  receivables: 'What clients still owe, and how much of it is already late.',
  totalPayables: 'What the firm owes vendors, and how much of it is already late.',
  moneyInOut: 'The trend of money coming in against money going out, month by month, without a bank feed.',
  yourDay: 'The five things on your list, the overdue ones marked.',
} as const;

export default async function TodayPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const period: MoneyPeriod = params['period'] === 'q' ? 'q' : 'fy';
  const me = await myEntitlements();
  if (me.kind === 'ok') {
    const mods = new Set(me.data.modules);
    const hasErpModule = ['projects', 'crm', 'purchase_orders', 'payments', 'client_billing', 'operations', 'vendors'].some((m) => mods.has(m));
    if (!hasErpModule) redirect(mods.has('hrms') ? '/hrms' : '/my-hrms');
  }
  const client = await apiAsCaller();
  const tasksRead = load(client, API_ROUTES.listTasks, { query: { assignedTo: 'me', limit: '5' } });
  const [named, hero, receivables, payables, money, rollup, tasks, setup, prList, blocked] =
    await Promise.all([
      tasksRead.then((result) => namesFor(client, result.kind === 'ok'
        ? result.data.items.filter((task) => task.entityName === '').map((task) => task.assignedTo)
        : [])),
      load(client, API_ROUTES.todayHero, {}),
      load(client, API_ROUTES.receivablesAgeing, {}),
      load(client, API_ROUTES.payablesAgeing, {}),
      load(client, API_ROUTES.moneyByMonth, { query: { period } }),
      load(client, API_ROUTES.projectRollup, {}),
      tasksRead,
      load(client, API_ROUTES.todaySetup, {}),
      load(client, API_ROUTES.listPaymentRequests, {}),
      load(client, API_ROUTES.blockedApprovals, {}),
    ]);

  if (hero.kind === 'unreachable') return <UnreachableState />;
  if (hero.kind === 'refused') return <Refusal error={hero.error} />;

  const emailOf = new Map([...named].map(([id, n]) => [id, n.email] as const));
  const modules = new Set(me.kind === 'ok' ? me.data.modules : []);
  const has = (module: string): boolean => me.kind !== 'ok' || modules.has(module);
  const can = (action: string): boolean => me.kind !== 'ok' || me.data.actions.includes(action);

  const today = new Date();
  const dateLine = new Intl.DateTimeFormat('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'Asia/Kolkata',
  }).format(today);
  const periodHref = (p: MoneyPeriod): string => `/?period=${p}`;
  const settingUp = setup.kind === 'ok' && setup.data.done < setup.data.total;
  const tab = settingUp && params['tab'] === 'setup' ? 'setup' : 'today';

  const prSummary = prList.kind === 'ok' ? prList.data.summary : null;
  const blockedCount = blocked.kind === 'ok' ? blocked.data.count : null;

  return (
    <>
      <PageHeader
        title="Business overview"
        sub={`${dateLine} · Projects, cash flow and approvals`}
        actions={
          <>
            {has('projects') ? (
              <Link className="btn" href="/projects?new=1">
                <Icon name="plus" />
                New project
              </Link>
            ) : null}
            {settingUp ? (
              <Link className="btn" href="/?tab=setup">
                Setup ({setup.data.done}/{setup.data.total})
              </Link>
            ) : null}
          </>
        }
        primary={
          has('purchase_orders') && can('create_po') ? (
            <Link className="btn primary" href="/purchase-orders?new=1">
              <Icon name="plus" />
              Raise an order
            </Link>
          ) : undefined
        }
      />

      {settingUp && tab === 'setup' ? (
        <div data-hero>
          <GettingStarted setup={setup.data} />
        </div>
      ) : (
        <>
          <section className="attention" aria-label="Review queue">
            {has('projects') ? <Link href="/projects?health=over-budget">
              <span>Over budget</span>
              <strong>{rollup.kind === 'ok' ? rollup.data.items.filter((item) => item.health === 'over-budget').length : '—'}</strong>
              <small>Review projects</small>
            </Link> : null}
            {has('purchase_orders') ? <Link href="/approvals">
              <span>Order approvals</span><strong>{blockedCount ?? '—'}</strong><small>View queue</small>
            </Link> : null}
            {has('payments') ? <>
              <Link href="/money/payments"><span>Payment requests</span><strong>{prSummary ? <Money wire={prSummary.totalAwaiting} /> : '—'}</strong><small>{prSummary ? prSummary.awaitingCount + ' awaiting approval' : 'Open payments'}</small></Link>
              <Link href="/reports?pr=approved"><span>Ready to remit</span><strong>{prSummary ? <Money wire={prSummary.pendingRemittanceTotal} /> : '—'}</strong><small>{prSummary ? prSummary.pendingRemittanceCount + ' approved' : 'Open reports'}</small></Link>
            </> : null}
          </section>
          <StatRow n={4}>
            <Stat
              label="Contract value"
              value={rollup.kind === 'ok' && rollup.data.totalContractValue !== undefined ? <Money wire={rollup.data.totalContractValue} /> : '—'}
              note={rollup.kind === 'ok' ? `${rollup.data.items.length} active projects` : undefined}
              disc={{ hue: 'teal', icon: 'margin' }}
            />
            <Stat
              label="Client receipts"
              value={rollup.kind === 'ok' && rollup.data.totalInflow !== undefined ? <Money wire={rollup.data.totalInflow} /> : '—'}
              note={rollup.kind === 'ok' && rollup.data.collectionPct !== undefined ? `${rollup.data.collectionPct}% collected` : undefined}
              disc={{ hue: 'teal', icon: 'voucher' }}
            />
            <Stat
              label="Paid out"
              value={rollup.kind === 'ok' && rollup.data.totalPaidOutflow !== undefined ? <Money wire={rollup.data.totalPaidOutflow} /> : '—'}
              note={rollup.kind === 'ok' ? <>Ordered <Money wire={rollup.data.orderedSoFar} /></> : undefined}
              disc={{ hue: 'yellow', icon: 'due' }}
            />
            <Stat
              label="Margin after commitments"
              value={rollup.kind === 'ok' && rollup.data.totalActualGm !== undefined ? <Money wire={rollup.data.totalActualGm} /> : '—'}
              note={rollup.kind === 'ok' && rollup.data.totalNetCash !== undefined ? <>Net cash <Money wire={rollup.data.totalNetCash} /></> : undefined}
              disc={{ hue: 'purple', icon: 'held' }}
            />
          </StatRow>

          <DashGrid>
            {rollup.kind === 'ok' && rollup.data.items.length > 0 ? (
              <ProjectLedger items={rollup.data.items} />
            ) : null}

            <YourDay tasks={tasks} today={today} emailOf={emailOf} span={12} />

            {has('payments') && has('client_billing') ? (
              <MoneyInOut money={money} period={period} periodHref={periodHref} span={12} />
            ) : null}

            {has('client_billing') ? (
              <ReceivablesCard receivables={receivables} span={has('payments') ? 6 : 12} mayRaise={me.kind !== 'ok' || me.data.actions.includes('approve_payment')} />
            ) : null}
            {has('payments') ? <PayablesCard payables={payables} span={has('client_billing') ? 6 : 12} /> : null}
          </DashGrid>
        </>
      )}
    </>
  );
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** A read that failed, in a panel's body: the API did not answer, or refused. Never a zero. */
function NotRead({ what }: { what: string }): ReactNode {
  return <AbsentPanel>{what} did not load.</AbsentPanel>;
}

// --------------------------------------------------------- the money cards --

/** `mayRaise`: the person holds the power raising an invoice needs (`approve_payment`, `route-grants.ts`); without it "New invoice" is not drawn. */
function ReceivablesCard({ receivables, span, mayRaise }: { receivables: Loaded<ReceivablesAgeingResponse>; span: DashSpan; mayRaise: boolean }): ReactNode {
  const disc = { hue: 'green', icon: 'invoice-in' } as const;
  if (receivables.kind !== 'ok') {
    return (
      <Card title="Total receivables" help={VALUE.receivables} span={span} disc={disc} kind="owe">
        <NotRead what="Receivables" />
      </Card>
    );
  }
  const r = receivables.data;
  return (
    <OweCard
      title="Total receivables"
      help={VALUE.receivables}
      span={span}
      disc={disc}
      {...(mayRaise ? { action: <CardAction href="/money/client-billing">New invoice</CardAction> } : {})}
      total={<Money wire={r.total} />}
      current={{ value: <Money wire={r.buckets.current.total} />, pct: r.buckets.current.pct }}
      buckets={[
        { label: '1–30 days', value: <Money wire={r.buckets.days1to30.total} />, pct: r.buckets.days1to30.pct },
        { label: '31–60 days', value: <Money wire={r.buckets.days31to60.total} />, pct: r.buckets.days31to60.pct },
        { label: '60+ days', value: <Money wire={r.buckets.over60.total} />, pct: r.buckets.over60.pct },
      ]}
      overduePct={String(r.overdue.pct)}
      note={
        r.openCount === 0 ? (
          'nothing is owed'
        ) : (
          <>
            {plural(r.openCount, 'invoice')} unpaid
            {r.oldest === null ? null : (
              <>
                {' · '}
                {r.oldest.number} is {plural(r.oldest.daysPast, 'day')} past its expected date
              </>
            )}
          </>
        )
      }
    />
  );
}

function PayablesCard({ payables, span }: { payables: Loaded<PayablesAgeingResponse>; span: DashSpan }): ReactNode {
  const disc = { hue: 'red', icon: 'invoice-out' } as const;
  if (payables.kind !== 'ok') {
    return (
      <Card title="Total payables" help={VALUE.totalPayables} span={span} disc={disc} kind="owe">
        <NotRead what="Payables" />
      </Card>
    );
  }
  const p = payables.data;
  return (
    <OweCard
      title="Total payables"
      help={VALUE.totalPayables}
      span={span}
      disc={disc}
      // no "New bill": a vendor's bill comes in through the vendor portal, and staff have no form to create one
      total={<Money wire={p.total} />}
      current={{ value: <Money wire={p.buckets.current.total} />, pct: p.buckets.current.pct }}
      buckets={[
        { label: '1–30 days', value: <Money wire={p.buckets.days1to30.total} />, pct: p.buckets.days1to30.pct },
        { label: '31–60 days', value: <Money wire={p.buckets.days31to60.total} />, pct: p.buckets.days31to60.pct },
        { label: '60+ days', value: <Money wire={p.buckets.over60.total} />, pct: p.buckets.over60.pct },
      ]}
      overduePct={String(p.overdue.pct)}
      note={
        p.openCount === 0 && p.toAcknowledge.count === 0 ? (
          'nothing is owed'
        ) : (
          <>
            {plural(p.openCount, 'bill')} unpaid · {p.overdue.count} past due · {p.toAcknowledge.count} not yet acknowledged
          </>
        )
      }
    />
  );
}

// --------------------------------------------------------- money in and out --

function MoneyInOut({
  money,
  period,
  periodHref,
  span,
  label = 'Money in and out',
}: {
  money: Loaded<MoneyByMonthResponse>;
  period: MoneyPeriod;
  periodHref: (p: MoneyPeriod) => string;
  span: DashSpan;
  label?: string;
}): ReactNode {
  if (money.kind !== 'ok') {
    return (
      <Card title={label} help={VALUE.moneyInOut} span={span}>
        <NotRead what="Money in and out" />
      </Card>
    );
  }
  const m = money.data;
  const labels = m.months.map((x) => x.label);
  return (
    <Card title={label} help={VALUE.moneyInOut} span={span} action={<PeriodPicker value={period} label={m.label} hrefFor={periodHref} />}>
      <div className="chart-with-figs">
        {m.ticks.length === 0 ? (
          <figure className="chart lines">
            <div className="empty-plot">Nothing recorded in {m.label} yet</div>
          </figure>
        ) : (
          <Lines
            label="Month"
            labels={labels}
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
      <p className="hint">
        Receipts recorded against invoices, payments recorded against bills net of TDS and retention, and site cash
        reconciled from imprest — not a bank statement.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- your day --

function YourDay({
  tasks,
  today,
  emailOf,
  span,
}: {
  tasks: Loaded<TaskListResponse>;
  today: Date;
  emailOf: ReadonlyMap<string, string>;
  span: DashSpan;
}): ReactNode {
  const action = <CardAction href="/tasks">All tasks</CardAction>;
  if (tasks.kind !== 'ok') {
    return (
      <Card title="Your day" help={VALUE.yourDay} span={span}>
        <NotRead what="Tasks" />
      </Card>
    );
  }
  const open = tasks.data.items.filter((t) => t.status === 'pending' || t.status === 'in_progress').slice(0, 5);
  if (open.length === 0) {
    return (
      <Card title="Your day" help={VALUE.yourDay} span={span} action={action}>
        <Empty
          illustration="tasks"
          title="Nothing to do"
          action={
            <Link className="btn primary" href="/tasks">
              New task
            </Link>
          }
        >
          Tasks people give you — and the ones the product raises — appear here.
        </Empty>
      </Card>
    );
  }
  return (
    <Card title="Your day" help={VALUE.yourDay} span={span} action={action}>
      <ul className="list day">
        {open.map((t) => (
          <li key={t.id}>
            <span className="kind" aria-hidden="true" />
            <div>
              <Link href="/tasks">{t.title}</Link>
              <small>{t.entityName === '' ? (emailOf.get(t.assignedTo) ?? '') : t.entityName}</small>
            </div>
            <span className={t.dueDate !== null && dueWord(t.dueDate, today) === 'Today' ? 'when today' : 'when'}>
              {t.overdue ? <span className="late">Overdue</span> : null}
              {t.dueDate === null ? 'No date' : dueWord(t.dueDate, today)}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ------------------------------------------------------------------- dates --

/**
 * "Today", "Tomorrow", or the short date. A date comparison, not money; the
 * server has already said which task is overdue (`task.overdue`), so this only
 * chooses the word.
 */
function dueWord(dueDate: string, today: Date): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
  const todayKey = fmt.format(today);
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  if (dueDate === todayKey) return 'Today';
  if (dueDate === fmt.format(tomorrow)) return 'Tomorrow';
  return dayDate(dueDate);
}

/** "yesterday", or the short date, for a report's day against today — both the server's dates. */
function relativeDay(day: string, today: string): string {
  const before = new Date(new Date(`${today}T00:00:00Z`).getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (day === before) return 'yesterday';
  return `on ${dayDate(day)}`;
}

/** "Fri 18 Sep" for a `YYYY-MM-DD`. */
function dayDate(iso: string): string {
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(
    new Date(`${iso}T00:00:00+05:30`),
  );
}
