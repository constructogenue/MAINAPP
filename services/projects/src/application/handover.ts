import type { TenantContext } from '@cog/contracts';
import { ShownRefusal } from '@cog/service-kit';
import type { TxLike } from './project-team.js';
import { ProjectNotFound } from './boq-writes.js';
import { ProjectReadOnly, assertProjectExists } from './project-guard.js';
import { inState } from './state-refusal.js';
import type { ProjectState } from '../domain/project-state.js';

/**
 * Workflow 8: handing the finished job to the client.
 *
 * **The rule:** a handover cannot be issued while any critical item is still
 * open, and the refusal says how many remain. Ported from
 * `design-build.js:1604-1612`, which is the reason this workflow was judged
 * solid — a handover that can be issued over open critical defects is one
 * nobody would trust.
 *
 * **Rectification needs proof.** An after-photo and a verifier, both refused by
 * a CHECK constraint if missing. The whole value of a punch list is that items
 * cannot be ticked off to clear it.
 */

export class HandoverItemRefused extends Error {
  override readonly name = 'HandoverItemRefused';
}

export const ITEM_KINDS = ['snag', 'defect', 'incomplete'] as const;
export const SEVERITIES = ['minor', 'major', 'critical'] as const;
export const ITEM_STATUSES = ['open', 'rectified', 'accepted'] as const;

export interface HandoverItem {
  readonly id: string;
  readonly roomLabel: string;
  readonly kind: (typeof ITEM_KINDS)[number];
  readonly description: string;
  readonly severity: (typeof SEVERITIES)[number];
  readonly status: (typeof ITEM_STATUSES)[number];
  readonly beforePhotoUrl: string;
  readonly afterPhotoUrl: string;
  readonly assignedTo: string;
  readonly rectifiedAt: string | null;
  readonly notes: string;
}

export interface HandoverRecord {
  readonly id: string;
  readonly totalItems: number;
  readonly rectifiedItems: number;
  readonly openMinor: number;
  readonly notes: string;
  readonly issuedAt: string;
}

export interface HandoverState {
  readonly items: readonly HandoverItem[];
  readonly record: HandoverRecord | null;
  /** Critical items still open. Anything above zero blocks the handover. */
  readonly blocking: number;
}

export async function handoverState(tx: TxLike, projectId: string): Promise<HandoverState> {
  const items = await tx.query<{
    id: string;
    room_label: string;
    kind: string;
    description: string;
    severity: string;
    status: string;
    before_photo_url: string;
    after_photo_url: string;
    assigned_to: string;
    rectified_at: string | null;
    notes: string;
  }>(
    `SELECT id, room_label, kind, description, severity, status,
            before_photo_url, after_photo_url, assigned_to,
            rectified_at::text AS rectified_at, notes
       FROM projects.handover_items
      WHERE project_id = $1
      ORDER BY
        CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 ELSE 2 END,
        room_label, created_at`,
    [projectId],
  );

  const records = await tx.query<{
    id: string;
    total_items: number;
    rectified_items: number;
    open_minor: number;
    notes: string;
    issued_at: string;
  }>(
    `SELECT id, total_items, rectified_items, open_minor, notes,
            issued_at::text AS issued_at
       FROM projects.handover_records
      WHERE project_id = $1`,
    [projectId],
  );
  const record = records[0];

  return {
    items: items.map((r) => ({
      id: r.id,
      roomLabel: r.room_label,
      kind: r.kind as (typeof ITEM_KINDS)[number],
      description: r.description,
      severity: r.severity as (typeof SEVERITIES)[number],
      status: r.status as (typeof ITEM_STATUSES)[number],
      beforePhotoUrl: r.before_photo_url,
      afterPhotoUrl: r.after_photo_url,
      assignedTo: r.assigned_to,
      rectifiedAt: r.rectified_at,
      notes: r.notes,
    })),
    record:
      record === undefined
        ? null
        : {
            id: record.id,
            totalItems: record.total_items,
            rectifiedItems: record.rectified_items,
            openMinor: record.open_minor,
            notes: record.notes,
            issuedAt: record.issued_at,
          },
    blocking: items.filter((i) => i.severity === 'critical' && i.status === 'open').length,
  };
}

