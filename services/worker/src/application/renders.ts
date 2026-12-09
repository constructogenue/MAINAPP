import { createHash, randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TenantTx } from '@cog/service-kit';
import { bindInputs, type RenderRequest } from '../domain/typst-render.js';

/**
 * Document renders: asking for one, reading its state, and the worker's side —
 * taking one, completing it, failing it (later-list item 13;
 * `jobs.document_renders`, migration 0114). pg-boss carries a job naming the
 * render (`render-queue.ts`); this table is the render itself.
 *
 * The inputs are bound — checked and escaped by `bindInputs` — when the render
 * is ASKED for, and stored so. What the worker renders, what is archived and
 * what the row holds are then the same object; nothing is bound twice.
 */

export interface RenderRow {
  readonly id: string;
  readonly tenantId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly template: string;
  readonly templateVersion: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly state: 'queued' | 'rendering' | 'rendered' | 'failed';
  readonly attempts: number;
  readonly error: string | null;
  readonly pdfKey: string | null;
  readonly snapshotKey: string | null;
  readonly checksum: string | null;
  readonly createdAt: string;
  readonly renderedAt: string | null;
}

type Row = {
  id: string;
  tenant_id: string;
  entity_type: string;
  entity_id: string;
  template: string;
  template_version: string;
  inputs: Record<string, string>;
  state: RenderRow['state'];
  attempts: number;
  error: string | null;
  pdf_key: string | null;
  snapshot_key: string | null;
  checksum: string | null;
  created_at: string;
  rendered_at: string | null;
};

const COLUMNS = `id, tenant_id, entity_type, entity_id, template, template_version, inputs, state, attempts, error,
                 pdf_key, snapshot_key, checksum, created_at::text AS created_at, rendered_at::text AS rendered_at`;

function toRender(r: Row): RenderRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    template: r.template,
    templateVersion: r.template_version,
    inputs: r.inputs,
    state: r.state,
    attempts: r.attempts,
    error: r.error,
    pdfKey: r.pdf_key,
    snapshotKey: r.snapshot_key,
    checksum: r.checksum,
    createdAt: r.created_at,
    renderedAt: r.rendered_at,
  };
}

/**
 * How many times a render is tried before it is left failed: the first try and
 * pg-boss's retries (`RENDER_RETRY_LIMIT`), the same number counted twice.
 */
export const RENDER_RETRY_LIMIT = 2;
export const MAX_ATTEMPTS = RENDER_RETRY_LIMIT + 1;

/**
 * Ask for a render. The same record, template, version and inputs asked for
 * again is the same render (ADR-0017, rule 7): its row, not a second one.
 *
 * `enqueue` says whether the caller must add a job for it, in this same
 * transaction: a new render, or one that had failed for good and is asked for
 * again. A render already queued, rendering or rendered has its job, or needs
 * none.
 */
export async function requestRender(
  tx: TenantTx,
  ctx: TenantContext,
  input: { readonly entityType: string; readonly entityId: string; readonly request: RenderRequest },
): Promise<{ readonly render: RenderRow; readonly enqueue: boolean }> {
  const inputs = bindInputs(input.request);
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  const inputsHash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const inserted = await tx.query<Row>(
    `INSERT INTO jobs.document_renders
       (tenant_id, id, entity_type, entity_id, template, template_version, inputs, inputs_hash, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     ON CONFLICT (tenant_id, entity_type, entity_id, template, template_version, inputs_hash) DO NOTHING
     RETURNING ${COLUMNS}`,
    [ctx.tenantId, randomUUID(), input.entityType, input.entityId, input.request.template, input.request.templateVersion, canonical, inputsHash, ctx.principal.id],
  );
  if (inserted[0] !== undefined) return { render: toRender(inserted[0]), enqueue: true };
  const [existing] = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM jobs.document_renders
      WHERE entity_type = $1 AND entity_id = $2 AND template = $3 AND template_version = $4 AND inputs_hash = $5`,
    [input.entityType, input.entityId, input.request.template, input.request.templateVersion, inputsHash],
  );
  if (existing === undefined) throw new Error('a render conflicted and could not then be read');
  if (existing.state === 'failed') {
    const [again] = await tx.query<Row>(
      `UPDATE jobs.document_renders SET state = 'queued', attempts = 0, error = NULL WHERE id = $1 RETURNING ${COLUMNS}`,
      [existing.id],
    );
    if (again !== undefined) return { render: toRender(again), enqueue: true };
  }
  return { render: toRender(existing), enqueue: false };
}

/** The newest render of one record, or null. */
export async function latestRender(tx: TenantTx, entityType: string, entityId: string): Promise<RenderRow | null> {
  const [row] = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM jobs.document_renders
      WHERE entity_type = $1 AND entity_id = $2
      ORDER BY document_renders.created_at DESC, id DESC
      LIMIT 1`,
    [entityType, entityId],
  );
  return row === undefined ? null : toRender(row);
}

