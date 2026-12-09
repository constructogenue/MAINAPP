import { z } from 'zod';
import { paiseWire } from '../money.js';
import { approvalOwner } from './today.js';

/**
 * What waits for a decision besides a purchase order (J-12).
 *
 * Each is a subject of a configured chain (`DEFAULT_CHAINS`). The word is the chain's entity type, which is what the approval
 * history and the audit trail file a decision under.
 */
export const DECISION_KINDS = ['change_order', 'payment_request', 'site_imprest', 'boq_schedule'] as const;
export const decisionKind = z.enum(DECISION_KINDS);
export type DecisionKind = z.infer<typeof decisionKind>;

export const waitingDecision = z.object({
  kind: decisionKind,
  /** The subject: a variation, a bill, an imprest request; for a BOQ, its project. */
  id: z.uuid(),
  /** What a decision names, and is refused on any other: it moves whenever the subject or its approvals do (RPT-D-3). */
  version: z.number().int(),
  /** The subject's own number or name. */
  title: z.string(),
  /** Who or what it is about: the vendor, the purpose, how many lines. */
  detail: z.string().nullable(),
  /** What it is worth; `null` when nothing is. */
  amount: paiseWire.nullable(),
  projectId: z.uuid().nullable(),
  projectCode: z.string().nullable(),
  stageName: z.string(),
  approverRole: z.string(),
  waitingSince: z.string(),
  days: z.number().int().min(0),
  /** The person who raised it, named; `null` when that is not a person on file. */
  raisedBy: z.string().nullable(),
  /** The caller raised this, so someone else decides it. */
  mine: z.boolean(),
  /** This step is the caller's: their role, and whatever the subject's own action asks. Whoever raised it, which `mine` says. */
  stepIsTheirs: z.boolean(),
  /** The caller may decide it at this step: the server's rule, read so a button that can only be refused is not drawn. */
  mayDecide: z.boolean(),
});
export type WaitingDecision = z.infer<typeof waitingDecision>;

export const waitingDecisionsResponse = z.object({
  items: z.array(waitingDecision),
  /** Everything waiting that the caller can see, purchase orders included: the server's count and figure, so no screen adds money. */
  count: z.number().int().min(0),
  total: paiseWire,
  oldestDays: z.number().int().min(0).nullable(),
  owners: z.array(approvalOwner),
});
export type WaitingDecisionsResponse = z.infer<typeof waitingDecisionsResponse>;

export const approveDecisionInput = z.object({
  expectedVersion: z.number().int(),
  remarks: z.string().max(2000).optional(),
});

export const declineDecisionInput = z.object({
  expectedVersion: z.number().int(),
  remarks: z.string().trim().min(1, 'is required').max(2000),
});

export const decisionOutcome = z.object({
  entityId: z.string(),
  outcome: z.enum(['advanced', 'awaiting-more', 'declined']),
  /** The step it now waits at, or the step it ended at. */
  stage: z.string(),
  complete: z.boolean(),
});
export type DecisionOutcome = z.infer<typeof decisionOutcome>;
