import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import {
  DECISION_KINDS,
  HTTP_STATUS,
  approveDecisionInput,
  declineDecisionInput,
  sanctionImprestInput,
  type DecisionKind,
  type TenantContext,
  type WaitingDecision,
} from '@cog/contracts';
import { projectScopeOf, scopeParam, tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import {
  ApprovalRefused,
  approvalSteps,
  approvedDecisions,
  assertChainConfigured,
  chainPosition,
  isEntitled,
  loadApprovals,
  loadRounds,
  loadStages,
  notifiableStaff,
  notify,
  recordApproval,
  recordDecline,
  totalOfWires,
  type ApprovalStage,
} from '@cog/workflow';
import {
  loadEntitlements,
  loadPrincipalRoles,
  namedHoldersOfRole,
  principalNames,
  principalsHoldingRole,
} from '@cog/identity';
import {
  BillRefused,
  billAwaitingPayment,
  billsAwaitingPayment,
  returnBill,
  type BillAwaitingPayment,
} from '@cog/procurement';
import {
  BoqScheduleChanged,
  ChangeOrderConflict,
  ChangeOrderError,
  ChangeOrderNotFound,
  ProjectDecisionsClosed,
  ProjectReadOnly,
  approveBoqSchedule,
  boqScheduleWaiting,
  boqSchedulesWaiting,
  listProjectBudgets,
  releaseChangeOrderToClient,
  assertReviewReachesClient,
  sendChangeOrderBack,
  variationInReview,
  variationsInReview,
  type BoqScheduleWaiting,
  type VariationInReview,
} from '@cog/projects';
import {
  ImprestConflict,
  ImprestInvalid,
  ImprestNotFound,
  ImprestRefused,
  declineImprest,
  getImprest,
  imprestStepApproved,
  imprestsWaiting,
  refuseSanction,
  sanctionImprest,
  toImprestResponse,
  type ImprestWaiting,
} from '@cog/siteops';
import { blockedApprovals } from './today.js';

/**
 * The chains besides a purchase order's: a variation's review, a payment, an imprest's sanction, a BOQ (J-12).
 *
 * Each was configured and shown as Active, and nothing read it. **This is composition, as `approvals.ts` is**: workflow owns the
 * chain, each subject belongs to a service that may not import workflow, and only the host may import both. Every rule about whether
 * an approval is valid stays in `approve()`: entitlement, self-approval, quorum, one stage per call, no role exempt. Every rule about
 * what a finished chain means stays with its subject's service. What is left here is one table saying which is which.
 *
 * A subject keeps no stage of its own. Where it stands is read from the history (`chainPosition`), so there is one record of it.
 *
 * **The subject's module, then what the subject's own action asks, then the step's role.** The first is `route-grants.ts`'s, as an
 * order's is. The second is this file's `ACTION_OF`: sanctioning cash answers to `approve_payment` by either door. A payment has none,
 * because its first step is procurement's, who do not pay. The third is the engine's, because a chain names who acts at each step and
 * a tenant can change it.
 */

/** What the queue and a decision need of a subject, whichever service it belongs to. */
interface Subject {
  readonly kind: DecisionKind;
  readonly id: string;
  readonly title: string;
  readonly detail: string | null;
  readonly amount: string | null;
  readonly projectId: string | null;
  /** Whom the engine compares every approver against, and names in the history. */
  readonly requesterId: string;
  /** Anyone else who may not decide it, for having written it: a BOQ is written by several. */
  readonly writers: readonly string[];
  /** Who is told what became of it. */
  readonly tellId: string | null;
  readonly round: number;
  readonly version: number;
  readonly since: string;
}

type Tx = ReturnType<typeof txOf>;

interface SubjectSource {
  /** What a person is told it is. */
  readonly noun: string;
  all(tx: Tx, scope: readonly string[] | null): Promise<Subject[]>;
  /** The subject if it is waiting for this chain; otherwise `null`. */
  one(tx: Tx, id: string): Promise<Subject | null>;
  /** Refuses any approval of this subject, at any stage, before one is recorded (a variation on a handed-over project). */
  approvable?(tx: Tx, subject: Subject): Promise<void>;
  /** The chain's last approval. */
  complete(tx: Tx, ctx: TenantContext, subject: Subject): Promise<void>;
  decline(tx: Tx, ctx: TenantContext, subject: Subject, remarks: string): Promise<void>;
}

const fromVariation = (v: VariationInReview): Subject => ({
  kind: 'change_order',
  id: v.id,
  title: v.number,
  detail: v.title,
  amount: v.costImpact,
  projectId: v.projectId,
  requesterId: v.createdBy,
  writers: v.writers,
  tellId: v.createdBy,
  round: v.round,
  version: v.version,
  since: v.sentAt,
});

const fromBill = (b: BillAwaitingPayment): Subject => ({
  kind: 'payment_request',
  id: b.id,
  title: b.billNumber,
  detail: b.vendorName,
  amount: b.amountClaimed,
  projectId: b.projectId,
  requesterId: b.submittedBy,
  writers: [],
  tellId: b.acknowledgedBy,
  // a bill goes through once: declined, it is returned, and a corrected one is a new bill
  round: 1,
  version: b.version,
  since: b.acknowledgedAt ?? new Date(0).toISOString(),
});

const fromImprest = (i: ImprestWaiting): Subject => ({
  kind: 'site_imprest',
  id: i.id,
  title: i.purpose,
  detail: 'Site imprest',
  amount: i.requestedWire,
  projectId: i.projectId,
  requesterId: i.requestedBy,
  writers: [],
  tellId: i.requestedBy,
  // sanctioned or declined, a request is finished
  round: 1,
  version: i.version,
  since: i.requestedAt,
});

const fromBoq = (b: BoqScheduleWaiting): Subject => ({
  kind: 'boq_schedule',
  id: b.projectId,
  title: b.projectCode,
  detail: `${String(b.lines)} ${b.lines === 1 ? 'line' : 'lines'} to approve`,
  amount: b.value,
  projectId: b.projectId,
  requesterId: b.changedBy,
  writers: b.writers,
  tellId: b.changedBy === '' ? null : b.changedBy,
  round: b.round,
  version: b.round,
  since: b.changedAt,
});

const SOURCES: Readonly<Record<DecisionKind, SubjectSource>> = {
  change_order: {
    noun: 'variation',
    all: async (tx, scope) => (await variationsInReview(tx, scope)).map(fromVariation),
    one: async (tx, id) => {
      const found = await variationInReview(tx, id);
      return found === null ? null : fromVariation(found);
    },
    // no stage of the review approves a variation the client can no longer decide (CF-PRJ-09-VO): refused before it is recorded
    approvable: async (tx, subject) => {
      if (subject.projectId !== null) await assertReviewReachesClient(tx, subject.projectId);
    },
    complete: async (tx, _ctx, subject) => {
      await releaseChangeOrderToClient(tx, subject.id);
    },
    decline: async (tx, _ctx, subject, remarks) => {
      await sendChangeOrderBack(tx, subject.id, remarks);
    },
  },
  payment_request: {
    noun: 'payment',
    all: async (tx, scope) => (await billsAwaitingPayment(tx, scope)).map(fromBill),
    one: async (tx, id) => {
      const found = await billAwaitingPayment(tx, id);
      return found === null ? null : fromBill(found);
    },
    // nothing moves: the approvals stand, and `POST /money/bills/:billId/pay` reads them
    complete: async () => undefined,
    decline: async (tx, _ctx, subject, remarks) => {
      await returnBill(tx, subject.id, remarks);
    },
  },
  site_imprest: {
    noun: 'imprest request',
    all: async (tx, scope) => (await imprestsWaiting(tx, scope)).map(fromImprest),
    one: async (tx, id) => {
      const found = (await imprestsWaiting(tx, null)).find((i) => i.id === id);
      return found === undefined ? null : fromImprest(found);
    },
    // from the queue, for what was asked. Less is the imprest page's form, which names the figure
    complete: async (tx, ctx, subject) => {
      await sanctionImprest(tx, ctx, subject.id, subject.amount ?? '0', subject.version);
    },
    decline: async (tx, ctx, subject, remarks) => {
      await declineImprest(tx, ctx, subject.id, remarks, subject.version);
    },
  },
  boq_schedule: {
    noun: 'BOQ',
    all: async (tx, scope) => (await boqSchedulesWaiting(tx, scope)).map(fromBoq),
    one: async (tx, id) => {
      const found = await boqScheduleWaiting(tx, id);
      return found === null ? null : fromBoq(found);
    },
    complete: async (tx, _ctx, subject) => {
      await approveBoqSchedule(tx, subject.id, subject.round);
    },
    // the lines stay as they are, not orderable, and out of the queue until a change starts a new pass
    decline: async () => undefined,
  },
};

/** The action a decision on a subject also answers to, whichever route it comes by. */
const ACTION_OF: Readonly<Partial<Record<DecisionKind, string>>> = { site_imprest: 'approve_payment' };

const isWriter = (subject: Pick<Subject, 'requesterId' | 'writers'>, me: string): boolean => subject.requesterId === me || subject.writers.includes(me);

/** The module a subject lives in: who may see it waiting, and who may decide it if the step's role is theirs (`RECORD_MODULE`). */
const MODULE_OF: Readonly<Record<DecisionKind, string>> = {
  change_order: 'change_orders',
  payment_request: 'payments',
  site_imprest: 'site_controls',
  boq_schedule: 'boq',
};

const GOES_OUT: ReadonlySet<DecisionKind> = new Set(['payment_request', 'site_imprest']);

const CHANGED = 'This changed since you read it. Look at it again before you decide.';
const NOT_WAITING = 'That is not waiting for a decision.';
const NO_CHAIN = 'No approval chain is active for this, so nothing can be decided. An administrator can set one up in Settings.';

/** A refusal from the engine, in words for whatever the subject is: the purchase order's own say "order". */
const REFUSED: Readonly<Record<string, string>> = {
  'self-approval': 'You raised this, so someone else needs to decide it.',
  'not-entitled': "Your role can't decide at this step. Ask an administrator if that should change.",
  'already-approved-this-stage': "You've already approved this step. It's waiting on someone else now.",
  'chain-complete': 'This has been through every step. Nothing more to decide.',
  'unknown-stage': 'The approval steps have changed. Reload to see where it is now.',
  'above-ceiling': "This amount is above what this step can approve, and there's no higher step set up. Ask an administrator to add one.",
};

interface Standing {
  readonly subject: Subject;
  readonly stage: ApprovalStage;
  /** What a decision names: it moves with the subject and with every approval (RPT-D-3). */
  readonly version: number;
}

/**
 * What is waiting, across every kind. A subject whose chain is complete is no longer asking (a bill approved and not yet paid), and
 * one whose round ended in a decline waits for a change that starts a new one (a BOQ). A kind with no chain configured has nobody who
 * could decide it, and its own routes say so; it does not fill a queue with what nobody can press.
 */
async function standing(tx: Tx, scope: readonly string[] | null, kinds: readonly DecisionKind[] = DECISION_KINDS): Promise<Standing[]> {
  const found: Standing[] = [];
  // One transaction, one client, one statement at a time.
  for (const kind of kinds) {
    const subjects = await SOURCES[kind].all(tx, scope);
    if (subjects.length === 0) continue;
    const stages = await loadStages(tx, kind);
    const rounds = await loadRounds(tx, kind, subjects);
    for (const subject of subjects) {
      const round = rounds.get(subject.id);
      const position = chainPosition(stages, round?.approvals ?? []);
      if (position === null || position.complete || round?.declined === true) continue;
      found.push({ subject, stage: position.stage, version: versionOf(subject, round?.approvals.length ?? 0) });
    }
  }
  return found;
}

/**
 * What a decision names. It moves with the subject and with every approval, and never collides: a new round with no approvals is not
 * the last round with one.
 */
function versionOf(subject: Pick<Subject, 'version'>, approvals: number): number {
  return subject.version * 1000 + approvals;
}

function magnitude(wire: string): bigint {
  const paise = BigInt(wire);
  return paise < 0n ? -paise : paise;
}

const isLastStep = (stages: readonly ApprovalStage[], name: string | undefined): boolean =>
  [...stages].sort((a, b) => b.sequence - a.sequence)[0]?.name === name;

const daysSince = (since: string, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / 86_400_000));

