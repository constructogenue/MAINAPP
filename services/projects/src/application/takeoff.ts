import { randomUUID } from 'node:crypto';
import type { Paise, TenantContext } from '@cog/contracts';
import { fromWire } from '@cog/money';
import { summarise, type TakeoffItem, type TakeoffSummary } from '../domain/takeoff.js';
import type { TxLike } from './boq-writes.js';
import { assertProjectOpen } from './project-guard.js';
import { ShownRefusal } from '@cog/service-kit';

/**
 * Takeoff sheets.
 *
 * **Every rule is in `domain/takeoff.ts`** — `orderQuantity`, `lineValue`,
 * `summarise`, `assertExportable` — which already records TAKE-01. This file
 * stores the measurements and asks that module for the totals.
 *
 * **Exporting a takeoff to a BOQ is deliberately not built.** It is the one
 * operation here that decides something nobody has decided:
 *
 *   * `exportTakeoffToBOQ` turns a takeoff rate into a BOQ rate, and whether a
 *     BOQ rate carries GST is **PO-16**, open.
 *   * It is also the function that has **never run**. `takeoff.js:324` inserts
 *     into `boq_items(… unit, qty …)` — neither column exists (TAKE-02) — and
 *     `:307` inserts into `boq_schedules(… description …)`, which that table
 *     does not have either (TAKE-03). Both omit the required `id`.
 *
 * So the feature blocked on PO-16 is a feature that has never worked. Nothing
 * is lost by not porting it, and PO-16 stays open on its own merits because
 * `importEstimationItemsToBOQ` — which does work — needs the same answer.
 */

const FK_VIOLATION = '23503';
const SCALE = 1_000_000n;

export class TakeoffNotFound extends Error {
  override readonly name = 'TakeoffNotFound';
}

export class TakeoffRefused extends Error {
  override readonly name = 'TakeoffRefused';
}

export interface Sheet {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly floorName: string;
  readonly documentId: string | null;
  readonly scalePxNum: string | null;
  readonly scalePxDen: string | null;
  readonly scaleUnit: string;
  readonly version: number;
}

type SheetRow = {
  id: string;
  project_id: string;
  title: string;
  floor_name: string;
  document_id: string | null;
  scale_px_num: string | null;
  scale_px_den: string | null;
  scale_unit: string;
  version: number;
};

const SHEET_COLUMNS = `id, project_id, title, floor_name, document_id,
                       scale_px_num::text AS scale_px_num,
                       scale_px_den::text AS scale_px_den,
                       scale_unit, version`;

function toSheet(r: SheetRow): Sheet {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    floorName: r.floor_name,
    documentId: r.document_id,
    scalePxNum: r.scale_px_num,
    scalePxDen: r.scale_px_den,
    scaleUnit: r.scale_unit,
    version: r.version,
  };
}

export async function listSheets(tx: TxLike, projectId: string): Promise<Sheet[]> {
  const rows = await tx.query<SheetRow>(
    `SELECT ${SHEET_COLUMNS} FROM projects.takeoff_sheets
      WHERE project_id = $1 ORDER BY created_at DESC`,
    [projectId],
  );
  return rows.map(toSheet);
}

export interface CreateSheetInput {
  readonly projectId: string;
  readonly title: string;
  readonly floorName?: string | undefined;
  readonly documentId?: string | undefined;
  readonly scalePxNum?: number | undefined;
  readonly scalePxDen?: number | undefined;
  readonly scaleUnit?: string | undefined;
}