/**
 * Take one render for the worker, with the tenant set. `null` when there is
 * nothing to do: rendered already, failed for good, or not this tenant's. A
 * render found `rendering` is one whose worker went away (pg-boss hands its
 * job out again once it expires), so it is taken again.
 */
export async function claimRender(tx: TenantTx, id: string): Promise<RenderRow | null> {
  const [row] = await tx.query<Row>(
    `UPDATE jobs.document_renders
        SET state = 'rendering', claimed_at = now(), attempts = attempts + 1
      WHERE id = $1 AND state IN ('queued', 'rendering') AND attempts < ${String(MAX_ATTEMPTS)}
      RETURNING ${COLUMNS}`,
    [id],
  );
  return row === undefined ? null : toRender(row);
}

export async function completeRender(
  tx: TenantTx,
  id: string,
  archive: { readonly pdfKey: string; readonly snapshotKey: string; readonly checksum: string },
): Promise<void> {
  await tx.query(
    `UPDATE jobs.document_renders
        SET state = 'rendered', pdf_key = $2, snapshot_key = $3, checksum = $4, rendered_at = now(), error = NULL
      WHERE id = $1`,
    [id, archive.pdfKey, archive.snapshotKey, archive.checksum],
  );
}

/**
 * Back to `queued` for pg-boss's retry, or failed for good after
 * `MAX_ATTEMPTS`. The message is the renderer's, never an input.
 */
export async function failRender(tx: TenantTx, id: string, attempts: number, message: string): Promise<void> {
  // Only the claim it belongs to (RPT-D-10): the row still `rendering` at that attempt. A failure that comes late, after
  // the sweep failed the render or a new ask queued it afresh (attempts back to 0), changes nothing: it would put a
  // swept render back to `queued` with no job behind it, or fail the new ask's render.
  await tx.query(`UPDATE jobs.document_renders SET state = $2, error = $3 WHERE id = $1 AND state = 'rendering' AND attempts = $4`, [
    id,
    attempts >= MAX_ATTEMPTS ? 'failed' : 'queued',
    message.slice(0, 500),
    attempts,
  ]);
}

/** Where a render's two objects live: under the tenant's prefix, named by the render. */
export function renderKeys(tenantId: string, id: string): { pdfKey: string; snapshotKey: string } {
  return { pdfKey: `tenants/${tenantId}/renders/${id}.pdf`, snapshotKey: `tenants/${tenantId}/renders/${id}.json` };
}

/**
 * How long a render on its last attempt may sit `rendering` before it counts as one whose worker went away (RPT-D-10).
 * A render takes seconds (Typst is bounded at 30 s, `typst.ts`), and pg-boss hands an expired job out again after
 * `expireInSeconds` (120 s); ten minutes is past both.
 */
export const STUCK_RENDERING_MINUTES = 10;

const STOPPED = 'the render stopped before it finished; asked again, it is rendered afresh';
const ABANDONED = 'the render job ran out of retries before it finished; asked again, it is rendered afresh';

/**
 * Fail this tenant's renders left `rendering` on their last attempt longer than that: a worker that died on that attempt
 * left the row there, `claimRender` takes it no more (it has no attempt left), and `requestRender` queues again only a
 * failed render, so it waited for ever. Failed, the next ask renders it afresh. A render with attempts left is not this
 * sweep's: pg-boss hands its job out again, however long the worker was down, and the claim takes it. The number failed.
 */
export async function failStuckRenders(tx: TenantTx, olderThanMinutes = STUCK_RENDERING_MINUTES): Promise<number> {
  const rows = await tx.query(
    `UPDATE jobs.document_renders SET state = 'failed', error = $2
      WHERE state = 'rendering' AND attempts >= $3 AND claimed_at < now() - make_interval(mins => $1)
      RETURNING id`,
    [olderThanMinutes, STOPPED, MAX_ATTEMPTS],
  );
  return rows.length;
}

/**
 * A render whose job pg-boss gave up on (its dead-letter queue): failed, unless it was rendered or failed already, so
 * the next ask renders it afresh. Whether it was.
 */
export async function abandonRender(tx: TenantTx, id: string): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE jobs.document_renders SET state = 'failed', error = $2 WHERE id = $1 AND state IN ('queued', 'rendering') RETURNING id`,
    [id, ABANDONED],
  );
  return rows.length > 0;
}
