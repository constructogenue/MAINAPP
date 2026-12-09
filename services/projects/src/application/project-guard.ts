import { ShownRefusal } from '@cog/service-kit';
import type { TxLike } from './boq-writes.js';
import { ProjectNotFound } from './boq-writes.js';
import { projectOfRecord, type ProjectRecordKind } from './project-of.js';
import type { ProjectState } from '../domain/project-state.js';

/**
 * What a handed-over or closed project still allows (`docs/design/03-navigation.html`,
 * "Overview inside ANU-02 — handed over, and read-only"): snags, final bills
 * and retention are still worked from it, from Money; nothing else on it can
 * be raised or changed, and everything stays readable and exportable. A lost
 * project is final the same way.
 *
 * The rule lives here, once, and every project-scoped write in this service
 * asks it before touching a row: the BOQ's lines, a variation raised or
 * changed, a milestone and its progress, the brief, a deliverable, a
 * selection, the commercial agreement, a joinery package, a takeoff sheet, a
 * drawing, time booked and a client's decision recorded about a deliverable or
 * a selection (CF-PRJ-09). A client's decision on a variation asks `takesDecisions`
 * (CF-PRJ-09-VO), which a handed-over project refuses in the banner's words but
 * which a client may also be told, so it names no project code. The composition root asks it before an order is
 * raised on the project (from the BOQ or by hand), and hands `refuseIfReadOnly`
 * to site operations and the workflow service for what they raise on one: a
 * daily report, an imprest, a measurement, a recce, a site issue, a task, a
 * file filed on the project itself (RPT-D-20). The page shows the banner; the
 * server is what refuses.
 *
 * What the banner says is still worked is not asked: a snag and the handover
 * itself, a warranty claim, bills, payments and retention. Nor is closing out
 * what is already open: a BOQ or a variation already waiting for its approval,
 * a task done, edited or deleted, an issue resolved, an imprest reconciled; nor
 * who is on the team.
 */
export const READ_ONLY_STATES: ReadonlySet<ProjectState> = new Set(['handed_over', 'closed', 'lost']);

/** A write on a project no longer worked: a 409 in the banner's own words, from whichever router it reaches. */
export class ProjectReadOnly extends ShownRefusal {
  override readonly name: string = 'ProjectReadOnly';
  constructor(
    readonly projectCode: string,
    readonly state: ProjectState,
  ) {
    super(
      'CONFLICT',
      state === 'handed_over'
        ? `${projectCode} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`
        : `${projectCode} is ${state === 'closed' ? 'closed' : 'lost'} and final: nothing on it can be raised or changed.`,
    );
  }
}

/** The project's state, or not found. */
export async function projectStateOf(tx: TxLike, projectId: string): Promise<{ code: string; state: ProjectState }> {
  const rows = await tx.query<{ code: string; state: ProjectState }>(`SELECT code, state FROM projects.projects WHERE id = $1`, [projectId]);
  const row = rows[0];
  if (row === undefined) throw new ProjectNotFound(`no such project: ${projectId}`);
  return row;
}

/**
 * Whether a client's decision on a waiting variation can still be recorded: only while the project is worked. A handed-over
 * project takes none (CF-PRJ-09-VO): a decision changes what the job is worth, and the banner says nothing else on the
 * project can be raised or changed, so a variation still waiting at handover is withdrawn rather than signed off afterwards.
 * A closed or lost project is final.
 */
export function takesDecisions(state: ProjectState): boolean {
  return !READ_ONLY_STATES.has(state);
}

/**
 * Whether what is already open on a variation can be finished: withdrawn, or its own review approved or sent back. A
 * handed-over project still finishes what it has (the banner's "closing out what is already open"), so a variation waiting
 * at handover is not stranded; a closed or lost one is final.
 */
export function finishesVariations(state: ProjectState): boolean {
  return state !== 'closed' && state !== 'lost';
}

export class ProjectDecisionsClosed extends ShownRefusal {
  override readonly name: string = 'ProjectDecisionsClosed';
  constructor(readonly state: ProjectState) {
    // said to a client too, so it names no project code: they are not shown one
    super(
      'CONFLICT',
      state === 'handed_over'
        ? 'This project has been handed over: nothing else on it can be raised or changed, so this variation can no longer be decided.'
        : `This project is ${state === 'lost' ? 'lost' : 'closed'}, so this variation can no longer be decided.`,
    );
  }
}

/** A client's decision on a variation: refused once the project is handed over, closed or lost. */
export async function assertTakesDecisions(tx: TxLike, projectId: string): Promise<void> {
  const { state } = await projectStateOf(tx, projectId);
  if (!takesDecisions(state)) throw new ProjectDecisionsClosed(state);
}

/** Withdrawing a variation, or finishing its review: refused only once the project is closed or lost. */
export async function assertFinishesVariations(tx: TxLike, projectId: string): Promise<void> {
  const { state } = await projectStateOf(tx, projectId);
  if (!finishesVariations(state)) throw new ProjectDecisionsClosed(state);
}

/** Refuse a write on a project that is no longer worked. */
export async function assertProjectOpen(tx: TxLike, projectId: string): Promise<void> {
  const { code, state } = await projectStateOf(tx, projectId);
  if (READ_ONLY_STATES.has(state)) throw new ProjectReadOnly(code, state);
}

/**
 * A project this tenant has, or not found (404): for a write the read-only rule leaves open, a snag, the handover, a
 * warranty claim, the team, which reached the project's foreign key and answered 409 for a project not there (CF-RG-38).
 */
export async function assertProjectExists(tx: TxLike, projectId: string): Promise<void> {
  await projectStateOf(tx, projectId);
}

/**
 * Refuse a write on a project that is no longer worked, and leave a project that is not there to the caller: the
 * composition root hands this to site operations and workflow, which answer a project they do not have in their own
 * words (RPT-D-20).
 */
export async function refuseIfReadOnly(tx: TxLike, projectId: string): Promise<void> {
  const rows = await tx.query<{ code: string; state: ProjectState }>(`SELECT code, state FROM projects.projects WHERE id = $1`, [projectId]);
  const row = rows[0];
  if (row !== undefined && READ_ONLY_STATES.has(row.state)) throw new ProjectReadOnly(row.code, row.state);
}

/**
 * Refuse a write on a record of a project that is no longer worked, the record named by its own id. A record this tenant
 * does not have is left to the write's own not-found answer.
 */
export async function assertRecordOpen(
  tx: TxLike,
  kind: Extract<ProjectRecordKind, 'brief' | 'deliverable' | 'selection' | 'substitution' | 'joineryStage' | 'milestone'>,
  id: string,
): Promise<void> {
  // placed as the scope check places it (`project-of.ts`), so the two never disagree on a record's project
  const projectId = await projectOfRecord(tx, kind, id);
  if (typeof projectId === 'string') await assertProjectOpen(tx, projectId);
}