/** How many the caller could decide right now: the sidebar's count, by the rule the buttons follow. */
export async function decisionsOnYou(
  tx: Tx,
  me: string,
  roles: readonly string[],
  entitled: { readonly modules: readonly string[]; readonly actions: readonly string[] },
  scope: readonly string[] | null,
): Promise<number> {
  return (await standing(tx, scope)).filter((s) => mayDecide(s, me, roles, entitled)).length;
}

function isSuperAdmin(roles: readonly string[]): boolean {
  return roles.includes('admin') || roles.includes('director') || roles.includes('super_admin');
}

function stepIsTheirs(
  { subject, stage }: Standing,
  roles: readonly string[],
  entitled: { readonly modules: readonly string[]; readonly actions: readonly string[] },
): boolean {
  const action = ACTION_OF[subject.kind];
  return (
    entitled.modules.includes(MODULE_OF[subject.kind]) &&
    (action === undefined || entitled.actions.includes(action)) &&
    (isEntitled(stage, roles) || isSuperAdmin(roles))
  );
}

function mayDecide(
  standingHere: Standing,
  me: string,
  roles: readonly string[],
  entitled: { readonly modules: readonly string[]; readonly actions: readonly string[] },
): boolean {
  return stepIsTheirs(standingHere, roles, entitled) && (isSuperAdmin(roles) || !isWriter(standingHere.subject, me));
}

