import { projectForRender } from '../../../../../lib/project-for-render';
import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../../lib/api';
import { terms } from '../../../../../lib/terms';
import { load, Notice, Pill } from '@cog/design-system';
import { formatBasisPoints } from '@cog/money';
import { Absent, Empty, Icon, MoneyExact, Section, Refusal, StatRow, Stat, UnreachableState } from '@cog/design-system';
import Link from 'next/link';
import { AddBoqLineForm } from './forms';
import { BulkImportBoqDrawer } from './bulk-import-drawer';
import { LinesTable } from './lines-table';
import { myEntitlements, mayExportLists } from '../../../../../lib/may-export';
import { ProjectHead, isReadOnly } from '../header';

export const dynamic = 'force-dynamic';

/**
 * The bill of quantities — Build's first tab, and the design's centrepiece.
 *
 * **Every total on this page came from the server.** `BoqView.js` computes
 * eight of them in the browser — `activeScheduleTotalBilling`,
 * `activeScheduleTotalCost`, `activeScheduleTotalProfit`,
 * `activeScheduleMarginPct`, `pendingItemsTotalCost`, `selectedItemsTotalCost`
 * and two counts (`:216-249`) — and renders a ninth per row as
 * `(item.qty * item.rate).toLocaleString('en-IN')` (`:768`). None of that is
 * reproduced: the endpoint returns `lineCount`, `value`, `cost` and `margin`.
 *
 * **Cost and margin are `null`, not zero, when any line has no cost rate.**
 * The uncosted lines named in the Cost stat's note are read straight off
 * `items` (`costRate === null`) — `boqResponse` has no separate list of them,
 * unlike `takeoffSummary`'s `uncostedItems`, so this is the one place that
 * name is built rather than read. `boqItem` has no compound "section.itemNo"
 * label the way the design's sample spells "2.2 and 3.1" — items carry a
 * `section` string and an `itemNo` as the BOQ writes it (1.1.2, E-01: J-15-NO), so the note names both.
 *
 * **The selection's bulk bar shows a count, never a sum.** No endpoint
 * returns the total of an arbitrary set of lines, and summing `amount`
 * client-side is exactly the BOQ-01 pattern this port exists to remove —
 * `HUMAN(DATA-boq-selection-sum)`.
 */