export interface ItemInput {
  readonly roomLabel?: string | undefined;
  readonly kind: (typeof ITEM_KINDS)[number];
  readonly description: string;
  readonly severity: (typeof SEVERITIES)[number];
  readonly beforePhotoUrl?: string | undefined;
  readonly assignedTo?: string | undefined;
}

export async function raiseItem(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  input: ItemInput,
): Promise<string> {
  await assertProjectExists(tx, projectId);
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO projects.handover_items
       (tenant_id, project_id, room_label, kind, description, severity,
        before_photo_url, assigned_to, raised_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      ctx.tenantId,
      projectId,
      input.roomLabel ?? '',
      input.kind,
      input.description.trim(),
      input.severity,
      input.beforePhotoUrl ?? '',
      input.assignedTo ?? '',
      ctx.principal.id,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new HandoverItemRefused('That item was not saved.');
  return id;
}

/**
 * Mark an item fixed.
 *
 * **The after-photo is required**, and refused here as well as by the CHECK so
 * the message is a sentence. It is the whole difference between a punch list
 * and a list of ticks: the photograph is what somebody looks at when the client
 * says it was never done.
 */
export async function rectifyItem(
  tx: TxLike,
  ctx: TenantContext,
  itemId: string,
  input: { readonly afterPhotoUrl: string; readonly notes?: string | undefined },
): Promise<void> {
  if (input.afterPhotoUrl.trim() === '') {
    throw new HandoverItemRefused(
      'Rectifying an item needs a photograph of the finished work. A tick is not evidence.',
    );
  }

  const rows = await tx.query<{ id: string }>(
    `UPDATE projects.handover_items
        SET status = 'rectified', after_photo_url = $2, notes = $3,
            rectified_at = now(), verified_by = $4, updated_at = now()
      WHERE id = $1 AND status = 'open'
     RETURNING id`,
    [itemId, input.afterPhotoUrl.trim(), input.notes ?? '', ctx.principal.id],
  );
  if (rows[0] === undefined) {
    const found = await tx.query<{ status: string }>(
      `SELECT status FROM projects.handover_items WHERE id = $1`,
      [itemId],
    );
    const status = found[0]?.status;
    if (status === undefined) throw new HandoverItemRefused('no such item');
    // the item's state, so a conflict (CF-RG-85)
    throw inState(new HandoverItemRefused(`That item is already ${status}.`));
  }
}

/**
 * Issue the handover.
 *
 * **Refused while any critical item is open**, with the count in the message.
 * The counts are then copied onto the record rather than joined: the punch list
 * goes on being worked afterwards, and a minor snag closed next week must not
 * change what the handover said.
 *
 * **It is the project's move to handed over, too** (CF-PRJ-06, RPT-D-22). The record and the state were two writes from
 * two doors: "Hand it over" wrote the record and left the project in progress, and the Overview's "Mark handed over" moved
 * the state with no record and over open critical items. Both now come here, and one transaction writes both: the record,
 * then the project's state and its `handed_over_on`, the day in India the record was issued. A project is handed over
 * from site, so one not yet in progress is refused, and a closed or lost one is final. A project already handed over with
 * no record (moved before this was one transition) can still have its handover recorded; its state and date stay.
 */
export async function issueHandover(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  notes: string,
): Promise<HandoverRecord> {
  const project = await lockProject(tx, projectId);
  const state = await handoverState(tx, projectId);
  if (state.record !== null) {
    throw inState(new HandoverItemRefused('This project has already been handed over.'));
  }
  refuseUnlessFromSite(project);
  if (state.blocking > 0) {
    throw inState(
      new HandoverItemRefused(
        `${String(state.blocking)} critical item${state.blocking === 1 ? '' : 's'} still open. Rectify them before the project is presented for handover.`,
      ),
    );
  }

  const rows = await tx.query<{ id: string; issued_at: string }>(
    `INSERT INTO projects.handover_records
       (tenant_id, project_id, total_items, rectified_items, open_minor, notes, issued_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, issued_at::text AS issued_at`,
    [
      ctx.tenantId,
      projectId,
      state.items.length,
      state.items.filter((i) => i.status !== 'open').length,
      state.items.filter((i) => i.status === 'open').length,
      notes,
      ctx.principal.id,
    ],
  );
  const row = rows[0];
  if (row === undefined) throw new HandoverItemRefused('That handover was not recorded.');
  if (project.state === 'in_progress') await markHandedOver(tx, projectId, row.id);

  return {
    id: row.id,
    totalItems: state.items.length,
    rectifiedItems: state.items.filter((i) => i.status !== 'open').length,
    openMinor: state.items.filter((i) => i.status === 'open').length,
    notes,
    issuedAt: row.issued_at,
  };
}

/** A project's move to handed over refused, in words that say where a handover is recorded (RPT-D-22). */
export class HandoverNotRecorded extends ShownRefusal {
  override readonly name: string = 'HandoverNotRecorded';
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

/**
 * The state route's move to handed over, while the tenant has Handover on (RPT-D-22): it is the handover itself, so a
 * project is never handed over without its record or over an open critical item. The refusal points to where the items are
 * worked, Close › Handover. A record already issued while the project stayed in progress (before the two were one move)
 * is that project's handover: the move then takes its date from the record and records nothing new.
 */
export async function handOverFromState(tx: TxLike, ctx: TenantContext, projectId: string): Promise<void> {
  await lockProject(tx, projectId);
  const state = await handoverState(tx, projectId);
  if (state.record !== null) {
    await markHandedOver(tx, projectId, state.record.id);
    return;
  }
  if (state.blocking > 0) {
    const n = state.blocking;
    throw new HandoverNotRecorded(
      `${String(n)} critical item${n === 1 ? '' : 's'} still open. Rectify ${n === 1 ? 'it' : 'them'} on Close › Handover, then hand the project over there.`,
    );
  }
  await issueHandover(tx, ctx, projectId, '');
}

/** The project, locked for the move: two handovers of one project wait for each other, and the second finds the first's record. */
async function lockProject(tx: TxLike, projectId: string): Promise<{ code: string; state: ProjectState }> {
  const rows = await tx.query<{ code: string; state: ProjectState }>(`SELECT code, state FROM projects.projects WHERE id = $1 FOR UPDATE`, [projectId]);
  const row = rows[0];
  if (row === undefined) throw new ProjectNotFound(`no such project: ${projectId}`);
  return row;
}

/** Handed over from site only: one not yet started has nothing to hand over, and a closed or lost one is final. */
function refuseUnlessFromSite(project: { code: string; state: ProjectState }): void {
  if (project.state === 'in_progress' || project.state === 'handed_over') return;
  if (project.state === 'closed' || project.state === 'lost') throw new ProjectReadOnly(project.code, project.state);
  throw new HandoverNotRecorded(
    `${project.code} is ${project.state === 'lead' ? 'a lead' : 'won and not yet started'}: a project is handed over from site, once its work is in progress.`,
  );
}

/** The state the record says, in the record's transaction: handed over, on the day in India it was issued (CF-RG-20). */
async function markHandedOver(tx: TxLike, projectId: string, recordId: string): Promise<void> {
  await tx.query(
    `UPDATE projects.projects p
        SET state = 'handed_over',
            handed_over_on = COALESCE(p.handed_over_on, (h.issued_at AT TIME ZONE 'Asia/Kolkata')::date),
            version = p.version + 1,
            updated_at = now()
       FROM projects.handover_records h
      WHERE p.id = $1 AND h.id = $2 AND h.project_id = p.id AND p.state = 'in_progress'`,
    [projectId, recordId],
  );
}