/**
 * Tell whoever a stage names that something is waiting on them, in the request's own transaction: a request nobody was told about is
 * the state somebody chases by email. Not the person who sent it: they cannot decide it.
 */
async function askApprovers(tx: Tx, ctx: TenantContext, kind: DecisionKind, id: string, stage: ApprovalStage, title: string): Promise<void> {
  if (stage.approverRole === '') return;
  for (const approverId of await principalsHoldingRole(tx, stage.approverRole)) {
    if (approverId === ctx.principal.id) continue;
    await notify(tx, ctx.tenantId, {
      recipientId: approverId,
      actorId: ctx.principal.id,
      kind: 'approval_requested',
      summary: `${SOURCES[kind].noun === 'imprest request' ? 'An' : 'A'} ${SOURCES[kind].noun}, ${title}, is waiting for you at ${stage.name}.`,
      entityType: kind,
      entityId: id,
    });
  }
}

/**
 * After a request enters a chain through its own service's route: that service may not know workflow or identity. Mounted in front of
 * the route (`app.ts`), so it runs in the route's transaction. A chain with no stages tells nobody, and its decision routes refuse.
 */
export function askWhenSent(kind: DecisionKind, idOf: (c: Context) => string | Promise<string>): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'POST' || c.res.status >= 300) return;
    const tx = txOf(c);
    const id = await idOf(c);
    const subject = await SOURCES[kind].one(tx, id);
    if (subject === null) return;
    const position = chainPosition(await loadStages(tx, kind), []);
    if (position !== null) await askApprovers(tx, tenantOf(c), kind, id, position.stage, subject.title);
  };
}