export async function createSheet(
  tx: TxLike,
  ctx: TenantContext,
  input: CreateSheetInput,
): Promise<Sheet> {
  await assertProjectOpen(tx, input.projectId);
  // A scale is both halves or neither — the table says so too. Half a scale is
  // worse than none, because it reads as calibrated.
  if ((input.scalePxNum === undefined) !== (input.scalePxDen === undefined)) {
    throw new TakeoffRefused('a scale needs both a pixel count and a unit count');
  }

  const id = randomUUID();
  try {
    await tx.query(
      `INSERT INTO projects.takeoff_sheets
         (tenant_id, id, project_id, title, floor_name, document_id,
          scale_px_num, scale_px_den, scale_unit, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        ctx.tenantId,
        id,
        input.projectId,
        input.title,
        input.floorName ?? '',
        input.documentId ?? null,
        input.scalePxNum ?? null,
        input.scalePxDen ?? null,
        input.scaleUnit ?? 'ft',
        ctx.principal.id,
      ],
    );
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === FK_VIOLATION) {
      throw new TakeoffRefused('that project does not exist in this organisation');
    }
    throw error;
  }

  const rows = await tx.query<SheetRow>(
    `SELECT ${SHEET_COLUMNS} FROM projects.takeoff_sheets WHERE id = $1`,
    [id],
  );
  return toSheet(rows[0]!);
}

export interface ItemInputLike {
  readonly description: string;
  readonly category?: string | undefined;
  readonly uom: string;
  readonly quantityWhole: number;
  readonly quantityMillionths: number;
  readonly wastageBp?: number | undefined;
  readonly costRate?: string | undefined;
  readonly clientRate?: string | undefined;
  readonly geometry?: unknown;
}

/** The sheet, on this project. Another project's sheet is reported exactly as a missing one. */
async function assertSheetOf(tx: TxLike, projectId: string, sheetId: string): Promise<void> {
  const sheets = await tx.query<{ id: string }>(
    `SELECT id FROM projects.takeoff_sheets WHERE id = $1 AND project_id = $2`,
    [sheetId, projectId],
  );
  if (sheets[0] === undefined) throw new TakeoffNotFound(`no such takeoff sheet on this project: ${sheetId}`);
}

/**
 * Replace a sheet's items.
 *
 * A set, not a patch: the whole sheet is redrawn when a measurement changes, so
 * a partial update would leave items nothing on screen produced. Both statements
 * run inside the middleware's transaction, so the delete and the inserts land
 * together — `saveTakeoffItems` (`takeoff.js:217-227`) issues them loose.
 */
export async function saveItems(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  sheetId: string,
  items: readonly ItemInputLike[],
  expectedVersion: number,
): Promise<TakeoffSummary> {
  await assertProjectOpen(tx, projectId);
  await assertSheetOf(tx, projectId, sheetId);
  // the set replaces the set, so only over the one the page read: a save from a page opened before another save is refused,
  // not allowed to put back what that one changed
  const moved = await tx.query<{ id: string }>(
    `UPDATE projects.takeoff_sheets SET version = version + 1, updated_at = now() WHERE id = $1 AND version = $2 RETURNING id`,
    [sheetId, expectedVersion],
  );
  if (moved[0] === undefined) {
    throw new ShownRefusal('CONFLICT', 'This sheet was saved by someone else after this page was opened. Reload it, then make your change.');
  }

  await tx.query(`DELETE FROM projects.takeoff_items WHERE sheet_id = $1`, [sheetId]);

  // each item keeps its place in the set: they share one transaction's `now()`, so `created_at` cannot order them (0151)
  for (const [position, item] of items.entries()) {
    await tx.query(
      `INSERT INTO projects.takeoff_items
         (tenant_id, id, sheet_id, description, category, uom, measured_micros,
          wastage_bp, cost_rate, client_rate, geometry, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
      [
        ctx.tenantId,
        randomUUID(),
        sheetId,
        item.description,
        item.category ?? '',
        item.uom,
        BigInt(item.quantityWhole) * SCALE + BigInt(item.quantityMillionths),
        item.wastageBp ?? 0,
        // Neither rate is derived. An absent one stays absent.
        item.costRate === undefined ? null : fromWire(item.costRate),
        item.clientRate === undefined ? null : fromWire(item.clientRate),
        JSON.stringify(item.geometry ?? []),
        position,
      ],
    );
  }

  return summariseSheet(tx, projectId, sheetId);
}

/** One item of a sheet as it was written, for the sheet's page to show and save again (CF-PRJ-24). */
export interface SheetItem {
  readonly id: string;
  readonly description: string;
  readonly category: string;
  readonly uom: string;
  readonly measuredMicros: string;
  readonly wastageBp: number;
  readonly costRate: string | null;
  readonly clientRate: string | null;
  readonly geometry: unknown[];
}

/**
 * A sheet and its items, in the order they were written (CF-PRJ-24): a sheet could be made and never opened, because
 * nothing read its items back. Another project's sheet, or none, is not found.
 */
export async function readSheet(tx: TxLike, projectId: string, sheetId: string): Promise<{ sheet: Sheet; items: SheetItem[] }> {
  await assertSheetOf(tx, projectId, sheetId);
  const sheets = await tx.query<SheetRow>(`SELECT ${SHEET_COLUMNS} FROM projects.takeoff_sheets WHERE id = $1`, [sheetId]);
  const sheet = sheets[0];
  if (sheet === undefined) throw new TakeoffNotFound(`no such takeoff sheet on this project: ${sheetId}`);
  const rows = await tx.query<{
    id: string;
    description: string;
    category: string;
    uom: string;
    measured_micros: string;
    wastage_bp: number;
    cost_rate: string | null;
    client_rate: string | null;
    geometry: unknown;
  }>(
    `SELECT id, description, category, uom, measured_micros::text AS measured_micros, wastage_bp,
            cost_rate::text AS cost_rate, client_rate::text AS client_rate, geometry
       FROM projects.takeoff_items
      WHERE sheet_id = $1
      ORDER BY position, created_at, id`,
    [sheetId],
  );
  return {
    sheet: toSheet(sheet),
    items: rows.map((r) => ({
      id: r.id,
      description: r.description,
      category: r.category,
      uom: r.uom,
      measuredMicros: r.measured_micros,
      wastageBp: r.wastage_bp,
      costRate: r.cost_rate,
      clientRate: r.client_rate,
      geometry: Array.isArray(r.geometry) ? (r.geometry as unknown[]) : [],
    })),
  };
}

/**
 * Totals for a sheet.
 *
 * `summarise` returns `null` for a cost or a value unless **every** item
 * carries the matching rate — a partial total reads as a figure while being
 * computed over a subset. The sheet must be the project's: another project's
 * sheet, or none, is not found, rather than an empty summary that reads as a
 * sheet with nothing measured.
 */
export async function summariseSheet(tx: TxLike, projectId: string, sheetId: string): Promise<TakeoffSummary> {
  await assertSheetOf(tx, projectId, sheetId);
  const rows = await tx.query<{
    id: string;
    description: string;
    uom: string;
    measured_micros: string;
    wastage_bp: number;
    cost_rate: string | null;
    client_rate: string | null;
  }>(
    `SELECT id, description, uom, measured_micros::text AS measured_micros,
            wastage_bp, cost_rate::text AS cost_rate, client_rate::text AS client_rate
       FROM projects.takeoff_items
      WHERE sheet_id = $1
      ORDER BY position, created_at, id`,
    [sheetId],
  );

  const items: TakeoffItem[] = rows.map((r) => ({
    id: r.id,
    description: r.description,
    uom: r.uom,
    measuredQuantity: BigInt(r.measured_micros),
    wastageBp: r.wastage_bp,
    ...(r.cost_rate === null ? {} : { costRate: fromWire(r.cost_rate) as Paise }),
    ...(r.client_rate === null ? {} : { clientRate: fromWire(r.client_rate) as Paise }),
  }));

  return summarise(items);
}

/**
 * Derive reviewable draft BOQ lines from a measured takeoff sheet.
 * Repeated exports skip any takeoff item already linked via `takeoff_item_id`
 * so quantities are never silently duplicated.
 */
export async function exportTakeoffToDraftBoq(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  sheetId: string,
  sectionName = 'Measured Takeoff',
): Promise<{ createdCount: number; skippedCount: number }> {
  await assertProjectOpen(tx, projectId);
  await assertSheetOf(tx, projectId, sheetId);
  const rows = await tx.query<{
    id: string;
    description: string;
    uom: string;
    measured_micros: string;
    wastage_bp: number;
    cost_rate: string | null;
    client_rate: string | null;
  }>(
    `SELECT id, description, uom, measured_micros::text AS measured_micros,
            wastage_bp, cost_rate::text AS cost_rate, client_rate::text AS client_rate
       FROM projects.takeoff_items
      WHERE sheet_id = $1
      ORDER BY position, created_at, id`,
    [sheetId],
  );

  const countRows = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM projects.boq_items WHERE project_id = $1 AND section = $2`,
    [projectId, sectionName],
  );
  let seq = (countRows[0]?.cnt ?? 0) + 1;
  let createdCount = 0;
  let skippedCount = 0;

  for (const r of rows) {
    const measured = BigInt(r.measured_micros || '0');
    const wastage = BigInt(r.wastage_bp || 0);
    const qtyWithWastage = (measured * (10_000n + wastage) + 5_000n) / 10_000n;
    const itemNo = `TK-${String(seq).padStart(3, '0')}`;
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO projects.boq_items
         (tenant_id, id, project_id, section, item_no, description, uom, quantity_micros,
          rate, cost_rate, awaiting_approval, takeoff_item_id, source_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, $12)
       ON CONFLICT (tenant_id, project_id, takeoff_item_id) WHERE takeoff_item_id IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [
        ctx.tenantId,
        randomUUID(),
        projectId,
        sectionName,
        itemNo,
        r.description,
        r.uom,
        qtyWithWastage.toString(),
        r.client_rate ?? '0',
        r.cost_rate ?? '0',
        r.id,
        `takeoff:${sheetId}`,
      ],
    );
    if (inserted.length > 0) {
      createdCount++;
      seq++;
    } else {
      skippedCount++;
    }
  }
  return { createdCount, skippedCount };
}
