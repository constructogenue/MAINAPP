'use client';

import type { ReactNode } from 'react';
import { useActionState } from 'react';
import { Notice, Refusal, RefusalLink, submitKeeping, UnreachableState } from '@cog/design-system';
import type { DecisionKind } from '@cog/contracts';
import { decideOrder, decideWaiting, type DecisionState } from './actions';

const IDLE: DecisionState = { message: null, refusal: null, unreachable: false };

/**
 * The decision, on the pane. Two submit buttons in one form, so the note goes
 * with whichever was pressed and both are reachable by Tab and Enter.
 *
 * Your own order offers no buttons at all — the server would refuse, and a
 * button that can only be refused is a trap. What shows instead is why. The
 * same for a role without `approve_po`, which the server requires of every
 * decision (`route-grants.ts`; CF-RG-101's Expected): the stage's role then
 * decides among the people who hold it.
 */
export function DecisionPane({
  orderId,
  version,
  after,
  ownOrder,
  mayDecide,
}: {
  orderId: string;
  /** The version this screen drew. A decision names it, and is refused on any other (RPT-D-3). */
  version: number;
  /** Where a decision that lands goes next. */
  after: string;
  ownOrder: boolean;
  /** The caller holds `approve_po`. */
  mayDecide: boolean;
}): ReactNode {
  const [state, dispatch, pending] = useActionState(decideOrder.bind(null, orderId, version, after), IDLE);

  // your own order first: it is the reason that holds whatever your role (T-SHELL-131)
  if (ownOrder) {
    return (
      <Notice tone="neutral" title="Not possible right now">
        You raised this order, so someone else needs to approve it.
      </Notice>
    );
  }

  if (!mayDecide) {
    return (
      <Notice tone="neutral" title="Not yours to decide">
        Deciding an order needs the &ldquo;Approve purchase orders&rdquo; permission, which your role does not have.
      </Notice>
    );
  }

  return (
    <form action={dispatch} onSubmit={(event) => submitKeeping(event, () => dispatch)} className="stack">
      <div className="field">
        <label htmlFor={`note-${orderId}`}>A note (needed to decline)</label>
        <textarea id={`note-${orderId}`} name="remarks" rows={2} />
        {/* an order priced above an agreed rate is approved with why (RPT-D-24) */}
        <p className="hint">An order priced above the vendor&rsquo;s agreed rate needs one to be approved, too.</p>
      </div>
      {state.unreachable ? <UnreachableState /> : null}
      {state.refusal === null ? null : <Refusal error={state.refusal} />}
      {state.message === null ? null : (
        <Notice tone="warn" title={state.message}>
          Nothing was recorded.
          <RefusalLink link={state.link} />
        </Notice>
      )}
      <div className="actions">
        <button type="submit" name="decision" value="approve" className="btn primary lg" disabled={pending}>
          {pending ? 'Recording…' : 'Approve'}
        </button>
        <button type="submit" name="decision" value="decline" className="btn danger lg" disabled={pending}>
          Decline
        </button>
      </div>
    </form>
  );
}

/**
 * The same decision, for a variation, a payment, an imprest request or a BOQ (J-12). The step's role decides who may, read from the
 * server: your own offers no buttons, and nor does a step that is someone else's.
 */
export function WaitingDecisionForm({
  kind,
  id,
  version,
  after,
  mine,
  mayDecide,
  approverRole,
}: {
  kind: DecisionKind;
  id: string;
  /** What this screen drew. A decision names it, and is refused on any other. */
  version: number;
  after: string;
  mine: boolean;
  mayDecide: boolean;
  approverRole: string;
}): ReactNode {
  const [state, dispatch, pending] = useActionState(decideWaiting.bind(null, kind, id, version, after), IDLE);

  if (mine) {
    return (
      <Notice tone="neutral" title="Not possible right now">
        You raised this, so someone else needs to decide it.
      </Notice>
    );
  }
  if (!mayDecide) {
    return (
      <Notice tone="neutral" title="Not yours to decide">
        This step is for the {approverRole.replace(/_/g, ' ')} role, which yours is not.
      </Notice>
    );
  }
  return (
    <form action={dispatch} onSubmit={(event) => submitKeeping(event, () => dispatch)} className="stack">
      <div className="field">
        <label htmlFor={`note-${id}`}>A note (needed to decline)</label>
        <textarea id={`note-${id}`} name="remarks" rows={2} />
      </div>
      {state.unreachable ? <UnreachableState /> : null}
      {state.refusal === null ? null : <Refusal error={state.refusal} />}
      {state.message === null ? null : (
        <Notice tone="warn" title={state.message}>
          Nothing was recorded.
          <RefusalLink link={state.link} />
        </Notice>
      )}
      <div className="actions">
        <button type="submit" name="decision" value="approve" className="btn primary lg" disabled={pending}>
          {pending ? 'Recording…' : 'Approve'}
        </button>
        <button type="submit" name="decision" value="decline" className="btn danger lg" disabled={pending}>
          Decline
        </button>
      </div>
    </form>
  );
}
