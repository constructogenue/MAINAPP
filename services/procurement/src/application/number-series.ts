import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './approval-subject.js';
import {
  financialYear,
  financialYearStart,
  formatSeriesNumber,
  isFyFormat,
  statutoryNumberProblem,
  type FyFormat,
  type SeriesFormat,
} from '../domain/number-format.js';

/**
 * Which documents this system numbers.
 *
 * These three. Change orders and vendors take a value the caller supplies, so
 * they have no series here — a settings row for a document nothing
 * allocates is a control that appears to take effect and does not. Migration
 * 0066 keeps the CHECK on `module_type` in step with this list.
 */
export const NUMBERED_MODULES = [
  'vendor',
  'customer',
  'boq',
  'project',
  'purchase_order',
  'sales_order',
  'tax_invoice',
  'payment_voucher',
] as const;
export type NumberedModule = (typeof NUMBERED_MODULES)[number];

/**
 * The documents whose numbers are statutory: allocated with no gaps (the CA
 * call, CA-09) and held to CGST Rule 46(b)'s limits (statute text, CA-17).
 */
export const STATUTORY_MODULES = ['payment_voucher', 'tax_invoice'] as const;

function isStatutory(moduleType: NumberedModule): boolean {
  return (STATUTORY_MODULES as readonly string[]).includes(moduleType);
}

/**
 * Allocating a purchase-order number.
 *
 * **The allocation happens inside the transaction that inserts the order**, so
 * two concurrent creates take the counter row's lock in turn and cannot be
 * handed the same number. The legacy shows the number in the form instead
 * (`POsView.js:301` calls `getNextPONumber`, which is
 * `NumberSeriesService.peekNextNumber` — a peek that does not increment), so
 * two users opening the modal together both see `PO-0042` and the second one
 * collides on submit. That is PO-24, and it is live.
 *
 * A screen may still preview a number. `previewNumber` exists for that and says
 * in its name that it is not a reservation.
 *
 * Gaps are accepted: a rolled-back insert burns a number. Consecutive serials
 * are a Rule 46 requirement on a tax invoice, which a purchase order is not
 * (migration `0021`, and M1.md:272).
 */

export interface NumberFormat {
  readonly prefix: string;
  readonly separator: string;
  readonly padding: number;
  readonly includeFy: boolean;
  readonly fyFormat: FyFormat;
  readonly resetEachFy: boolean;
  readonly startingNumber: number;
  /** 'provisional' means nobody has confirmed this format for this tenant. */
  readonly status: string;
}

export interface AllocatedNumber {
  readonly number: string;
  readonly sequence: number;
  /** The financial year this number was filed under, spelled the tenant's way. */
  readonly financialYear: string;
  readonly format: NumberFormat;
}

type SeriesRow = {
  last_number: string;
  prefix: string;
  separator: string;
  padding: number;
  include_fy: boolean;
  fy_format: string;
  reset_each_fy: boolean;
  starting_number: string;
  series_fy: string | null;
  status: string;
};

const COLUMNS = `last_number::text, prefix, separator, padding, include_fy,
                 fy_format, reset_each_fy, starting_number::text, series_fy, status`;

/**
 * The row a tenant behaves as if it had before anybody configured anything.
 *
 * `include_fy` false, matching the live rows migration 0021 left: turning the
 * year on changes what a document is called, and doing that to an existing
 * tenant during a deployment is not a default, it is a rename.
 */
const DEFAULTS: SeriesRow = {
  last_number: '0',
  prefix: 'PO',
  separator: '-',
  padding: 4,
  include_fy: false,
  fy_format: 'YYYY-YY',
  reset_each_fy: false,
  starting_number: '0',
  series_fy: null,
  status: 'provisional',
};

/**
 * A statutory series has the year in the number and restarts its counter each
 * financial year — the CA's answer to CA-09 (CA answers document, reviewed by
 * the CA; CA details to follow; provisional): "The counter shall restart for
 * each financial year", and each series is "unique within the relevant
 * financial year", within Rule 46(b)'s limits (CA-17). Provisional until
 * somebody saves the format, and a format a tenant has saved is its own.
 */
