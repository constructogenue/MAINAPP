'use client';

import type { ReactNode } from 'react';
import { Notice, RefusalLink, useKeptForm } from '@cog/design-system';
import { acknowledgeBrief, decideSelection, reviewDeliverable } from './actions';

type Kept = ReturnType<typeof useKeptForm>;

function Outcome({ kept }: { kept: Kept }): ReactNode {
  return (
    <>
      {kept.refusal === null ? null : (
        <Notice tone="bad">
          <span>{kept.refusal}</span>
          <RefusalLink link={kept.state.link} />
        </Notice>
      )}
      {kept.state.ok === null ? null : <Notice tone="neutral">{kept.state.ok}</Notice>}
    </>
  );
}

export function AcknowledgeBriefButton({ projectId, briefId }: { projectId: string; briefId: string }): ReactNode {
  const kept = useKeptForm(acknowledgeBrief.bind(null, projectId, briefId));
  return (
    <form {...kept.form}>
      <div className="actions">
        <button type="submit" className="btn primary lg" disabled={kept.pending}>
          Acknowledge this brief
        </button>
      </div>
      <Outcome kept={kept} />
    </form>
  );
}

/** A drawing out for review: approve it, or ask for a revision saying what to change. */
export function ReviewDeliverableForms({
  projectId,
  deliverableId,
}: {
  projectId: string;
  deliverableId: string;
}): ReactNode {
  const approve = useKeptForm(reviewDeliverable.bind(null, projectId, deliverableId));
  const revise = useKeptForm(reviewDeliverable.bind(null, projectId, deliverableId));
  return (
    <>
      <form {...approve.form}>
        <div className="actions">
          <button type="submit" name="decision" value="approved" className="btn primary lg" disabled={approve.pending}>
            Approve
          </button>
        </div>
        <Outcome kept={approve} />
      </form>
      <form {...revise.form}>
        <input type="hidden" name="decision" value="revision_requested" />
        <div className="field">
          <label htmlFor={`rev-${deliverableId}`}>What to change</label>
          <textarea id={`rev-${deliverableId}`} name="feedback" required rows={3} maxLength={2000} />
        </div>
        <div className="actions">
          <button type="submit" className="btn lg" disabled={revise.pending}>
            Ask for a revision
          </button>
        </div>
        <Outcome kept={revise} />
      </form>
    </>
  );
}

export function DecideSelectionForm({
  projectId,
  selectionId,
}: {
  projectId: string;
  selectionId: string;
}): ReactNode {
  const kept = useKeptForm(decideSelection.bind(null, projectId, selectionId));
  return (
    <form {...kept.form}>
      <div className="field">
        <label htmlFor={`note-${selectionId}`}>Note</label>
        <textarea id={`note-${selectionId}`} name="note" rows={2} maxLength={2000} />
      </div>
      <div className="actions">
        <button type="submit" name="decision" value="approved" className="btn primary lg" disabled={kept.pending}>
          Approve selection
        </button>
        <button type="submit" name="decision" value="alternative_requested" className="btn lg" disabled={kept.pending}>
          Ask for an alternative
        </button>
      </div>
      <Outcome kept={kept} />
    </form>
  );
}
