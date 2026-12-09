/**
 * Worker entry point.
 *
 * It purges expired idempotency keys, and renders documents: pg-boss hands it
 * a job naming a tenant and a render, and it renders that with the tenant set
 * (later-list item 13).
 *
 * It exists now because `docker/worker.Dockerfile` runs
 * `pnpm --filter @cog/worker dev`, and until this package existed that command
 * matched no project and the container **exited 0** — which looks healthy in
 * `docker compose ps` while doing nothing. That is the same "green proves
 * nothing" failure the tooling defects document exists to prevent.
 */

import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { assertRuntimeRoleIsSafe, createLogger, objectStoreFromEnv, recordFailure, tracingFromEnv } from '@cog/service-kit';
import { workerConnections, type WorkerConnections } from './connections.js';
import { runRenderJob } from './application/render-job.js';
import {
  EXPORT_DEAD_QUEUE,
  EXPORT_QUEUE,
  QUEUE_SCHEMA,
  RENDER_DEAD_QUEUE,
  RENDER_QUEUE,
  ensureQueues,
  type ExportJob,
  type RenderJob,
} from './application/render-queue.js';
import { handleDeadExportJobs, runExportJob } from './application/tenant-export.js';
import { renderTypst } from './infrastructure/typst.js';
import { purgeExpiredIdempotencyKeys } from './purge.js';
import { handleDeadRenderJobs, sweepStuckRenders } from './application/stuck-renders.js';
import { WORKER_STOP_GRACE_MS, onStopSignals, stopWorker } from './stop.js';

// Spans for each job, off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (later-list item 9).
const tracing = tracingFromEnv('cog-worker', process.env);

// The service kit's logger, which redacts (RPT-E-5): the worker wrote raw JSON with `console.log`, outside every rule.
const logger = createLogger();

const started = new Date().toISOString();
logger.info({ started }, 'worker started');

// The worker's one connection to tenant data: `app_runtime`, through the
// pooler, under the policy pair, exactly as a request is (§12 row 36). It never
// connects as a superuser: one ignores row-level security, so every tenant's
// rows would be one query away. Refused at start if the role is not safe.
// The two connections and their TLS (RPT-E-4, `connections.ts`). A refusal stops the worker here, said, before it
// connects at all.
let connections: WorkerConnections;
try {
  connections = workerConnections(process.env);
} catch (err) {
  logger.error({ err }, 'worker refused to start');
  process.exit(1);
}
const pool = connections.runtime === null ? null : new pg.Pool(connections.runtime);
pool?.on('error', (err) => {
  logger.error({ err }, 'an idle database connection dropped');
});
if (pool !== null) await assertRuntimeRoleIsSafe(pool);

// Expired idempotency keys (ADR-0017), at start and every six hours: a key
// lives a day, so none outlives its expiry by more than a quarter of one.
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;
const purge = (): void => {
  if (pool === null) return;
  const span = tracing.tracer.startSpan('purge expired idempotency keys');
  const traceId = span.spanContext().traceId;
  purgeExpiredIdempotencyKeys(pool)
    .then(
      (r) => {
        span.setAttribute('cog.tenants', r.tenants);
        span.setAttribute('cog.deleted', r.deleted);
        logger.info({ traceId, ...r }, 'expired idempotency keys purged');
      },
      (err: unknown) => {
        recordFailure(span, err);
        logger.error({ traceId, err }, 'purging idempotency keys failed');
      },
    )
    .finally(() => span.end());
};
purge();
const purging = setInterval(purge, PURGE_EVERY_MS);

// Renders nothing will finish (RPT-D-10): left `rendering` by a worker that went away on their last attempt. Failed at
// start and every five minutes, so the next ask renders them afresh rather than waiting for ever.
const SWEEP_EVERY_MS = 5 * 60 * 1000;
const sweep = (): void => {
  if (pool === null) return;
  sweepStuckRenders(pool).then(
    (r) => {
      if (r.failed > 0) logger.warn(r, 'renders left rendering were failed, to be rendered afresh when asked again');
    },
    (err: unknown) => logger.error({ err }, 'sweeping stuck renders failed'),
  );
};
sweep();
const sweeping = setInterval(sweep, SWEEP_EVERY_MS);