const MODULE_DEFAULTS: Readonly<Record<NumberedModule, SeriesRow>> = {
  vendor: { ...DEFAULTS, prefix: 'VEN', separator: '-', include_fy: false, reset_each_fy: false },
  customer: { ...DEFAULTS, prefix: 'CLT', separator: '-', include_fy: false, reset_each_fy: false },
  boq: { ...DEFAULTS, prefix: 'BOQ', separator: '-', include_fy: false, reset_each_fy: false },
  project: { ...DEFAULTS, prefix: 'PRJ', separator: '-', include_fy: false, reset_each_fy: false },
  purchase_order: DEFAULTS,
  sales_order: { ...DEFAULTS, prefix: 'SO', separator: '-', include_fy: false, reset_each_fy: false },
  payment_voucher: { ...DEFAULTS, prefix: 'PV', separator: '/', include_fy: true, reset_each_fy: true },
  tax_invoice: { ...DEFAULTS, prefix: 'INV', separator: '/', include_fy: true, reset_each_fy: true },
};

function defaultsFor(moduleType: NumberedModule): SeriesRow {
  return MODULE_DEFAULTS[moduleType];
}

/**
 * Take the next number.
 *
 * The insert before the lock is deliberate. A tenant with no counter row must
 * not fall through to 1 — which would silently restart a series — and must not
 * fault. `ON CONFLICT DO NOTHING` makes first use create the row and every
 * later use a no-op, and the `SELECT ... FOR UPDATE` that follows is what takes
 * the lock. The value is then the year's counter, for a series that restarts, or
 * one past `last_number`.
 *
 * `tenant_id` is stamped explicitly rather than defaulted from
 * `tenancy.current_tenant_id()`: a forgotten stamp must fail NOT NULL and a
 * wrong one must fail the RLS WITH CHECK (M1/D3).
 */
export async function allocateNumber(
  tx: TxLike,
  ctx: TenantContext,
  moduleType: NumberedModule = 'purchase_order',
  at: Date = new Date(),
): Promise<AllocatedNumber> {
  const defaults = defaultsFor(moduleType);
  await tx.query(
    `INSERT INTO procurement.number_series (tenant_id, module_type, prefix, separator, include_fy, reset_each_fy)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, module_type) DO NOTHING`,
    [ctx.tenantId, moduleType, defaults.prefix, defaults.separator, defaults.include_fy, defaults.reset_each_fy],
  );

  // The financial year is computed HERE and passed into the statements below, so
  // the year the counter is stamped with and the year printed on the document
  // are one value rather than two reads of a clock either side of a midnight.
  //
  // The row is locked before any of it, so two allocations in one series take their
  // turn whichever year they are for, and the format read is the one they are issued in.
  const locked = await tx.query<SeriesRow>(
    `SELECT ${COLUMNS} FROM procurement.number_series
      WHERE tenant_id = $1 AND module_type = $2
      FOR UPDATE`,
    [ctx.tenantId, moduleType],
  );
  const series = locked[0];
  if (series === undefined) {
    // The insert above ran in this same transaction, so the row exists unless
    // RLS refused it — which means the context is not this tenant's, and
    // continuing would allocate against somebody else's series.
    throw new Error('could not allocate a document number for this tenant');
  }
  const fy = financialYear(fyFormatOf(series.fy_format), at);

  const sequence = series.reset_each_fy
    ? await takeFromYearCounter(tx, ctx, moduleType, series, financialYearStart(at))
    : Number(series.last_number) + 1;
  // `last_number` only ever moves forward, past every year's counter, so turning restart off cannot re-issue a number.
  // `series_fy` is the year most recently issued in: a reading, as which number comes next is the year's own counter.
  const rows = await tx.query<SeriesRow>(
    `UPDATE procurement.number_series
        SET last_number = GREATEST(last_number, $3), series_fy = $4, updated_at = now()
      WHERE tenant_id = $1 AND module_type = $2
     RETURNING ${COLUMNS}`,
    [ctx.tenantId, moduleType, sequence, fy],
  );
  const row = rows[0] ?? series;

  const allocated = toAllocated(row, sequence, fy);
  if (isStatutory(moduleType)) {
    const problem = statutoryNumberProblem(allocated.number);
    // Thrown inside the document's own transaction, so the counter moved above
    // rolls back with it and no number is lost.
    if (problem !== null) throw new NumberSeriesError(problem);
  }
  return allocated;
}

