import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './project-team.js';
import { ShownRefusal } from '@cog/service-kit';

/**
 * The trades this organisation works in.
 *
 * A catalogue, not a hierarchy. `estimation_items.trade` and
 * `boq_items.section` are free text and stay free text — this list is what the
 * pickers offer, so that "Electrical", "Electricals" and "ELECTRICAL" stop
 * being three trades, without a migration that would have to guess which of the
 * three every existing row meant.
 */

export class TradePackageError extends Error {
  override readonly name = 'TradePackageError';
}

export interface TradePackage {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly description: string;
  /** Basis points, or null when this organisation has not said. */
  readonly defaultMarginBp: number | null;
  readonly sortOrder: number;
  readonly isActive: boolean;
  /** The saves so far; what an edit names (CF-RG-07). */
  readonly version: number;
}

const COLUMNS = `id, code, name, description, default_margin_bp, sort_order, is_active, version`;

type Row = {
  id: string;
  code: string;
  name: string;
  description: string;
  default_margin_bp: number | null;
  sort_order: number;
  is_active: boolean;
  version: number;
};

function toPackage(row: Row): TradePackage {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    defaultMarginBp: row.default_margin_bp,
    sortOrder: row.sort_order,
    isActive: row.is_active,
    version: row.version,
  };
}

/**
 * The catalogue.
 *
 * `activeOnly` is what a picker asks for and the settings screen does not: a
 * retired trade has to stay visible to whoever retired it, or the only way to
 * bring one back is to know it was there.
 */
export async function listTradePackages(
  tx: TxLike,
  options: { readonly activeOnly?: boolean } = {},
): Promise<readonly TradePackage[]> {
  const rows = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM projects.trade_packages
      WHERE ($1::boolean IS NOT TRUE OR is_active)
      ORDER BY sort_order, name`,
    [options.activeOnly ?? false],
  );
  return rows.map(toPackage);
}

/**
 * The trade package a BOQ section names, by its code or its name, ignoring case and spacing: the one, or none when no
 * package or more than one answers to it (RPT-D-24). What a BOQ line raised into an order is measured against, through its
 * vendor's contract for that trade.
 */
export function tradeCodeOfSection(packages: readonly TradePackage[], section: string): string | undefined {
  const said = section.trim().toLowerCase();
  const named = packages.filter((p) => p.code.toLowerCase() === said || p.name.trim().toLowerCase() === said);
  return named.length === 1 ? named[0]?.code : undefined;
}

export interface TradePackageInput {
  readonly code: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly defaultMarginBp?: number | null | undefined;
  readonly sortOrder?: number | undefined;
}

/**
 * Add one.
 *
 * The code is uppercased here rather than validated as uppercase, because
 * somebody typing `elec` means `ELEC` and refusing them teaches nothing. Once
 * uppercased the unique constraint does the rest — `elec` and `ELEC` cannot
 * become two packages that group the same work separately.
 */
export async function addTradePackage(
  tx: TxLike,
  ctx: TenantContext,
  input: TradePackageInput,
): Promise<string> {
  const id = randomUUID();
  try {
    await tx.query(
      `INSERT INTO projects.trade_packages
         (tenant_id, id, code, name, description, default_margin_bp, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        ctx.tenantId,
        id,
        input.code.trim().toUpperCase(),
        input.name.trim(),
        input.description?.trim() ?? '',
        input.defaultMarginBp ?? null,
        input.sortOrder ?? 0,
      ],
    );
  } catch (error) {
    throw asWriteError(error);
  }
  return id;
}

/**
 * Save one, over the version its page read (CF-RG-07): the form posts every
 * field it drew, so a page opened before a trade was retired would otherwise
 * bring it back into use by saving a margin.
 */
export async function updateTradePackage(
  tx: TxLike,
  id: string,
  input: TradePackageInput & { readonly isActive: boolean; readonly expectedVersion: number },
): Promise<'saved' | 'missing' | 'stale'> {
  try {
    const rows = await tx.query<{ id: string }>(
      `UPDATE projects.trade_packages
          SET code              = $2,
              name              = $3,
              description       = $4,
              default_margin_bp = $5,
              sort_order        = $6,
              is_active         = $7,
              version           = version + 1,
              updated_at        = now()
        WHERE id = $1 AND version = $8
       RETURNING id`,
      [
        id,
        input.code.trim().toUpperCase(),
        input.name.trim(),
        input.description?.trim() ?? '',
        input.defaultMarginBp ?? null,
        input.sortOrder ?? 0,
        input.isActive,
        input.expectedVersion,
      ],
    );
    if (rows.length > 0) return 'saved';
  } catch (error) {
    throw asWriteError(error);
  }
  // matched nothing: gone (or another organisation's, which RLS hides), or saved since the page read it
  const found = await tx.query<{ id: string }>(`SELECT id FROM projects.trade_packages WHERE id = $1`, [id]);
  return found.length === 0 ? 'missing' : 'stale';
}

/**
 * There is no delete.
 *
 * An estimation line raised under a trade records what it was costed as, and
 * the trade is stored on it as text — so deleting the package would not orphan
 * anything, it would quietly make the history unexplainable. `isActive` takes
 * it out of the pickers, which is what "we do not do that any more" means.
 */

function asWriteError(error: unknown): Error {
  const code = (error as { code?: string }).code;
  const constraint = (error as { constraint?: string }).constraint;
  if (code === '23505') {
    // a taken code or name is a conflict with the trade that has it, said whole and on its field, as every duplicate is
    // (CF-PRJ-18, D-16): it read "(VALIDATION_FAILED, request …)" after the sentence
    const [path, sentence] =
      constraint === 'trade_packages_code_key' ? ['code', 'A trade with that code already exists.'] : ['name', 'A trade with that name already exists.'];
    return new ShownRefusal('CONFLICT', sentence, [{ path, reason: sentence }]);
  }
  if (code === '23514') {
    if (constraint === 'trade_packages_margin_check') {
      return new TradePackageError('A margin has to be between 0% and 100%.');
    }
    if (constraint === 'trade_packages_code_check') {
      return new TradePackageError(
        'A code is up to 16 characters, letters and digits, no spaces.',
      );
    }
    return new TradePackageError('That trade was not saved.');
  }
  return error as Error;
}
