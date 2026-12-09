import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { TenantId } from '@cog/contracts';
import { systemContext, withTenant, type ObjectStore } from '@cog/service-kit';
import type { RenderArchive } from '../domain/typst-render.js';
import { claimRender, completeRender, failRender, renderKeys } from './renders.js';
import type { RenderJob } from './render-queue.js';

/**
 * One render, as the worker does it: take the row with the tenant set, render
 * outside any transaction, store the PDF and the snapshot it was rendered from
 * under the tenant's prefix, then mark it rendered — or failed, for pg-boss to
 * try again.
 *
 * `pool` connects as `app_runtime`, so every read and write here is under the
 * policy pair: a job naming another tenant's render finds nothing to take.
 */
export async function runRenderJob(
  deps: {
    readonly pool: pg.Pool;
    readonly store: ObjectStore;
    readonly render: (template: string, inputs: Readonly<Record<string, string>>) => Promise<Buffer>;
    readonly now?: () => Date;
  },
  job: RenderJob,
): Promise<'rendered' | 'nothing to do'> {
  const ctx = systemContext(job.tenantId as TenantId, `render:${job.renderId}`);
  const row = await withTenant(deps.pool, ctx, (tx) => claimRender(tx, job.renderId));
  if (row === null) return 'nothing to do';
  try {
    const pdf = await deps.render(row.template, row.inputs);
    const checksum = createHash('sha256').update(pdf).digest('hex');
    const { pdfKey, snapshotKey } = renderKeys(row.tenantId, row.id);
    // ADR-0013: the evidence is the snapshot, with the template version and
    // the checksum of what was issued, not the ability to render it again.
    const archive: RenderArchive & { readonly renderId: string; readonly entityType: string; readonly entityId: string } = {
      renderId: row.id,
      entityType: row.entityType,
      entityId: row.entityId,
      template: row.template,
      templateVersion: row.templateVersion,
      inputs: row.inputs,
      renderedAt: (deps.now?.() ?? new Date()).toISOString(),
      checksum,
    };
    await deps.store.put(pdfKey, pdf, 'application/pdf');
    await deps.store.put(snapshotKey, Buffer.from(JSON.stringify(archive, null, 2), 'utf8'), 'application/json');
    await withTenant(deps.pool, ctx, (tx) => completeRender(tx, row.id, { pdfKey, snapshotKey, checksum }));
    return 'rendered';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await withTenant(deps.pool, ctx, (tx) => failRender(tx, row.id, row.attempts, message));
    throw err;
  }
}
