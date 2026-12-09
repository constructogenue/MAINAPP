/**
 * An entity's approval steps — done, now, later — as a screen draws them.
 *
 * This was `apps/web/lib/approval-steps.ts`, the approval state recomputed in
 * the browser from the chain, the decisions and the queue (ARCHITECTURE §4).
 * It lives here now so the screen shows the rule the engine enforces, not a
 * copy of it: a stage is done when it holds as many APPROVALS as its
 * `minApprovals` — the same count `stageSatisfied` makes — and a submission, a
 * rejection or a withdrawal recorded at a stage is not an approval of it. An
 * approved entity has every stage behind it, whether or not a decision was
 * recorded at each. Only the ACTIVE chain is drawn, because only the active
 * chain is enforced; with none, there are no steps.
 */

export interface StepStage {
  readonly name: string;
  readonly sequence: number;
  readonly minApprovals: number;
}

export interface ApprovedDecision {
  readonly stage: string;
  readonly approverId: string;
  /** As recorded, `occurred_at::text`. */
  readonly occurredAt: string;
}

export interface WaitingAt {
  readonly stageName: string;
  readonly approverRole: string;
  readonly days: number;
}

export interface ApprovalStep {
  readonly stage: string;
  readonly sequence: number;
  readonly state: 'done' | 'now' | 'later';
  /** Done: the last approver at this stage, and when. Null when it is done because the entity is approved with no decision recorded here. */
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** Now: the role it waits for, and for how many whole days. */
  readonly waitingForRole: string | null;
  readonly waitingDays: number | null;
}

export function approvalSteps(
  stages: readonly StepStage[],
  approvals: readonly ApprovedDecision[],
  waiting: WaitingAt | null,
  entityState: string,
): readonly ApprovalStep[] | null {
  if (stages.length === 0) return null;
  const none = { decidedBy: null, decidedAt: null, waitingForRole: null, waitingDays: null };
  return [...stages]
    .sort((a, b) => a.sequence - b.sequence)
    .map((stage): ApprovalStep => {
      const at = approvals.filter((a) => a.stage === stage.name);
      const base = { stage: stage.name, sequence: stage.sequence };
      if (entityState === 'approved' && at.length === 0) return { ...base, state: 'done', ...none };
      if (at.length >= stage.minApprovals) {
        const last = at[at.length - 1];
        return { ...base, state: 'done', ...none, decidedBy: last?.approverId ?? null, decidedAt: last?.occurredAt ?? null };
      }
      if (waiting !== null && waiting.stageName === stage.name) {
        return { ...base, state: 'now', ...none, waitingForRole: waiting.approverRole, waitingDays: waiting.days };
      }
      return { ...base, state: 'later', ...none };
    });
}
