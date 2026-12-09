import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import { Empty, KebabMenu, Money, MoneyExact, PageHeader, Refusal, Section, UnreachableState, load, indiaDay } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { exportHref } from '../../../../lib/export';
import { mayExportLists } from '../../../../lib/may-export';
import { NewLeadDrawer } from '../new-lead-drawer';
import { QuickStageForm } from '../forms';
import { namesFor } from '../../../../lib/names';
import { leadStageLabel } from '../stage';

export const metadata = { title: 'Pipeline · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/** Stages a lead is still alive in. A board of closed leads is a report. */
const OPEN_STAGES = ['lead', 'qualified', 'proposal_shared', 'negotiation'] as const;
const VALUE = 'See where every open lead sits and what each stage is worth, before the weekly sales review.';

/**
 * Sales › Pipeline — `docs/design/05-sales.html`, "the board, a stage total
 * per column".
 *
 * One column per open stage, with the stage's total at its head — the
 * server's (`totals.byStage`), never summed here — and a card per lead:
 * client, scope, value, owner and the next step. The board does not drag:
 * a stage change is an edit under an optimistic lock, made on the lead.
 *
 * The board reads a bounded window (`limit: '200'`, the widest `/leads`
 * allows) and groups the cards it has by stage; a column whose server count
 * exceeds what arrived says "and N more" rather than dropping them.
 */
export default async function LeadBoardPage(): Promise<ReactNode> {
  const client = await apiAsCaller();
  const [pipeline, clients] = await Promise.all([
    load(client, API_ROUTES.listLeads, { query: { limit: '200', sort: 'value:desc' } }),
    load(client, API_ROUTES.listClients, { query: { limit: '200' } }),
  ]);
  const clientNames = clients.kind === 'ok' ? clients.data.items.map((c) => c.name) : [];

  if (pipeline.kind === 'unreachable') return <UnreachableState />;

  const totals = pipeline.kind === 'ok' ? pipeline.data.totals : null;
  const header = (
    <PageHeader
      crumbs={[{ href: '/crm/board', label: 'Sales' }]}
      title="Pipeline"
      help={VALUE}
      sub={
        totals === null ? undefined : (
          <>
            <Money wire={totals.total} /> in the pipeline · {totals.openCount} open · {totals.wonThisQuarter.count} won this quarter
          </>
        )
      }
      more={<KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('leads', {}, []) : undefined} refreshHref="/crm/board" />}
      primary={<NewLeadDrawer clientNames={clientNames} />}
    />
  );

  if (pipeline.kind === 'refused') {
    return (
      <>
        {header}
        <Section title="Pipeline">
          <Refusal error={pipeline.error} />
        </Section>
      </>
    );
  }

  const { items } = pipeline.data;
  const byStage = new Map(pipeline.data.totals.byStage.map((s) => [s.stage, s]));
  // the owners' names: a lookup for those ids, not the directory (RPT-C-12)
  const named = await namesFor(client, pipeline.kind === 'ok' ? pipeline.data.items.map((l) => l.ownerId) : []);
  const nameOf = new Map([...named].map(([id, n]) => [id, n.name] as const));
  // India's day, not the UTC day, which is yesterday from 00:00 to 05:30 IST
  const today = indiaDay(new Date().toISOString());

  return (
    <>
      {header}
      <div data-hero>
        <section className="card">
          <div className="card-b board">
            {items.length === 0 ? (
              <Empty illustration="leads" title="No leads yet" action={<NewLeadDrawer clientNames={clientNames} />}>
                Record the first opportunity, and the pipeline starts here.
              </Empty>
            ) : (
              <div className="kanban">
                {OPEN_STAGES.map((stage) => {
                  const column = items.filter((lead) => lead.stage === stage);
                  const stageTotals = byStage.get(stage);
                  // how many of this stage's leads did not arrive in the bounded read
                  const shown = column.length;
                  const known = stageTotals === undefined ? shown : stageTotals.count;
                  const hidden = known - shown;
                  return (
                    <div key={stage} className="kcol">
                      <div className="kh">
                        <span>{leadStageLabel(stage)}</span>
                        <span className="num">{stageTotals === undefined || stageTotals.count === 0 ? '—' : <MoneyExact wire={stageTotals.value} />}</span>
                      </div>
                      {column.length === 0 ? (
                        <p className="muted kempty">Nothing here yet</p>
                      ) : (
                        column.map((lead) => {
                          const owner = lead.ownerId === null ? null : (nameOf.get(lead.ownerId) ?? null);
                          const scope = [lead.projectType, lead.city].filter((s) => s !== '').join(' · ');
                          const overdue = lead.nextFollowupOn !== null && lead.nextFollowupOn < today;
                          return (
                            <div key={lead.id} className="kcard">
                              <Link href={`/crm/${lead.id}`}>
                                <b>{lead.clientName}</b>
                                {scope === '' ? null : <small>{scope}</small>}
                                <span className="num">
                                  <MoneyExact wire={lead.estimatedValue} />
                                </span>
                                <span className="who">
                                  {owner === null ? null : (
                                    <span className="avatar" aria-hidden="true">
                                      {owner.slice(0, 1).toUpperCase()}
                                    </span>
                                  )}
                                  {owner ?? 'No owner'} · {lead.nextFollowupOn === null ? 'no next step' : overdue ? `overdue ${lead.nextFollowupOn}` : `next ${lead.nextFollowupOn}`}
                                </span>
                              </Link>
                              <QuickStageForm
                                leadId={lead.id}
                                clientName={lead.clientName}
                                stage={lead.stage}
                                estimatedValue={lead.estimatedValue}
                                probabilityPct={lead.probabilityPct}
                                ownerId={lead.ownerId}
                                version={lead.version}
                              />
                            </div>
                          );
                        })
                      )}
                      {hidden > 0 ? <p className="muted kempty">and {hidden} more</p> : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
}