// The job queues (later-list items 12 and 13). A second connection, for a
// second role: pg-boss runs as `app_jobs`, which owns its schema and nothing
// else, straight to Postgres (it holds locks and a session). The records it
// names are read and written through `pool` above.
let boss: PgBoss | null = null;
// The jobs the handlers are working now, so a stop can tell a job finished from one pg-boss failed back (RPT-D-9).
let inHand = 0;
if (pool !== null && connections.jobs !== null) {
  const runtime = pool;
  const store = objectStoreFromEnv(process.env);
  boss = new PgBoss({ ...connections.jobs, schema: QUEUE_SCHEMA, createSchema: false, schedule: false, max: 2 });
  boss.on('error', (err: Error) => {
    logger.error({ err }, 'the job queue reported an error');
  });
  await boss.start();
  // made, or brought to their settings; each dead-letter queue before the queue that names it (RPT-D-10, RPT-D-11)
  await ensureQueues(boss);
  await boss.work<RenderJob>(RENDER_QUEUE, { batchSize: 1, pollingIntervalSeconds: 1 }, async (jobs) => {
    for (const job of jobs) {
      inHand += 1;
      const span = tracing.tracer.startSpan('render a document');
      const traceId = span.spanContext().traceId;
      span.setAttribute('cog.render_id', job.data.renderId);
      try {
        const outcome = await runRenderJob({ pool: runtime, store, render: (t, i) => renderTypst(t, i) }, job.data);
        logger.info({ outcome, renderId: job.data.renderId, traceId }, 'render');
      } catch (err) {
        recordFailure(span, err);
        logger.error({ renderId: job.data.renderId, traceId, err }, 'render failed');
        throw err;
      } finally {
        span.end();
        inHand -= 1;
      }
    }
  });
  // A render job out of retries (RPT-D-10): its render failed, so it is not left queued or rendering for ever.
  await boss.work<RenderJob>(RENDER_DEAD_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
    inHand += 1;
    try {
      await handleDeadRenderJobs(runtime, jobs, logger);
    } finally {
      inHand -= 1;
    }
  });
  // an export job out of retries: its export failed, so it is not left `exporting` (RPT-D-11)
  await boss.work<ExportJob>(EXPORT_DEAD_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
    inHand += 1;
    try {
      await handleDeadExportJobs(runtime, jobs, logger);
    } finally {
      inHand -= 1;
    }
  });
  // A tenant's export (later-list item 12): every table it can read, with that
  // tenant set, zipped under the tenant's prefix.
  await boss.work<ExportJob>(EXPORT_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 }, async (jobs) => {
    for (const job of jobs) {
      inHand += 1;
      const span = tracing.tracer.startSpan('export a tenant');
      const traceId = span.spanContext().traceId;
      span.setAttribute('cog.export_id', job.data.exportId);
      try {
        const outcome = await runExportJob({ pool: runtime, store }, job.data);
        logger.info({ outcome, exportId: job.data.exportId, traceId }, 'export');
      } catch (err) {
        recordFailure(span, err);
        logger.error({ exportId: job.data.exportId, traceId, err }, 'export failed');
        throw err;
      } finally {
        span.end();
        inHand -= 1;
      }
    }
  });
  logger.info({ queues: [RENDER_QUEUE, RENDER_DEAD_QUEUE, EXPORT_QUEUE] }, 'working the queues');
} else {
  logger.warn({}, 'not working the queues: set RUNTIME_DATABASE_URL and JOBS_DATABASE_URL');
}

// Keep the process alive without busy-waiting, whether or not pg-boss's own
// polling is running.
const keepAlive = setInterval(() => undefined, 1 << 30);

// A stop finishes a job that ends within the grace before the process exits, and says when one did not (RPT-D-9).
onStopSignals(
  (signal, listener) => void process.on(signal, listener),
  (signal) =>
    void stopWorker(
      {
        boss,
        timers: [keepAlive, purging, sweeping],
        tracing,
        inHand: () => inHand,
        log: ({ level, msg, ...fields }) => {
          if (level === 'error') logger.error(fields, String(msg));
          else logger.info(fields, String(msg));
        },
        exit: (code) => process.exit(code),
        graceMs: WORKER_STOP_GRACE_MS,
      },
      signal,
    ),
);
