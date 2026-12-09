import { describe, expect, it } from 'vitest';
import { approvalSteps, type ApprovedDecision, type StepStage } from '../src/domain/approval-steps.js';

/**
 * Each step shape the order screens drew when the rule lived in
 * `apps/web/lib/approval-steps.ts`, now decided here (later-list item 6).
 */
const CHAIN: StepStage[] = [
  { name: 'Finance', sequence: 2, minApprovals: 1 },
  { name: 'Project manager', sequence: 1, minApprovals: 2 },
  { name: 'Director', sequence: 3, minApprovals: 1 },
];
const approved = (stage: string, approverId: string, occurredAt: string): ApprovedDecision => ({ stage, approverId, occurredAt });

describe('an order’s approval steps', () => {
  it('no active chain: no steps at all', () => {
    expect(approvalSteps([], [], null, 'pending_approval')).toBeNull();
  });

  it('in chain order, whatever order the stages come in', () => {
    expect(approvalSteps(CHAIN, [], null, 'draft')?.map((s) => s.stage)).toEqual(['Project manager', 'Finance', 'Director']);
  });

  it('done when a stage holds its approvals, named by the last approver and when', () => {
    const steps = approvalSteps(
      CHAIN,
      [approved('Project manager', 'p-1', '2026-09-20 10:00:00+05:30'), approved('Project manager', 'p-2', '2026-09-21 11:00:00+05:30')],
      { stageName: 'Finance', approverRole: 'finance', days: 3 },
      'pending_approval',
    );
    expect(steps?.[0]).toEqual({ stage: 'Project manager', sequence: 1, state: 'done', decidedBy: 'p-2', decidedAt: '2026-09-21 11:00:00+05:30', waitingForRole: null, waitingDays: null });
  });

  it('now where the queue says it waits, with the role and the days', () => {
    const steps = approvalSteps(CHAIN, [approved('Project manager', 'p-1', 't1'), approved('Project manager', 'p-2', 't2')], { stageName: 'Finance', approverRole: 'finance', days: 1 }, 'pending_approval');
    expect(steps?.[1]).toEqual({ stage: 'Finance', sequence: 2, state: 'now', decidedBy: null, decidedAt: null, waitingForRole: 'finance', waitingDays: 1 });
  });

  it('later where it has not been reached — one approval short of two is not done', () => {
    const steps = approvalSteps(CHAIN, [approved('Project manager', 'p-1', 't1')], null, 'pending_approval');
    expect(steps?.map((s) => s.state)).toEqual(['later', 'later', 'later']);
  });

  it('an approved order has every stage behind it, recorded or not', () => {
    const steps = approvalSteps(CHAIN, [approved('Finance', 'f-1', 't1')], null, 'approved');
    expect(steps?.map((s) => [s.stage, s.state, s.decidedBy])).toEqual([
      ['Project manager', 'done', null],
      ['Finance', 'done', 'f-1'],
      ['Director', 'done', null],
    ]);
  });

  it('counts approvals only: a stage holds no approval that was a submission or a rejection', () => {
    // the caller passes approvals only (`approvedDecisions`); a stage with none is not done, however much else was recorded
    const steps = approvalSteps([{ name: 'Finance', sequence: 1, minApprovals: 1 }], [], { stageName: 'Finance', approverRole: 'finance', days: 0 }, 'pending_approval');
    expect(steps?.[0]?.state).toBe('now');
  });
});
