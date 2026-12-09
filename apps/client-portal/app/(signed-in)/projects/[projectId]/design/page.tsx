import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { Empty, Money, Notice, Pill, Refusal, Section, UnreachableState, indiaDay, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';
import { AcknowledgeBriefButton, DecideSelectionForm, ReviewDeliverableForms } from './forms';

export const dynamic = 'force-dynamic';

/** A brief's statements, in the words the brief uses for each kind. */
const STATEMENT_LABELS: Record<string, string> = {
  decision_maker: 'Who decides',
  client_supplied: 'You supply',
  assumption: 'Assumed',
  exclusion: 'Excluded',
};

/**
 * The client's design surface (J-08): the brief issued to them, the drawings out
 * for their review and the selections waiting on their word. Each is decided by
 * the client here, in their own name; the server holds who may.
 */
export default async function ClientDesignPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const design = await load(await apiAsCaller(), API_ROUTES.clientPortalDesign, { params: { projectId } });

  if (design.kind === 'unreachable') return <UnreachableState />;
  if (design.kind === 'refused') return <Refusal error={design.error} />;

  const { brief, deliverables, selections, decisionsOpen } = design.data;
  const nothing = brief === null && deliverables.length === 0 && selections.length === 0;

  return (
    <>
      <div className="pgh">
        <h1 className="pt">Design</h1>
        <p className="ps">
          {deliverables.length} drawing{deliverables.length === 1 ? '' : 's'} for review · {selections.length} selection
          {selections.length === 1 ? '' : 's'} waiting on you
        </p>
      </div>

      {nothing ? <Empty illustration="approvals" title="Nothing from the design team is waiting on you." /> : null}

      {decisionsOpen || nothing ? null : (
        <Notice tone="neutral" title="Decisions are closed">
          This project no longer takes decisions on its design here. What is below is as it was last decided.
        </Notice>
      )}

      {brief === null ? null : (
        <Section bare title="The brief" sub={`Version ${String(brief.version)}${brief.engagementType === '' ? '' : ` · ${brief.engagementType}`}`}>
          <div className="variation">
            {brief.scopeSummary === '' ? null : <p>{brief.scopeSummary}</p>}
            {brief.budgetMinPaise === null && brief.budgetMaxPaise === null ? null : (
              <p className="muted">
                Budget{' '}
                {brief.budgetMinPaise === null ? null : <Money wire={brief.budgetMinPaise} />}
                {brief.budgetMinPaise !== null && brief.budgetMaxPaise !== null ? ' to ' : null}
                {brief.budgetMaxPaise === null ? null : <Money wire={brief.budgetMaxPaise} />}
              </p>
            )}
            {brief.targetStartDate === null && brief.targetCompletionDate === null ? null : (
              <p className="muted">
                {brief.targetStartDate === null ? '' : `Start ${indiaDay(brief.targetStartDate)}`}
                {brief.targetStartDate !== null && brief.targetCompletionDate !== null ? ' · ' : ''}
                {brief.targetCompletionDate === null ? '' : `complete by ${indiaDay(brief.targetCompletionDate)}`}
              </p>
            )}
            {brief.approvalAuthority === '' ? null : <p className="muted">Approved by {brief.approvalAuthority}</p>}
            {brief.rooms.length === 0 ? null : (
              <ul>
                {brief.rooms.map((room) => (
                  <li key={room.id}>
                    <b>{room.roomName}</b>
                    {[
                      room.areaSqft === null ? '' : `${String(room.areaSqft)} sq ft`,
                      room.headcount === null ? '' : `${String(room.headcount)} people`,
                      room.purpose,
                      room.requirements,
                    ]
                      .filter((x) => x !== '')
                      .map((x) => ` · ${x}`)
                      .join('')}
                  </li>
                ))}
              </ul>
            )}
            {brief.statements.length === 0 ? null : (
              <ul>
                {brief.statements.map((st) => (
                  <li key={st.id}>
                    {STATEMENT_LABELS[st.kind] ?? st.kind}: {st.body}
                  </li>
                ))}
              </ul>
            )}
            {brief.status === 'acknowledged' ? (
              <p className="muted">
                You acknowledged this brief{brief.acknowledgedAt === null ? '' : ` on ${indiaDay(brief.acknowledgedAt)}`}.
              </p>
            ) : brief.status === 'superseded' ? (
              <p className="muted">The design team is revising this brief. Its next version comes to you here when it is sent.</p>
            ) : decisionsOpen ? (
              <AcknowledgeBriefButton projectId={projectId} briefId={brief.id} />
            ) : null}
          </div>
        </Section>
      )}

      {deliverables.length === 0 ? null : (
        <Section bare title="Drawings for your review" sub={`${deliverables.length} drawing${deliverables.length === 1 ? '' : 's'}`}>
          {deliverables.map((d) => (
            <div key={d.id} className="variation">
              <div className="vh">
                <b>{d.name}</b>
                <Pill tone="waiting">Waiting for you</Pill>
              </div>
              <p className="muted">
                {d.stage} · {d.versionLabel}
              </p>
              {/* a link only to a web address: the design team types it, and a client follows it (B22) */}
              {!/^https?:\/\//i.test(d.fileUrl) ? null : (
                <p>
                  <a href={d.fileUrl} target="_blank" rel="noreferrer">
                    Open the drawing
                  </a>
                </p>
              )}
              {decisionsOpen ? <ReviewDeliverableForms projectId={projectId} deliverableId={d.id} /> : null}
            </div>
          ))}
        </Section>
      )}

      {selections.length === 0 ? null : (
        <Section bare title="Selections waiting on you" sub={`${selections.length} selection${selections.length === 1 ? '' : 's'}`}>
          {selections.map((s) => (
            <div key={s.id} className="variation">
              <div className="vh">
                <b>{s.itemName}</b>
                <Pill tone="waiting">Waiting for you</Pill>
              </div>
              <p className="muted">
                {s.roomLabel} · {[s.modelSku, s.finish].filter((x) => x !== '').join(' · ')}
                {s.decisionDeadline === null ? '' : ` · decide by ${indiaDay(s.decisionDeadline)}`}
              </p>
              {decisionsOpen ? <DecideSelectionForm projectId={projectId} selectionId={s.id} /> : null}
            </div>
          ))}
        </Section>
      )}
    </>
  );
}