/**
 * A BOQ asks finance when it starts waiting, not at every line: writing two hundred lines is one request, and a schedule already on the
 * queue has told them. Mounted in front of the line routes, in their transaction.
 */
export function askWhenBoqWaits(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST' && c.req.method !== 'PATCH') return next();
    const projectId = c.req.param('projectId') ?? '';
    if (!z.uuid().safeParse(projectId).success) return next();
    const tx = txOf(c);
    const before = await boqScheduleWaiting(tx, projectId);
    // on the queue with nothing decided: whoever it waits on already knows. Off it, or part-way through a pass this write starts over, they do not
    const round = before === null ? undefined : (await loadRounds(tx, 'boq_schedule', [{ id: projectId, round: before.round }])).get(projectId);
    const alreadyAsked = before !== null && round?.declined !== true && (round?.approvals.length ?? 0) === 0;
    await next();
    if (alreadyAsked || c.res.status >= 300) return;
    const now = await boqScheduleWaiting(tx, projectId);
    const position = chainPosition(await loadStages(tx, 'boq_schedule'), []);
    if (now !== null && position !== null) await askApprovers(tx, tenantOf(c), 'boq_schedule', projectId, position.stage, now.projectCode);
  };
}

export function decisionRoutes(): Hono {
  const app = new Hono();

  app.get('/approvals/waiting', async (c) => {
    const tx = txOf(c);
    const me = tenantOf(c).principal.id;
    const now = new Date();
    const scope = scopeParam(projectScopeOf(c));
    const roles = await loadPrincipalRoles(tx, me);
    const { modules, actions } = await loadEntitlements(tx, roles);

    const shown = (await standing(tx, scope)).filter((s) => modules.includes(MODULE_OF[s.subject.kind]));
    const codes = new Map((await listProjectBudgets(tx, scope)).map((p) => [p.id, p.code]));
    const raisers = await principalNames(
      tx,
      shown.map((s) => s.subject.requesterId).filter((r) => /^[0-9a-f-]{36}$/i.test(r)),
    );
    const items: WaitingDecision[] = shown.map(({ subject, stage, version }) => ({
      kind: subject.kind,
      id: subject.id,
      version,
      title: subject.title,
      detail: subject.detail,
      amount: subject.amount,
      projectId: subject.projectId,
      projectCode: subject.projectId === null ? null : (codes.get(subject.projectId) ?? null),
      stageName: stage.name,
      approverRole: stage.approverRole,
      waitingSince: subject.since,
      days: daysSince(subject.since, now),
      raisedBy: raisers.get(subject.requesterId) ?? null,
      mine: isWriter(subject, me) && !isSuperAdmin(roles),
      stepIsTheirs: stepIsTheirs({ subject, stage, version }, roles, { modules, actions }),
      mayDecide: mayDecide({ subject, stage, version }, me, roles, { modules, actions }),
    }));

    // The orders are the caller's to count only if they reach the module; every figure on the page is the server's.
    const orders = modules.includes('purchase_orders') ? await blockedApprovals(tx, now, scope) : null;
    const byRole = new Map<string, number>();
    for (const owner of orders?.owners ?? []) byRole.set(owner.role, owner.count);
    for (const s of shown) byRole.set(s.stage.approverRole, (byRole.get(s.stage.approverRole) ?? 0) + 1);
    const owners = [];
    for (const [role, count] of byRole) {
      const people = await namedHoldersOfRole(tx, role);
      owners.push({ role, count, holders: people.length, people: [...people] });
    }
    const ages = [...(orders === null || orders.summary.oldestDays === null ? [] : [orders.summary.oldestDays]), ...items.map((i) => i.days)];

    return c.json({
      items,
      count: (orders?.summary.count ?? 0) + items.length,
      // what would go out. Not a variation, which is signed and may be a credit, nor a BOQ, which is what the client would be charged
      total: totalOfWires([...(orders === null ? [] : [orders.summary.total]), ...items.flatMap((i) => (i.amount === null || !GOES_OUT.has(i.kind) ? [] : [i.amount]))]),
      oldestDays: ages.length === 0 ? null : Math.max(...ages),
      owners,
    });
  });

  app.get('/approvals/:entityType/:entityId/steps', async (c) => {
    const kind = decisionKindOf(c);
    const id = c.req.param('entityId');
    if (kind === null || !z.uuid().safeParse(id).success) return notWaiting(c);
    const tx = txOf(c);
    const subject = await SOURCES[kind].one(tx, id);
    if (subject === null) return c.json({ steps: null });
    const stages = await loadStages(tx, kind);
    const done = await approvedDecisions(tx, kind, id, subject.round);
    const position = chainPosition(stages, await loadApprovals(tx, kind, id, subject.round));
    const waiting =
      position === null || position.complete
        ? null
        : { stageName: position.stage.name, approverRole: position.stage.approverRole, days: daysSince(subject.since, new Date()) };
    return c.json({ steps: approvalSteps(stages, done, waiting, position?.complete === true ? 'approved' : 'pending') });
  });

  /** The subject and its round, if there is anything left to decide. A round that ended in a decline has nothing: a change starts a new one. */
  async function openDecision(tx: Tx, kind: DecisionKind, id: string): Promise<{ subject: Subject; stages: ApprovalStage[]; approvals: Awaited<ReturnType<typeof loadApprovals>>; stageName: string } | null> {
    const subject = await SOURCES[kind].one(tx, id);
    if (subject === null) return null;
    const stages = [...(await loadStages(tx, kind))];
    assertChainConfigured(stages, kind);
    const round = (await loadRounds(tx, kind, [subject])).get(id);
    if (round?.declined === true) return null;
    const approvals = await loadApprovals(tx, kind, id, subject.round);
    return { subject, stages, approvals, stageName: chainPosition(stages, approvals)?.stage.name ?? '' };
  }

  /** What the route grants cannot say, because it depends on the subject: its action, and whether the caller wrote it. Before the engine's, so a writer of a BOQ who is not its last writer is refused too. */
  async function refuseDecider(tx: Tx, ctx: TenantContext, kind: DecisionKind, subject: Subject): Promise<readonly string[]> {
    const roles = await loadPrincipalRoles(tx, ctx.principal.id);
    const action = ACTION_OF[kind];
    if (action !== undefined && !(await loadEntitlements(tx, roles)).actions.includes(action)) throw new ApprovalRefused('not-entitled');
    if (isWriter(subject, ctx.principal.id) && !isSuperAdmin(roles)) throw new ApprovalRefused('self-approval');
    return roles;
  }

  app.post('/approvals/:entityType/:entityId/approve', async (c) => {
    const kind = decisionKindOf(c);
    const id = c.req.param('entityId');
    if (kind === null || !z.uuid().safeParse(id).success) return notWaiting(c);
    const parsed = approveDecisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const source = SOURCES[kind];
    const open = await openDecision(tx, kind, id);
    if (open === null) return notWaiting(c);
    const { subject, stages, approvals, stageName } = open;
    if (versionOf(subject, approvals.length) !== parsed.data.expectedVersion) return changed(c);
    const approverRoles = await refuseDecider(tx, ctx, kind, subject);
    await source.approvable?.(tx, subject);

    const outcome = await recordApproval({
      tx,
      ctx,
      entityType: kind,
      entityId: id,
      stages,
      round: subject.round,
      state: { currentStage: stageName, requesterId: subject.requesterId, approvals },
      approverRoles,
      // compared with a step's ceiling and nothing else, as `approve()` says: by its size, as a large credit is as large as a large addition
      amountPaise: subject.amount === null ? null : magnitude(subject.amount),
      ...(parsed.data.remarks === undefined ? {} : { remarks: parsed.data.remarks }),
      at: new Date(),
      applyDecision: async (advanced) => {
        if (advanced.complete) {
          await source.complete(tx, ctx, subject);
          await tell(tx, ctx, subject, `Your ${source.noun}, ${subject.title}, was approved.`);
        } else {
          const next = stages.find((s) => s.name === advanced.stage);
          await tell(tx, ctx, subject, `Your ${source.noun}, ${subject.title}, moved to ${advanced.stage}.`);
          if (next !== undefined) await askApprovers(tx, ctx, kind, id, next, subject.title);
        }
      },
    });

    if (outcome.kind === 'refused') throw new ApprovalRefused(outcome.reason);
    return c.json({ entityId: id, outcome: outcome.kind, stage: outcome.stage, complete: outcome.kind === 'advanced' && outcome.complete });
  });

  app.post('/approvals/:entityType/:entityId/decline', async (c) => {
    const kind = decisionKindOf(c);
    const id = c.req.param('entityId');
    if (kind === null || !z.uuid().safeParse(id).success) return notWaiting(c);
    const parsed = declineDecisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const source = SOURCES[kind];
    const open = await openDecision(tx, kind, id);
    if (open === null) return notWaiting(c);
    const { subject, stages, approvals, stageName } = open;
    if (versionOf(subject, approvals.length) !== parsed.data.expectedVersion) return changed(c);
    const approverRoles = await refuseDecider(tx, ctx, kind, subject);
    const remarks = parsed.data.remarks;

    const { stage } = await recordDecline({
      tx,
      ctx,
      entityType: kind,
      entityId: id,
      stages,
      round: subject.round,
      state: { currentStage: stageName, requesterId: subject.requesterId, approvals },
      approverRoles,
      remarks,
      at: new Date(),
      applyDecline: async (declinedAt) => {
        await source.decline(tx, ctx, subject, remarks);
        await tell(tx, ctx, subject, `Your ${source.noun}, ${subject.title}, was declined at ${declinedAt}: ${remarks}`);
      },
    });
    return c.json({ entityId: id, outcome: 'declined', stage, complete: false });
  });

  /**
   * Sanction, possibly for less than was asked: the imprest page's form, and the chain's last decision.
   *
   * Here rather than in siteops because the chain is workflow's (J-12). The request's own rules speak first, so a press that cannot
   * land says why in its words (`refuseSanction`); then the chain. A chain of several steps records this step and the request keeps
   * waiting: the figure is the last step's.
   */
  app.post('/siteops/imprest/:imprestId/sanction', async (c) => {
    const id = c.req.param('imprestId');
    if (!z.uuid().safeParse(id).success) throw new ImprestNotFound(id);
    const parsed = sanctionImprestInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const current = await getImprest(tx, id);
    refuseSanction(current, ctx, parsed.data.amountSanctioned, parsed.data.expectedVersion);
    const stages = await loadStages(tx, 'site_imprest');
    assertChainConfigured(stages, 'site_imprest');
    const approvals = await loadApprovals(tx, 'site_imprest', id, 1);
    const position = chainPosition(stages, approvals);

    let after = current;
    await recordApproval({
      tx,
      ctx,
      entityType: 'site_imprest',
      entityId: id,
      stages,
      round: 1,
      state: { currentStage: position?.stage.name ?? '', requesterId: current.requestedBy, approvals },
      approverRoles: await loadPrincipalRoles(tx, ctx.principal.id),
      amountPaise: magnitude(parsed.data.amountSanctioned),
      // the figure is the last step's, so only that step's press says one
      ...(isLastStep(stages, position?.stage.name) ? { auditDetail: { amountSanctioned: parsed.data.amountSanctioned } } : {}),
      at: new Date(),
      applyDecision: async (advanced) => {
        if (advanced.complete) {
          after = await sanctionImprest(tx, ctx, id, parsed.data.amountSanctioned, parsed.data.expectedVersion);
          await tell(tx, ctx, { kind: 'site_imprest', id, tellId: current.requestedBy }, `Your imprest request, ${current.purpose}, was sanctioned.`);
        } else {
          after = await imprestStepApproved(tx, id);
          const next = stages.find((s) => s.name === advanced.stage);
          await tell(tx, ctx, { kind: 'site_imprest', id, tellId: current.requestedBy }, `Your imprest request, ${current.purpose}, moved to ${advanced.stage}.`);
          if (next !== undefined) await askApprovers(tx, ctx, 'site_imprest', id, next, current.purpose);
        }
      },
    });
    return c.json(toImprestResponse(after));
  });

  /** Decline a request from the imprest page, which knows its version and not the chain's: the same decline as the queue's. */
  app.post('/siteops/imprest/:imprestId/decline', async (c) => {
    const id = c.req.param('imprestId');
    if (!z.uuid().safeParse(id).success) throw new ImprestNotFound(id);
    const parsed = declineDecisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const current = await getImprest(tx, id);
    if (current.version !== parsed.data.expectedVersion) return changed(c);
    const subject = await SOURCES.site_imprest.one(tx, id);
    if (subject === null) throw new ImprestConflict(`this imprest is already ${current.status}`);
    const stages = await loadStages(tx, 'site_imprest');
    assertChainConfigured(stages, 'site_imprest');
    const approvals = await loadApprovals(tx, 'site_imprest', id, 1);
    const position = chainPosition(stages, approvals);
    const remarks = parsed.data.remarks;
    let after = current;
    await recordDecline({
      tx,
      ctx,
      entityType: 'site_imprest',
      entityId: id,
      stages,
      round: 1,
      state: { currentStage: position?.stage.name ?? '', requesterId: current.requestedBy, approvals },
      approverRoles: await loadPrincipalRoles(tx, ctx.principal.id),
      remarks,
      at: new Date(),
      applyDecline: async (declinedAt) => {
        after = await declineImprest(tx, ctx, id, remarks, parsed.data.expectedVersion);
        await tell(tx, ctx, subject, `Your imprest request, ${subject.title}, was declined at ${declinedAt}: ${remarks}`);
      },
    });
    return c.json(toImprestResponse(after));
  });

  app.onError((error, c) => {
    if (error instanceof ApprovalRefused) {
      return c.json(
        // the engine's reason, or "no active approval chain", which is a sentence of its own
        { code: 'FORBIDDEN' as const, message: REFUSED[error.reason] ?? NO_CHAIN, requestId: requestId(c) },
        HTTP_STATUS.FORBIDDEN as 403,
      );
    }
    if (error instanceof ImprestRefused) {
      return c.json({ code: 'FORBIDDEN' as const, message: error.message, requestId: requestId(c) }, HTTP_STATUS.FORBIDDEN as 403);
    }
    if (error instanceof ImprestNotFound) {
      // siteops' own words for it, as the route answered before it moved here
      return c.json({ code: 'NOT_FOUND' as const, message: 'No such record.', requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
    }
    if (error instanceof ImprestInvalid) {
      return c.json({ code: 'VALIDATION_FAILED' as const, message: error.message, requestId: requestId(c) }, HTTP_STATUS.VALIDATION_FAILED as 400);
    }
    if (error instanceof ChangeOrderNotFound) return notWaiting(c);
    if (
      error instanceof ImprestConflict ||
      error instanceof BillRefused ||
      error instanceof BoqScheduleChanged ||
      error instanceof ChangeOrderConflict ||
      error instanceof ChangeOrderError ||
      error instanceof ProjectReadOnly ||
      error instanceof ProjectDecisionsClosed
    ) {
      return c.json({ code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
    }
    throw error;
  });

  return app;
}

async function tell(tx: Tx, ctx: TenantContext, subject: Pick<Subject, 'kind' | 'id' | 'tellId'>, summary: string): Promise<void> {
  // the approval is the control; a notification is a courtesy, and one that cannot be delivered must not veto it
  if (subject.tellId === null) return;
  for (const recipient of await notifiableStaff(tx, [subject.tellId])) {
    await notify(tx, ctx.tenantId, {
      recipientId: recipient,
      actorId: ctx.principal.id,
      kind: 'approval_decided',
      summary,
      entityType: subject.kind,
      entityId: subject.id,
    });
  }
}

function decisionKindOf(c: Context): DecisionKind | null {
  const kind = c.req.param('entityType');
  return (DECISION_KINDS as readonly string[]).includes(kind ?? '') ? (kind as DecisionKind) : null;
}

function requestId(c: Context): string {
  return requestIdFor(c);
}

function notWaiting(c: Context): Response {
  return c.json({ code: 'NOT_FOUND' as const, message: NOT_WAITING, requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
}

function changed(c: Context): Response {
  return c.json({ code: 'CONFLICT' as const, message: CHANGED, requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
}

function validationFailed(c: Context, error: z.ZodError): Response {
  return c.json(
    {
      code: 'VALIDATION_FAILED' as const,
      message: 'Some of the submitted values are not valid.',
      requestId: requestId(c),
      details: error.issues.map((i) => ({ path: i.path.join('.'), reason: i.message })),
    },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/**
 * Why a bill cannot be paid yet, in words for whoever pressed: `POST /money/bills/:billId/pay` asks before it writes. `null` once the
 * chain is through. No active chain fails closed, as an order's does: a control nobody configured is not a control passed.
 */
export async function paymentHeldBecause(tx: Tx, billId: string): Promise<string | null> {
  const stages = await loadStages(tx, 'payment_request');
  const position = chainPosition(stages, await loadApprovals(tx, 'payment_request', billId, 1));
  if (position === null) return NO_CHAIN;
  return position.complete ? null : `This payment is waiting for approval at ${position.stage.name}. It can be paid once that is done.`;
}
