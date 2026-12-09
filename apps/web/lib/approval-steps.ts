import type { ApprovalStep } from '@cog/contracts';
import type { Step } from '@cog/design-system';

/**
 * An order's approval steps, as the stepper draws them. Display only: which
 * step is done, which is waiting and which is later is decided by workflow
 * (`GET /purchase-orders/:id/approval-steps`, the rule the engine enforces).
 * This turns each step into words — who approved it and when, whom it waits
 * for and how long — and names people by the lookup the screen already has.
 */
export function drawSteps(
  steps: readonly ApprovalStep[] | null,
  approverLabel: (id: string) => string,
): readonly Step[] | null {
  if (steps === null) return null;
  return steps.map((step) => {
    switch (step.state) {
      case 'done':
        return {
          label: step.stage,
          state: 'done' as const,
          note: step.decidedBy === null ? 'Approved' : `${approverLabel(step.decidedBy)} · ${step.decidedAt ?? ''}`,
        };
      case 'now': {
        const days = step.waitingDays ?? 0;
        return {
          label: step.stage,
          state: 'now' as const,
          note: `Waiting for ${step.waitingForRole ?? ''} · ${String(days)} ${days === 1 ? 'day' : 'days'}`,
        };
      }
      case 'later':
        return { label: step.stage, state: 'later' as const, note: 'Not reached yet' };
    }
  });
}