/** The next number of this year's counter, creating it on the year's first use. Inside the document's own transaction. */
async function takeFromYearCounter(
  tx: TxLike,
  ctx: TenantContext,
  moduleType: NumberedModule,
  series: SeriesRow,
  fyStart: number,
): Promise<number> {
  // A series that has issued and has no counters at all is one migration 0128 could not reach: an organisation made before
  // the tenant directory (0026). It carries on from where it stood, which is what it did before there were counters.
  if (Number(series.last_number) > 0) {
    const counted = await tx.query<{ one: number }>(
      `SELECT 1 AS one FROM procurement.number_series_counters WHERE tenant_id = $1 AND module_type = $2 LIMIT 1`,
      [ctx.tenantId, moduleType],
    );
    if (counted.length === 0) await carryIntoYearCounters(tx, ctx, moduleType, Math.max(Number(series.last_number), Number(series.starting_number)));
  }
  await tx.query(
    `INSERT INTO procurement.number_series_counters (tenant_id, module_type, fy_start, last_number)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, module_type, fy_start) DO NOTHING`,
    // A year with no counter has issued nothing: migration 0128 read the documents already issued into theirs, and turning
    // restart on carries the rest (`carryIntoYearCounters`). A date after today is refused, so no later year has a document.
    [ctx.tenantId, moduleType, fyStart, series.starting_number],
  );
  const rows = await tx.query<{ last_number: string }>(
    `UPDATE procurement.number_series_counters
        SET last_number = last_number + 1, updated_at = now()
      WHERE tenant_id = $1 AND module_type = $2 AND fy_start = $3
     RETURNING last_number::text`,
    [ctx.tenantId, moduleType, fyStart],
  );
  const taken = rows[0];
  if (taken === undefined) throw new Error('could not allocate a document number for this tenant');
  return Number(taken.last_number);
}

/**
 * Carry a count into this year's counter and last year's, the only years a document can still be dated in, each moving
 * only upwards. A series that ran as one counter took those years' numbers from it, so each carries on past it. That leaves a
 * gap in a year, which someone changing how a series counts has chosen; re-issuing a number would stop the series on every attempt.
 */
async function carryIntoYearCounters(tx: TxLike, ctx: TenantContext, moduleType: NumberedModule, count: number): Promise<void> {
  const year = financialYearStart();
  for (const fyStart of [year - 1, year]) {
    await tx.query(
      `INSERT INTO procurement.number_series_counters (tenant_id, module_type, fy_start, last_number)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, module_type, fy_start) DO UPDATE
         SET last_number = GREATEST(procurement.number_series_counters.last_number, EXCLUDED.last_number), updated_at = now()`,
      [ctx.tenantId, moduleType, fyStart, count],
    );
  }
}

/**
 * Where each series with counters stands in one financial year, by series: `null` for a year it has not issued in. A series
 * with no counters at all is not in the map.
 */
async function yearCounters(tx: TxLike, ctx: TenantContext, fyStart: number): Promise<ReadonlyMap<string, number | null>> {
  const rows = await tx.query<{ module_type: string; this_year: string | null }>(
    `SELECT module_type, (max(last_number) FILTER (WHERE fy_start = $2))::text AS this_year
       FROM procurement.number_series_counters
      WHERE tenant_id = $1
      GROUP BY module_type`,
    [ctx.tenantId, fyStart],
  );
  return new Map(rows.map((r) => [r.module_type, r.this_year === null ? null : Number(r.this_year)]));
}