export default async function BoqPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const asked = (await searchParams)['new'] === '1';
  const client = await apiAsCaller();

  const [t, boq, vendors, me, owner] = await Promise.all([
    terms(),
    load(client, API_ROUTES.projectBoq, { params: { projectId } }),
    // a lookup: the widest window the endpoint allows
    load(client, API_ROUTES.listVendors, { query: { limit: '200' } }),
    myEntitlements(),
    projectForRender(projectId),
  ]);
  // raising an order from the lines needs the Orders module and `create_po`, which the server holds the line on
  const canOrder = me.kind === 'ok' && me.data.modules.includes('purchase_orders') && me.data.actions.includes('create_po');

  if (boq.kind === 'unreachable') return <UnreachableState />;
  if (boq.kind === 'refused') return <Refusal error={boq.error} />;

  const { items, totals } = boq.data;
  const vendorOptions =
    vendors.kind === 'ok'
      ? vendors.data.items
          .filter((v) => v.status === 'active')
          .map((v) => [v.id, `${v.code} — ${v.name}`] as const)
      : [];

  // a project no longer worked takes no line: the header drops its primary, and so does the rest of the page (CF-RG-19)

  const worked = owner.kind !== 'ok' || !isReadOnly(owner.data);
  const adding = asked && worked;
  const tradeCount = new Set(items.map((i) => i.section)).size;
  const uncosted = items.filter((i) => i.costRate === null);
  const uncostedLabels = uncosted.map((i) => `${i.section} ${i.itemNo}`);
  // J-12: what is waiting on "BOQ approval", and why the last pass of it said no, while that pass stands
  const awaiting = items.filter((i) => i.awaitingApproval).length;
  const decisions = awaiting === 0 ? null : await load(client, API_ROUTES.approvalHistory, { params: { entityType: 'boq_schedule', entityId: projectId } });
  const lastDecision = decisions !== null && decisions.kind === 'ok' ? decisions.data.items.at(-1) : undefined;
  const declined = lastDecision !== undefined && lastDecision.decision === 'rejected' && lastDecision.round === boq.data.approvalRound ? lastDecision : undefined;

  return (
    <>
      <ProjectHead
        projectId={projectId}
        section="Build"
        title={t.boq}
        help="Price the job line by line, and see the margin the moment every line carries a cost rate."
        actions={
          <div className="row">
            {worked ? <BulkImportBoqDrawer projectId={projectId} /> : null}
            <Link className="btn" href={`/projects/${projectId}/takeoff`}>
              Takeoff
            </Link>
            <Link className="btn" href="/estimation">
              Rate analysis
            </Link>
            {me.kind === 'ok' && me.data.modules.includes('purchase_orders') ? (
              <Link className="btn" href={`/projects/${projectId}/orders`}>Project orders</Link>
            ) : null}
            {(await mayExportLists()) ? (
              <a className="btn" href={`/export/boq?projectId=${projectId}`}>
                <Icon name="download" />
                Export
              </a>
            ) : null}
          </div>
        }
        primary={worked ? (
          <Link className="btn primary" href={`/projects/${projectId}/boq?new=1#add-line`}>
            <Icon name="plus" />
            Add a line
          </Link>
        ) : undefined}
      />
      {awaiting === 0 ? null : declined !== undefined ? (
        <Notice tone="warn" title={`Declined at ${declined.stageName}, with ${awaiting === 1 ? 'one line' : `${String(awaiting)} lines`} still waiting`}>
          {declined.remarks} Change what it asks for, and it goes back on <Link href="/approvals">Approvals</Link>.
        </Notice>
      ) : (
        <Notice tone="warn" title={`${awaiting === 1 ? 'One line is' : `${String(awaiting)} lines are`} waiting for approval`}>
          Nothing can be ordered against {awaiting === 1 ? 'it' : 'them'} until it has been through <Link href="/approvals">Approvals</Link>.
        </Notice>
      )}
      <StatRow>
        <Stat
          label="Basic Total (Pre-tax)"
          value={<MoneyExact wire={totals.value} />}
          delta={{ direction: 'flat', figure: `${totals.lineCount} lines`, period: `· ${tradeCount} trades` }}
        />
        <Stat
          label={`GST (${formatBasisPoints(totals.taxRateBp ?? 1800)})`}
          value={<MoneyExact wire={totals.gstAmount ?? '0'} />}
          delta={{ direction: 'flat', figure: 'Tax on basic value', period: '' }}
        />
        <Stat
          label="Grand Total (incl. Tax)"
          value={<MoneyExact wire={totals.totalWithTax ?? totals.value} />}
          delta={{ direction: 'flat', figure: 'Basic + GST', period: '' }}
        />
        <Stat
          internal
          label="Cost"
          value={
            totals.cost === null ? (
              <Absent why="At least one line has no cost rate yet." />
            ) : (
              <MoneyExact wire={totals.cost} />
            )
          }
          {...(totals.cost === null
            ? {
                delta: {
                  direction: 'flat' as const,
                  figure: `add cost rates on ${joinWithAnd(uncostedLabels)}`,
                  period: 'to see this',
                },
              }
            : {})}
        />
        <Stat
          internal
          label="Margin"
          value={
            totals.margin === null ? (
              <Absent why="Needs a cost total first." />
            ) : (
              <MoneyExact wire={totals.margin} />
            )
          }
          {...(totals.margin === null
            ? { delta: { direction: 'flat' as const, figure: 'appears with the cost', period: '' } }
            : {})}
        />
      </StatRow>

      {items.length > 0 ? (
        <Section title="Scope by section / trade" sub={`${tradeCount} sections`}>
          <div className="row">
            {Array.from(
              items.reduce((acc, item) => {
                const sec = item.section || 'General';
                acc.set(sec, (acc.get(sec) ?? 0) + 1);
                return acc;
              }, new Map<string, number>()),
            ).map(([sec, count]) => (
              <Pill key={sec} tone="idle">
                {sec} ({count})
              </Pill>
            ))}
          </div>
        </Section>
      ) : null}

      <div data-hero>
        <Section title="Lines" sub={`${String(totals.lineCount)} lines · ${String(tradeCount)} trades`} bare>
          {items.length === 0 ? (
            <Empty
              illustration="boq"
              title="No lines yet"
              {...(worked
                ? {
                    action: (
                      <Link className="btn primary" href={`/projects/${projectId}/boq?new=1#add-line`}>
                        <Icon name="plus" />
                        Add a line
                      </Link>
                    ),
                  }
                : {})}
            >
              {/* a project no longer worked takes no line: the empty state says what is there, not what to add (CF-PRJ-09) */}
              {worked
                ? `Add the first line, or copy the proposal’s ${t.boqLower} across from the lead it came from.`
                : `Nothing was added to this ${t.boqLower}, and no line can be added now.`}
            </Empty>
          ) : (
            <LinesTable projectId={projectId} rows={items} vendors={vendorOptions} clientValue={totals.value} canOrder={canOrder && worked} worked={worked} />
          )}
        </Section>
      </div>

      {adding ? (
        <Section bare title="Add a line">
          <div className="card-b" id="add-line">
            <AddBoqLineForm projectId={projectId} />
          </div>
        </Section>
      ) : null}
    </>
  );
}

function joinWithAnd(labels: readonly string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0]!;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]!}`;
}
