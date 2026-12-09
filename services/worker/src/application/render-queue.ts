import type { TenantTx } from '@cog/service-kit';
import { RENDER_RETRY_LIMIT } from './renders.js';

/**
 * The job queues: pg-boss (ADR-0010), carrying ids only.
 *
 * A job names a tenant and a record, and nothing else. What the job works on,
 * and what it produces, live in a tenant table under the policy pair —
 * `jobs.document_renders` (0114), `jobs.tenant_exports` (0116) — and pg-boss's
 * schema, which has no row-level security, holds no tenant's data (0115).
 */

export const QUEUE_SCHEMA = 'pgboss';

export const RENDER_QUEUE = 'document-render';
/**
 * Where pg-boss puts a render job that ran out of retries (RPT-D-10): the worker fails its render there
 * (`abandonRenderJob`), so a job that never reached its render does not leave it queued for ever.
 */
export const RENDER_DEAD_QUEUE = 'document-render-dead';
export const EXPORT_QUEUE = 'tenant-export';
/** Where an export job out of retries goes, so the export it never finished is failed (RPT-D-11), as a render's is. */
export const EXPORT_DEAD_QUEUE = 'tenant-export-dead';

export interface RenderJob {
  readonly tenantId: string;
  readonly renderId: string;
}
export interface ExportJob {
  readonly tenantId: string;
  readonly exportId: string;
}

/** How a render's job is added: in the caller's transaction, or not at all. */
export interface RenderQueue {
  enqueue(tx: TenantTx, job: RenderJob): Promise<void>;
}
/** How an export's job is added: in the caller's transaction, or not at all. */
export interface ExportQueue {
  enqueue(tx: TenantTx, job: ExportJob): Promise<void>;
}

/** The queues' settings, set once by the worker, which owns them. */
export const RENDER_QUEUE_OPTIONS = {
  retryLimit: RENDER_RETRY_LIMIT,
  retryDelay: 5,
  retryBackoff: true,
  // A render that takes this long is stuck; its job is handed out again.
  expireInSeconds: 120,
  // out of retries: to the dead-letter queue, where the worker fails the render (RPT-D-10)
  deadLetter: RENDER_DEAD_QUEUE,
} as const;
/**
 * The dead-letter queue's own settings. Failing a render is one statement, and nothing behind this queue catches its
 * failure (pg-boss gives a dead-lettered job no dead letter of its own), so it is retried long enough to outlast an
 * outage of the database or the pooler: twelve times, backing off from 30 s, about a day and a half in all.
 */
export const RENDER_DEAD_QUEUE_OPTIONS = {
  retryLimit: 12,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 60,
} as const;
/**
 * An export's lease is its heartbeat (RPT-D-11): the worker beats every 30 s while the export runs, so one still running is
 * never handed out again however long it takes, and one whose worker died is handed out again once a minute passes
 * without a beat. The expiry is pg-boss's ceiling, 24 hours: a backstop for an export that hangs without dying, not a
 * guess at how long one takes (it was 30 minutes, after which a running export was handed out a second time).
 */
export const EXPORT_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  heartbeatSeconds: 60,
  expireInSeconds: 24 * 60 * 60,
  // out of retries: to the dead-letter queue, where the worker fails the export (a row left `exporting` is never taken again)
  deadLetter: EXPORT_DEAD_QUEUE,
} as const;
/** As the render dead-letter queue's: failing an export is one statement, retried long enough to outlast an outage. */
export const EXPORT_DEAD_QUEUE_OPTIONS = RENDER_DEAD_QUEUE_OPTIONS;

/** What `ensureQueues` asks of pg-boss: the three calls it makes, so a test can hand it the real one. */
export interface QueueKeeper {
  getQueue(name: string): Promise<unknown>;
  createQueue(name: string, options: object): Promise<unknown>;
  updateQueue(name: string, options: object): Promise<unknown>;
}

/**
 * The worker's queues, made, or brought to their declared settings where they exist already (a deployed queue keeps
 * whatever it was made with otherwise). Each dead-letter queue before the queue that names it.
 */
export async function ensureQueues(boss: QueueKeeper): Promise<void> {
  for (const [name, options] of [
    [RENDER_DEAD_QUEUE, RENDER_DEAD_QUEUE_OPTIONS],
    [RENDER_QUEUE, RENDER_QUEUE_OPTIONS],
    [EXPORT_DEAD_QUEUE, EXPORT_DEAD_QUEUE_OPTIONS],
    [EXPORT_QUEUE, EXPORT_QUEUE_OPTIONS],
  ] as const) {
    if ((await boss.getQueue(name)) === null) await boss.createQueue(name, options);
    else await boss.updateQueue(name, options);
  }
}

/**
 * The queues as the API adds to them (RPT-C-15): one call to `pgboss.enqueue` (migration 0160) on the request's own
 * transaction, so a request that rolls back leaves no job, as before. The API runs no pg-boss of its own and holds no
 * privilege on pg-boss's tables: the function, owned by pg-boss's role, adds the job with the queue's settings. The worker
 * makes the queues and works them, as `app_jobs`.
 */
export function pgBossQueues(): { renders: RenderQueue; exports: ExportQueue; stop(): Promise<void> } {
  const send = async (tx: TenantTx, queue: string, data: Record<string, string>): Promise<void> => {
    await tx.query('SELECT pgboss.enqueue($1, $2::jsonb)', [queue, JSON.stringify(data)]);
  };
  return {
    renders: { enqueue: (tx, job) => send(tx, RENDER_QUEUE, { tenantId: job.tenantId, renderId: job.renderId }) },
    exports: { enqueue: (tx, job) => send(tx, EXPORT_QUEUE, { tenantId: job.tenantId, exportId: job.exportId }) },
    // nothing is held open: there is no pg-boss here to stop
    stop: () => Promise.resolve(),
  };
}

/** The render queue alone (`pgBossQueues`'s). */
export function pgBossRenderQueue(): RenderQueue & { stop(): Promise<void> } {
  const queues = pgBossQueues();
  return { enqueue: queues.renders.enqueue, stop: queues.stop };
}

/** For tests: the jobs, in order. */
export function memoryRenderQueue(): RenderQueue & { readonly jobs: RenderJob[] } {
  const jobs: RenderJob[] = [];
  return {
    jobs,
    enqueue(_tx, job) {
      jobs.push(job);
      return Promise.resolve();
    },
  };
}
export function memoryExportQueue(): ExportQueue & { readonly jobs: ExportJob[] } {
  const jobs: ExportJob[] = [];
  return {
    jobs,
    enqueue(_tx, job) {
      jobs.push(job);
      return Promise.resolve();
    },
  };
}