/**
 * What the next number would be, without taking it.
 *
 * For a form that wants to show something before the user commits. It is a
 * **suggestion**: nothing is reserved, and the number actually stored is the one
 * `allocateNumber` produces at submit. Named so that a caller cannot mistake it
 * for a reservation, which is precisely the mistake `getNextPONumber` invites.
 */
export async function previewNumber(
  tx: TxLike,
  ctx: TenantContext,
  moduleType: NumberedModule = 'purchase_order',
  at: Date = new Date(),
): Promise<AllocatedNumber> {
  const rows = await tx.query<SeriesRow>(
    `SELECT ${COLUMNS}
       FROM procurement.number_series
      WHERE tenant_id = $1 AND module_type = $2`,
    [ctx.tenantId, moduleType],
  );

  const row = rows[0] ?? defaultsFor(moduleType);
  const fy = financialYear(fyFormatOf(row.fy_format), at);
  const fyStart = financialYearStart(at);
  // Nothing is taken, so the next number is one past the last one issued in that
  // year. A preview that ignores the year shows the wrong number on exactly the day
  // somebody is reading it most carefully.
  return toAllocated(row, nextOf(row, (await yearCounters(tx, ctx, fyStart)).get(moduleType)), fy);
}

/** Every series this tenant has, including one it has never written a row for. */
export async function listSeries(
  tx: TxLike,
  ctx: TenantContext,
  at: Date = new Date(),
): Promise<readonly (AllocatedNumber & { moduleType: NumberedModule })[]> {
  const rows = await tx.query<SeriesRow & { module_type: string; format_version: number }>(
    `SELECT module_type, format_version, ${COLUMNS}
       FROM procurement.number_series
      WHERE tenant_id = $1`,
    [ctx.tenantId],
  );
  const byModule = new Map(rows.map((r) => [r.module_type, r]));
  const fyStart = financialYearStart(at);
  const counters = await yearCounters(tx, ctx, fyStart);

  // Driven by the catalogue rather than by the rows, so a tenant that has never
  // raised a purchase order still sees the series it is going to use.
  return NUMBERED_MODULES.map((moduleType) => {
    const row = byModule.get(moduleType) ?? defaultsFor(moduleType);
    const fy = financialYear(fyFormatOf(row.fy_format), at);
    const formatVersion = byModule.get(moduleType)?.format_version ?? 0;
    return { moduleType, formatVersion, ...toAllocated(row, nextOf(row, counters.get(moduleType)), fy) };
  });
}

export class NumberSeriesError extends Error {
  override readonly name = 'NumberSeriesError';
}

/** A format saved from a page that read an older one than the one now stored (CF-RG-07). */
export class NumberSeriesStale extends Error {
  override readonly name = 'NumberSeriesStale';
}

export interface SeriesFormatInput {
  readonly prefix: string;
  readonly separator: string;
  readonly padding: number;
  readonly includeFy: boolean;
  readonly fyFormat: FyFormat;
  readonly resetEachFy: boolean;
  readonly startingNumber: number;
  /** The format version the page read, 0 when the series had none (CF-RG-07). */
  readonly expectedFormatVersion: number;
}

/**
 * Change the FORMAT of a series. Never the counter.
 *
 * **`last_number` is not in this statement and no route can reach it.** The
 * legacy settings tab renders it as an editable field
 * (`SettingsNumberSeriesTab.js`), and lowering it re-issues numbers already
 * printed on orders somebody has sent to a vendor. There is nothing to validate
 * here because there is nothing to write: the counter moves in one direction,
 * from `allocateNumber`. Turning restart on carries it into the years' counters, only ever upwards.
 *
 * Saving CONFIRMS the format, the way saving a role's grants confirms them.
 * Migration 0021 ships every series `provisional` because its prefix was read
 * off legacy documents rather than chosen by anybody.
 */
