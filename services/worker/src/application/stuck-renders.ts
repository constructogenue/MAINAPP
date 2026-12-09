import type pg from 'pg';
import type { TenantId } from '@cog/contracts';
import { systemContext, withTenant } from '@cog/service-kit';
import type { RenderJob } from './render-queue.js';
import { STUCK_RENDERING_MINUTES, abandonRender, failStuckRenders } from './renders.js';

/**
 * Renders nothing will finish (RPT-D-10), failed so that the next ask renders them afresh. As the idempotency purge
 * does (`purge.ts`): the tenants come from `tenancy.tenant_ids_for_jobs()` (0117), ids only, and each pass runs as
 * `app_runtime` with that tenant set, under the policy pair, seeing only its own renders.
 */
export async function sweepStuckRenders(pool: pg.Pool, olderThanMinutes = STUCK_RENDERING_MINUTES): Promise<{ tenants: number; failed: number }> {
  const { rows: tenants } = await pool.query<{ id: string }>('SELECT tenant_id AS id FROM tenancy.tenant_ids_for_jobs() AS t(tenant_id)');
  let failed = 0;
  for (const tenant of tenants) {
    failed += await withTenant(pool, systemContext(tenant.id as TenantId, 'sweep-stuck-renders'), (tx) => failStuckRenders(tx, olderThanMinutes));
  }
  return { tenants: tenants.length, failed };
}

/** A render job that came to the dead-letter queue: its render failed, with its tenant set. Whether it was. */
export async function abandonRenderJob(pool: pg.Pool, job: RenderJob): Promise<boolean> {
  return withTenant(pool, systemContext(job.tenantId as TenantId, `abandon-render:${job.renderId}`), (tx) => abandonRender(tx, job.renderId));
}

/**
 * The dead-letter queue's handler (RPT-D-10): each job's render failed, said at the level it deserves. A render the last
 * attempt already failed is the ordinary end of a failed render, logged once already as "render failed"; one this fails
 * is a job that never got to finish it. A refusal is said and thrown, so pg-boss retries the job
 * (`RENDER_DEAD_QUEUE_OPTIONS`).
 */
export async function handleDeadRenderJobs(
  pool: pg.Pool,
  jobs: ReadonlyArray<{ readonly data: RenderJob }>,
  log: { info(fields: Record<string, unknown>, message: string): void; error(fields: Record<string, unknown>, message: string): void },
): Promise<void> {
  for (const job of jobs) {
    let failed: boolean;
    try {
      failed = await abandonRenderJob(pool, job.data);
    } catch (err) {
      log.error({ err, renderId: job.data.renderId }, 'a render job out of retries could not fail its render; pg-boss retries it');
      throw err;
    }
    if (failed) log.error({ renderId: job.data.renderId }, 'a render job ran out of retries before it finished; its render is failed');
    else log.info({ renderId: job.data.renderId }, 'a render job ran out of retries; its render was already finished or failed');
  }
}
