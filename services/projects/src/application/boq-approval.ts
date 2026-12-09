import { fromWire, sum, toWire } from '@cog/money';
import { itemOrderSql } from './boq-writes.js';
import { lineAmount, type BoqLine } from '../domain/boq.js';

/**
 * A project's BOQ as the subject of "BOQ approval" (J-12).
 *
 * There is no schedule record: the project's lines are its schedule, so the chain's subject is the project and each line carries
 * whether it has been through it (migration 0134). What the chain decides is workflow's; this file says which schedules wait, and
 * what an approval does to the lines.
 *
 * Only the lines still waiting are the request: a line approved before stays orderable while a new one waits beside it.
 */
export interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

export interface BoqScheduleWaiting {
  readonly projectId: string;
  readonly projectCode: string;
  readonly round: number;
  /** Who last wrote a line, whom the chain's separation of duties compares against. */
  readonly changedBy: string;
  /** Everyone who wrote a line still waiting: none of them approves it. */
  readonly writers: readonly string[];
  readonly changedAt: string;
  readonly lines: number;
  /** What the waiting lines are worth to the client, computed by the domain. */
  readonly value: string;
}

type Row = {
  project_id: string;
  project_code: string;
  boq_round: number;
  boq_changed_by: string | null;
  boq_changed_at: string | null;
  id: string;
  description: string;
  uom: string;
  quantity_micros: string;
  rate: string;
  written_by: string | null;
};

async function read(tx: TxLike, where: string, params: readonly unknown[]): Promise<BoqScheduleWaiting[]> {
  const rows = await tx.query<Row>(
    `SELECT i.project_id, p.code AS project_code, p.boq_round, p.boq_changed_by, p.boq_changed_at::text AS boq_changed_at,
            i.id, i.description, i.uom, i.quantity_micros::text AS quantity_micros, i.rate::text AS rate, i.written_by
       FROM projects.boq_items i
       JOIN projects.projects p ON p.tenant_id = i.tenant_id AND p.id = i.project_id
      WHERE i.awaiting_approval AND p.state NOT IN ('closed', 'lost') AND ${where}
      ORDER BY p.boq_changed_at NULLS FIRST, p.code, i.section, ${itemOrderSql('i.item_no')}`,
    params,
  );
  const byProject = new Map<string, { first: Row; lines: BoqLine[]; writers: Set<string> }>();
  for (const r of rows) {
    const line: BoqLine = { id: r.id, description: r.description, uom: r.uom, quantity: BigInt(r.quantity_micros), rate: fromWire(r.rate) };
    const held = byProject.get(r.project_id);
    const writer = r.written_by === null ? [] : [r.written_by];
    if (held === undefined) {
      byProject.set(r.project_id, { first: r, lines: [line], writers: new Set(writer) });
    } else {
      held.lines.push(line);
      for (const w of writer) held.writers.add(w);
    }
  }
  return [...byProject.values()].map(({ first, lines, writers }) => ({
    projectId: first.project_id,
    projectCode: first.project_code,
    round: first.boq_round,
    changedBy: first.boq_changed_by ?? '',
    writers: [...writers],
    changedAt: first.boq_changed_at ?? new Date(0).toISOString(),
    lines: lines.length,
    value: toWire(sum(lines.map(lineAmount))),
  }));
}

/** The projects with lines waiting, within the caller's projects (`null` reaches every project). */
export function boqSchedulesWaiting(tx: TxLike, scope: readonly string[] | null): Promise<BoqScheduleWaiting[]> {
  return read(tx, `($1::uuid[] IS NULL OR i.project_id = ANY($1::uuid[]))`, [scope === null ? null : [...scope]]);
}

export async function boqScheduleWaiting(tx: TxLike, projectId: string): Promise<BoqScheduleWaiting | null> {
  return (await read(tx, `i.project_id = $1`, [projectId]))[0] ?? null;
}

/** The round moved under the decision: somebody wrote a line since it was read. */
export class BoqScheduleChanged extends Error {
  override readonly name = 'BoqScheduleChanged';
}

/**
 * The chain's last approval: the waiting lines can be ordered against. A new pass starts, so a line written from here on is decided
 * by its own approvals and not by these.
 *
 * The round first, because that row is the lock: a write to the lines takes it too (`boqChanged`), so a line written before this
 * commits either moved the round, and this refuses, or is not yet visible, and keeps waiting.
 */
export async function approveBoqSchedule(tx: TxLike, projectId: string, round: number): Promise<void> {
  const moved = await tx.query<{ id: string }>(
    `UPDATE projects.projects SET boq_round = boq_round + 1 WHERE id = $1 AND boq_round = $2 RETURNING id`,
    [projectId, round],
  );
  if (moved[0] === undefined) throw new BoqScheduleChanged('This BOQ changed while it was being approved. Look at it again.');
  await tx.query(`UPDATE projects.boq_items SET awaiting_approval = false WHERE project_id = $1 AND awaiting_approval`, [projectId]);
}