export async function saveSeriesFormat(
  tx: TxLike,
  ctx: TenantContext,
  moduleType: NumberedModule,
  input: SeriesFormatInput,
  savedBy: string,
): Promise<void> {
  // Refused here as well as by the CHECK, so the message says what to do rather
  // than naming a constraint. Restarting a counter without the year in the
  // number issues the same string twice, a year apart, on two real documents.
  if (input.resetEachFy && !input.includeFy) {
    throw new NumberSeriesError(
      'A series can only restart each year if the year appears in the number.',
    );
  }

  // A statutory number's limits are checked on the format as saved, at the
  // first number it would issue this year; allocation checks every number again.
  if (isStatutory(moduleType)) {
    const first = formatSeriesNumber(input, input.startingNumber + 1, financialYear(input.fyFormat));
    const problem = statutoryNumberProblem(first);
    if (problem !== null) throw new NumberSeriesError(problem);
  }

  const locked = await tx.query<{ reset_each_fy: boolean; last_number: string; format_version: number }>(
    `SELECT reset_each_fy, last_number::text, format_version FROM procurement.number_series
      WHERE tenant_id = $1 AND module_type = $2
      FOR UPDATE`,
    [ctx.tenantId, moduleType],
  );
  const before = locked[0];
  // only over the format the page read (CF-RG-07); the row is held, and a first save that meets another's row is refused
  const stale = 'Someone changed this format after this page was opened. Reload to see it, then make your change.';
  if ((before?.format_version ?? 0) !== input.expectedFormatVersion) throw new NumberSeriesStale(stale);

  const written = await tx.query<{ format_version: number }>(
    `INSERT INTO procurement.number_series
       (tenant_id, module_type, prefix, separator, padding, include_fy, fy_format,
        reset_each_fy, starting_number, status, set_by, set_on, updated_at, format_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'confirmed', $10, now(), now(), 1)
     ON CONFLICT (tenant_id, module_type) DO UPDATE
        SET prefix          = EXCLUDED.prefix,
            separator       = EXCLUDED.separator,
            padding         = EXCLUDED.padding,
            include_fy      = EXCLUDED.include_fy,
            fy_format       = EXCLUDED.fy_format,
            reset_each_fy   = EXCLUDED.reset_each_fy,
            starting_number = EXCLUDED.starting_number,
            status          = 'confirmed',
            set_by          = EXCLUDED.set_by,
            set_on          = now(),
            updated_at      = now(),
            format_version  = procurement.number_series.format_version + 1
      WHERE procurement.number_series.format_version = $11
     RETURNING format_version`,
    [
      ctx.tenantId,
      moduleType,
      input.prefix,
      input.separator,
      input.padding,
      input.includeFy,
      input.fyFormat,
      input.resetEachFy,
      input.startingNumber,
      savedBy,
      input.expectedFormatVersion,
    ],
  );
  if (written[0] === undefined) throw new NumberSeriesStale(stale);

  // Turned on after running as one counter. "Restart from" is where it begins if it has not got that far.
  if (before !== undefined && !before.reset_each_fy && input.resetEachFy) {
    await carryIntoYearCounters(tx, ctx, moduleType, Math.max(Number(before.last_number), input.startingNumber));
  }
}

function nextOf(row: SeriesRow, counter: number | null | undefined): number {
  if (!row.reset_each_fy) return Number(row.last_number) + 1;
  if (counter === undefined) return Math.max(Number(row.last_number), Number(row.starting_number)) + 1; // no counters yet
  return (counter ?? Number(row.starting_number)) + 1;
}

function fyFormatOf(value: string | undefined): FyFormat {
  return value !== undefined && isFyFormat(value) ? value : 'YYYY-YY';
}

function toAllocated(row: SeriesRow, sequence: number, fy: string): AllocatedNumber {
  const shape: SeriesFormat = {
    prefix: row.prefix,
    separator: row.separator,
    padding: row.padding,
    includeFy: row.include_fy,
    fyFormat: fyFormatOf(row.fy_format),
  };
  return {
    number: formatSeriesNumber(shape, sequence, fy),
    sequence,
    financialYear: fy,
    format: {
      ...shape,
      resetEachFy: row.reset_each_fy,
      startingNumber: Number(row.starting_number),
      status: row.status,
    },
  };
}
