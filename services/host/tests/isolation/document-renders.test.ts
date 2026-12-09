import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantContext, TenantId } from '@cog/contracts';
import { memoryObjectStore, systemContext, withTenant } from '@cog/service-kit';
import {
  EXPORT_DEAD_QUEUE,
  EXPORT_QUEUE,
  ensureQueues,
  getExport,
  handleDeadExportJobs,
  pgBossQueues,
  requestExport,
  claimRender,
  completeRender,
  latestRender,
  pgBossRenderQueue,
  QUEUE_SCHEMA,
  RENDER_DEAD_QUEUE,
  RENDER_DEAD_QUEUE_OPTIONS,
  RENDER_QUEUE,
  RENDER_QUEUE_OPTIONS,
  STUCK_RENDERING_MINUTES,
  MAX_ATTEMPTS,
  abandonRenderJob,
  failRender,
  handleDeadRenderJobs,
  sweepStuckRenders,
  renderKeys,
  requestRender,
  runRenderJob,
  type RenderRequest,
} from '@cog/worker';

/**
 * `jobs.document_renders` and the render queue (later-list item 13), against a
 * real Postgres with every migration applied.
 *
 * The render table is a tenant table: the negative cases the tenant-table skill
 * asks for are here — B reads none of A's renders, cannot claim one, cannot
 * plant one in A's tenant or move one there, and an unwrapped query on a
 * connection a wrapped transaction has used answers nothing rather than
 * failing. pg-boss's schema is not a tenant table and holds ids only; what is
 * proved about it is the grant this design rests on — the runtime role adds a
 * job inside its own transaction, and a rolled-back request leaves no job.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const A_ONE = '3a000000-0000-4000-8000-000000000001';
const B_ONE = '3b000000-0000-4000-8000-000000000001';
const ORDER = '6a000000-0000-4000-8000-000000000001';

let postgres: StartedTestContainer;
let runtime: pg.Pool;
// pg-boss's own lookups, apart from the request's connection, as in from-env.ts
let jobsUrl: string;

const ctx = (tenantId: string, principalId: string): TenantContext =>
  ({ tenantId, principal: { id: principalId, kind: 'staff', roles: [] }, requestId: 'test' }) as unknown as TenantContext;

const order = (number: string): RenderRequest => ({
  template: 'purchase-order',
  templateVersion: '1',
  data: { number, vendor: 'M/s A&B Interiors', gross: '1,18,000.00', line_count: 0 },
});

function migrations(): string[] {
  const found: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(SERVICES_DIR)) {
    const d = join(SERVICES_DIR, service, 'src/infrastructure/migrations');
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (f.endsWith('.sql')) found.push({ id: f, path: join(d, f) });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id)).map((m) => m.path);
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const port = postgres.getMappedPort(5432);
  const admin = new pg.Client({ host: 'localhost', port, user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();
  for (const path of migrations()) await admin.query(readFileSync(path, 'utf8'));
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);
  await admin.query(`ALTER ROLE app_jobs LOGIN PASSWORD 'jobs_pw'`);
  for (const [t, p] of [
    [TENANT_A, A_ONE],
    [TENANT_B, B_ONE],
  ] as const) {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', t]);
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, 'T', 'https://x.example')`, [t, `t-${t.slice(0, 4)}`]);
    // and in the directory, as provisioning puts it: the worker's sweeps list tenants from it (`tenant_ids_for_jobs`)
    await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, 'T')`, [t, `t-${t.slice(0, 4)}`]);
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2::uuid, 'staff', $3, $4)`, [t, p, p, `${p}@example.test`]);
    await admin.query('COMMIT');
  }
  await admin.end();
  runtime = new pg.Pool({ host: 'localhost', port, user: 'app_runtime', password: 'runtime_pw', database: 'cog', max: 1 });
  jobsUrl = `postgres://app_jobs:jobs_pw@localhost:${String(port)}/cog`;
}, 300_000);

afterAll(async () => {
  await runtime?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

const as = <T>(tenant: string, principal: string, fn: Parameters<typeof withTenant<T>>[2]): Promise<T> =>
  withTenant(runtime, ctx(tenant, principal), fn);

describe('jobs.document_renders, across tenants', () => {
  it('B reads none of A’s renders', async () => {
    const { render } = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-1') }));
    expect(render.tenantId).toBe(TENANT_A);
    expect(await as(TENANT_B, B_ONE, (tx) => latestRender(tx, 'purchase_order', ORDER))).toBeNull();
    const rows = await as(TENANT_B, B_ONE, (tx) => tx.query<{ n: number }>('SELECT count(*)::int AS n FROM jobs.document_renders'));
    expect(rows[0]?.n).toBe(0);
    expect((await as(TENANT_A, A_ONE, (tx) => latestRender(tx, 'purchase_order', ORDER)))?.id).toBe(render.id);
  });

  it('the same order asked twice unchanged is one render; changed, it is another', async () => {
    const first = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-2') }));
    const again = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-2') }));
    expect(first.enqueue).toBe(true);
    expect(again.enqueue).toBe(false);
    expect(again.render.id).toBe(first.render.id);
    const changed = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-2A') }));
    expect(changed.render.id).not.toBe(first.render.id);
  });

  it('B cannot claim A’s render, and it stays queued', async () => {
    const { render } = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-3') }));
    expect(await as(TENANT_B, B_ONE, (tx) => claimRender(tx, render.id))).toBeNull();
    const [row] = await as(TENANT_A, A_ONE, (tx) => tx.query<{ state: string; attempts: number }>('SELECT state, attempts FROM jobs.document_renders WHERE id = $1', [render.id]));
    expect(row).toEqual({ state: 'queued', attempts: 0 });
  });

  it('B cannot plant a render in A’s tenant, or move one there', async () => {
    await expect(
      as(TENANT_B, B_ONE, (tx) =>
        tx.query(
          `INSERT INTO jobs.document_renders (tenant_id, id, entity_type, entity_id, template, template_version, inputs, inputs_hash, requested_by)
           VALUES ($1, $2, 'purchase_order', $3, 'purchase-order', '1', '{}'::jsonb, $4, $5)`,
          [TENANT_A, randomUUID(), ORDER, 'a'.repeat(64), B_ONE],
        ),
      ),
    ).rejects.toThrow(/row-level security|violates/);
    const { render } = await as(TENANT_B, B_ONE, (tx) => requestRender(tx, ctx(TENANT_B, B_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-B') }));
    await expect(
      as(TENANT_B, B_ONE, (tx) => tx.query('UPDATE jobs.document_renders SET tenant_id = $1 WHERE id = $2', [TENANT_A, render.id])),
    ).rejects.toThrow(/row-level security|violates/);
  });

  it('an unwrapped query after a wrapped transaction on the same connection answers nothing, not an error', async () => {
    // max: 1, so this is the connection the transactions above ran on, with the
    // setting reverted to '' rather than NULL.
    const { rows } = await runtime.query('SELECT count(*)::int AS n FROM jobs.document_renders');
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('an archive key outside the tenant’s prefix is refused by the table', async () => {
    const { render } = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-4') }));
    const theirs = renderKeys(TENANT_B, render.id);
    await expect(
      as(TENANT_A, A_ONE, (tx) => completeRender(tx, render.id, { pdfKey: theirs.pdfKey, snapshotKey: theirs.snapshotKey, checksum: 'b'.repeat(64) })),
    ).rejects.toThrow(/document_renders_keys_check/);
  });

  it('pg-boss’s role reaches no tenant table', async () => {
    const admin = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'cog', password: 'cog_local_dev', database: 'cog' });
    await admin.connect();
    try {
      const { rows } = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee = 'app_jobs' AND table_schema <> $1`,
        [QUEUE_SCHEMA],
      );
      expect(rows[0]?.n).toBe(0);
      const { rows: role } = await admin.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', ['app_jobs']);
      expect(role[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    } finally {
      await admin.end();
    }
  });
});

describe('the render queue', () => {
  it('a job is added in the request’s transaction as the runtime role, carries ids only, and a rollback leaves none', async () => {
    const boss = new PgBoss({ connectionString: jobsUrl, schema: QUEUE_SCHEMA, createSchema: false, schedule: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    const queue = pgBossRenderQueue();
    try {
      // as the worker does: the dead-letter queue first, since the render queue names it (RPT-D-10)
      await boss.createQueue(RENDER_DEAD_QUEUE, RENDER_DEAD_QUEUE_OPTIONS);
      await boss.createQueue(RENDER_QUEUE, RENDER_QUEUE_OPTIONS);

      const kept = await as(TENANT_A, A_ONE, async (tx) => {
        const { render } = await requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-Q1') });
        await queue.enqueue(tx, { tenantId: TENANT_A, renderId: render.id });
        return render;
      });
      // ADR-0017 rule 7 is kept by the row: the same render asked for again
      // adds no job (a second delivery of one does nothing — below).
      const asked = await as(TENANT_A, A_ONE, (tx) =>
        requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-Q1') }),
      );
      expect(asked).toMatchObject({ render: { id: kept.id }, enqueue: false });
      const dropped = randomUUID();
      await expect(
        as(TENANT_A, A_ONE, async (tx) => {
          await queue.enqueue(tx, { tenantId: TENANT_A, renderId: dropped });
          throw new Error('the request failed after enqueueing');
        }),
      ).rejects.toThrow('the request failed');

      const jobs = await boss.fetch<{ tenantId: string; renderId: string }>(RENDER_QUEUE, { batchSize: 10 });
      expect(jobs.map((j) => j.data)).toEqual([{ tenantId: TENANT_A, renderId: kept.id }]);
      // added with the queue's own settings, as pg-boss's own send adds one (migration 0160 copies its insert)
      const added = await boss.getJobById(RENDER_QUEUE, jobs[0]?.id ?? '');
      expect(added).toMatchObject({ retryLimit: RENDER_QUEUE_OPTIONS.retryLimit, retryDelay: RENDER_QUEUE_OPTIONS.retryDelay, deadLetter: RENDER_DEAD_QUEUE });
    } finally {
      await queue.stop();
      await boss.stop({ graceful: false });
    }
  });

  it('sends a render job out of retries to the dead-letter queue, as its settings say (RPT-D-10)', async () => {
    const boss = new PgBoss({ connectionString: jobsUrl, schema: QUEUE_SCHEMA, createSchema: false, schedule: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      // the queues as the worker makes them, its settings unchanged
      if ((await boss.getQueue(RENDER_DEAD_QUEUE)) === null) await boss.createQueue(RENDER_DEAD_QUEUE, RENDER_DEAD_QUEUE_OPTIONS);
      if ((await boss.getQueue(RENDER_QUEUE)) === null) await boss.createQueue(RENDER_QUEUE, RENDER_QUEUE_OPTIONS);
      expect((await boss.getQueue(RENDER_QUEUE))?.deadLetter).toBe(RENDER_DEAD_QUEUE);
      // the mechanism, without waiting out the render queue's retries: a queue with none, dead-lettering to the same place
      await boss.createQueue('document-render-probe', { retryLimit: 0, deadLetter: RENDER_DEAD_QUEUE });
      const job = { tenantId: TENANT_A, renderId: randomUUID() };
      await boss.send('document-render-probe', job);
      const [taken] = await boss.fetch<typeof job>('document-render-probe');
      expect(taken?.data).toEqual(job);
      await boss.fail('document-render-probe', taken?.id ?? '', { message: 'typst crashed' });
      const dead = await boss.fetch<typeof job>(RENDER_DEAD_QUEUE, { batchSize: 10 });
      expect(dead.map((d) => d.data)).toContainEqual(job);
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});

describe('the export queue (RPT-D-11)', () => {
  it('moves an export queue made with a 30-minute lease onto the heartbeat and a dead letter as the worker starts, and a job the API adds carries them', async () => {
    const boss = new PgBoss({ connectionString: jobsUrl, schema: QUEUE_SCHEMA, createSchema: false, schedule: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    const queues = pgBossQueues();
    try {
      // a queue as an earlier worker made it, whatever an earlier test left: a running export was handed out again after
      // 30 minutes, and one out of retries was left `exporting`
      if ((await boss.getQueue(EXPORT_QUEUE)) !== null) await boss.deleteQueue(EXPORT_QUEUE);
      await boss.createQueue(EXPORT_QUEUE, { retryLimit: 2, retryDelay: 30, retryBackoff: true, expireInSeconds: 1800 });
      // the worker's own start (services/worker/src/main.ts calls the same function)
      await ensureQueues(boss);
      expect(await boss.getQueue(EXPORT_QUEUE)).toMatchObject({ heartbeatSeconds: 60, expireInSeconds: 86_400, deadLetter: EXPORT_DEAD_QUEUE });
      expect(await boss.getQueue(EXPORT_DEAD_QUEUE)).not.toBeNull();

      // the API adds the job on its own transaction, through pgboss.enqueue (0160), which copies the queue's settings
      const asked = await as(TENANT_A, A_ONE, (tx) => requestExport(tx, TENANT_A, A_ONE));
      await as(TENANT_A, A_ONE, (tx) => queues.exports.enqueue(tx, { tenantId: TENANT_A, exportId: asked.id }));
      const [job] = await boss.fetch<{ tenantId: string; exportId: string }>(EXPORT_QUEUE, { batchSize: 1 });
      expect(job?.data).toEqual({ tenantId: TENANT_A, exportId: asked.id });
      // its lease is the heartbeat (beaten while it runs, handed out again only once a minute passes without a beat), and
      // out of retries it goes to the dead letter
      expect(await boss.getJobById(EXPORT_QUEUE, job?.id ?? '')).toMatchObject({ state: 'active', heartbeatSeconds: 60, expireInSeconds: 86_400, deadLetter: EXPORT_DEAD_QUEUE });
    } finally {
      await queues.stop();
      await boss.stop({ graceful: false });
    }
  });

  it('fails an export its job never finished once the job is out of retries, and leaves one already failed as it is', async () => {
    const boss = new PgBoss({ connectionString: jobsUrl, schema: QUEUE_SCHEMA, createSchema: false, schedule: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    const lines: Array<Record<string, unknown>> = [];
    const log = {
      info: (fields: Record<string, unknown>, message: string) => lines.push({ level: 'info', message, ...fields }),
      error: (fields: Record<string, unknown>, message: string) => lines.push({ level: 'error', message, ...fields }),
    };
    try {
      await ensureQueues(boss);
      // the mechanism without waiting out the export queue's retries: a queue with none, dead-lettering to the same place
      if ((await boss.getQueue('tenant-export-probe')) === null) await boss.createQueue('tenant-export-probe', { retryLimit: 0, deadLetter: EXPORT_DEAD_QUEUE });
      const left = await as(TENANT_A, A_ONE, (tx) => requestExport(tx, TENANT_A, A_ONE));
      await as(TENANT_A, A_ONE, (tx) => tx.query(`UPDATE jobs.tenant_exports SET state = 'exporting', attempts = 3 WHERE id = $1`, [left.id]));
      await boss.send('tenant-export-probe', { tenantId: TENANT_A, exportId: left.id });
      const [taken] = await boss.fetch<{ tenantId: string; exportId: string }>('tenant-export-probe');
      await boss.fail('tenant-export-probe', taken?.id ?? '', { message: 'the worker died' });
      const dead = await boss.fetch<{ tenantId: string; exportId: string }>(EXPORT_DEAD_QUEUE, { batchSize: 10 });
      expect(dead.map((d) => d.data)).toContainEqual({ tenantId: TENANT_A, exportId: left.id });

      // the worker's handler of that queue: the export it never finished is failed, said as such; one its last attempt
      // failed already is not touched again
      const finished = await as(TENANT_A, A_ONE, (tx) => requestExport(tx, TENANT_A, A_ONE));
      await as(TENANT_A, A_ONE, (tx) => tx.query(`UPDATE jobs.tenant_exports SET state = 'failed', attempts = 3, error = 'the store refused it' WHERE id = $1`, [finished.id]));
      await handleDeadExportJobs(runtime, [{ data: { tenantId: TENANT_A, exportId: left.id } }, { data: { tenantId: TENANT_A, exportId: finished.id } }], log);
      expect((await as(TENANT_A, A_ONE, (tx) => getExport(tx, left.id)))?.state).toBe('failed');
      const untouched = await as(TENANT_A, A_ONE, (tx) => tx.query<{ state: string; error: string }>(`SELECT state, error FROM jobs.tenant_exports WHERE id = $1`, [finished.id]));
      expect(untouched).toEqual([{ state: 'failed', error: 'the store refused it' }]);
      expect(lines).toEqual([
        { level: 'error', message: 'an export job ran out of retries before it finished; its export is failed', exportId: left.id },
        { level: 'info', message: 'an export job ran out of retries; its export was already exported or failed', exportId: finished.id },
      ]);
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});

describe('a render, through the worker, read back', () => {
  it('is archived under the tenant’s prefix with its inputs, and a job naming another tenant does nothing', async () => {
    const store = memoryObjectStore();
    const pdf = Buffer.from('%PDF-1.7\n% a stand-in; the real renderer is proved in the browser suite\n');
    const render = async (): Promise<Buffer> => pdf;
    const { render: row } = await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-R1') }));

    // the wrong tenant: the row is invisible, so nothing is rendered or stored
    expect(await runRenderJob({ pool: runtime, store, render }, { tenantId: TENANT_B, renderId: row.id })).toBe('nothing to do');
    expect(store.objects.size).toBe(0);

    expect(await runRenderJob({ pool: runtime, store, render, now: () => new Date('2026-09-27T10:00:00Z') }, { tenantId: TENANT_A, renderId: row.id })).toBe('rendered');
    const done = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'read-back'), (tx) => latestRender(tx, 'purchase_order', ORDER));
    expect(done?.state).toBe('rendered');
    const keys = renderKeys(TENANT_A, row.id);
    expect(done?.pdfKey).toBe(keys.pdfKey);
    expect(Buffer.from(store.objects.get(keys.pdfKey)?.bytes ?? [])).toEqual(pdf);
    expect(done?.checksum).toBe(createHash('sha256').update(pdf).digest('hex'));
    const snapshot = JSON.parse(Buffer.from(store.objects.get(keys.snapshotKey)?.bytes ?? []).toString('utf8')) as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      renderId: row.id,
      template: 'purchase-order',
      templateVersion: '1',
      checksum: done?.checksum,
      renderedAt: '2026-09-27T10:00:00.000Z',
      inputs: row.inputs,
    });
    // a second delivery of the same job finds it done
    expect(await runRenderJob({ pool: runtime, store, render }, { tenantId: TENANT_A, renderId: row.id })).toBe('nothing to do');
  });
});

describe('renders nothing will finish (RPT-D-10)', () => {
  const stateOf = async (tenant: string, principal: string, id: string) =>
    (await as(tenant, principal, (tx) => tx.query<{ state: string; error: string | null }>('SELECT state, error FROM jobs.document_renders WHERE id = $1', [id])))[0];

  it('fails a render left rendering on its last attempt past the sweep\'s age, in every tenant, and the next ask queues it afresh', async () => {
    // A's render whose worker went away on its last attempt eleven minutes ago, one claimed a moment ago, and one gone
    // away as long but with attempts left; B's, gone away on its last attempt too
    const ask = (tenant: string, principal: string, number: string) =>
      as(tenant, principal, (tx) => requestRender(tx, ctx(tenant, principal), { entityType: 'purchase_order', entityId: ORDER, request: order(number) }));
    const stuck = (await ask(TENANT_A, A_ONE, 'PO-STUCK-1')).render;
    const fresh = (await ask(TENANT_A, A_ONE, 'PO-STUCK-2')).render;
    const retrying = (await ask(TENANT_A, A_ONE, 'PO-STUCK-4')).render;
    const theirs = (await ask(TENANT_B, B_ONE, 'PO-STUCK-3')).render;
    for (const [tenant, principal, id] of [
      [TENANT_A, A_ONE, stuck.id],
      [TENANT_A, A_ONE, fresh.id],
      [TENANT_A, A_ONE, retrying.id],
      [TENANT_B, B_ONE, theirs.id],
    ] as const) {
      expect((await as(tenant, principal, (tx) => claimRender(tx, id)))?.state).toBe('rendering');
    }
    const minutes = `${String(STUCK_RENDERING_MINUTES + 1)} minutes`;
    const age = (tenant: string, principal: string, id: string, attempts: number) =>
      as(tenant, principal, (tx) => tx.query(`UPDATE jobs.document_renders SET claimed_at = now() - $2::interval, attempts = $3 WHERE id = $1`, [id, minutes, attempts]));
    await age(TENANT_A, A_ONE, stuck.id, MAX_ATTEMPTS);
    await age(TENANT_A, A_ONE, retrying.id, 1);
    await age(TENANT_B, B_ONE, theirs.id, MAX_ATTEMPTS);

    const swept = await sweepStuckRenders(runtime);
    expect(swept.failed).toBe(2);
    expect(await stateOf(TENANT_A, A_ONE, stuck.id)).toEqual({ state: 'failed', error: 'the render stopped before it finished; asked again, it is rendered afresh' });
    expect((await stateOf(TENANT_B, B_ONE, theirs.id))?.state).toBe('failed');
    // the one still within its time is left to its worker, and the one with attempts left to pg-boss's next hand-out
    expect((await stateOf(TENANT_A, A_ONE, fresh.id))?.state).toBe('rendering');
    expect((await stateOf(TENANT_A, A_ONE, retrying.id))?.state).toBe('rendering');
    // a failure from the stuck render's old worker, arriving late, does not put it back to `queued` with no job behind it
    await as(TENANT_A, A_ONE, (tx) => failRender(tx, stuck.id, 1, 'late'));
    expect((await stateOf(TENANT_A, A_ONE, stuck.id))?.state).toBe('failed');
    // asked again, it is queued afresh: a job is to be added for it
    const again = await ask(TENANT_A, A_ONE, 'PO-STUCK-1');
    expect([again.render.id, again.render.state, again.render.attempts, again.enqueue]).toEqual([stuck.id, 'queued', 0, true]);
    // and a late failure of its last attempt does not fail the new ask
    await as(TENANT_A, A_ONE, (tx) => failRender(tx, stuck.id, MAX_ATTEMPTS, 'late'));
    expect((await stateOf(TENANT_A, A_ONE, stuck.id))?.state).toBe('queued');
  });

  it('fails the render of a job that ran out of retries, but never one rendered, nor another tenant\'s', async () => {
    const ask = (number: string) =>
      as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order(number) }));
    const queued = (await ask('PO-DEAD-1')).render;
    const done = (await ask('PO-DEAD-2')).render;
    await as(TENANT_A, A_ONE, (tx) => claimRender(tx, done.id));
    await as(TENANT_A, A_ONE, (tx) => completeRender(tx, done.id, { ...renderKeys(TENANT_A, done.id), checksum: 'a'.repeat(64) }));

    // a job naming A's render under B's tenant reaches nothing
    expect(await abandonRenderJob(runtime, { tenantId: TENANT_B, renderId: queued.id })).toBe(false);
    expect((await stateOf(TENANT_A, A_ONE, queued.id))?.state).toBe('queued');
    expect(await abandonRenderJob(runtime, { tenantId: TENANT_A, renderId: queued.id })).toBe(true);
    expect(await stateOf(TENANT_A, A_ONE, queued.id)).toEqual({
      state: 'failed',
      error: 'the render job ran out of retries before it finished; asked again, it is rendered afresh',
    });
    expect(await abandonRenderJob(runtime, { tenantId: TENANT_A, renderId: done.id })).toBe(false);
    expect((await stateOf(TENANT_A, A_ONE, done.id))?.state).toBe('rendered');
  });

  it('handles the dead-letter queue as the worker does: failing the render, saying so, and throwing a refusal for retry', async () => {
    const lines: Array<{ level: string; message: string; renderId?: unknown }> = [];
    const log = {
      info: (fields: Record<string, unknown>, message: string) => void lines.push({ level: 'info', message, renderId: fields['renderId'] }),
      error: (fields: Record<string, unknown>, message: string) => void lines.push({ level: 'error', message, renderId: fields['renderId'] }),
    };
    const queued = (await as(TENANT_A, A_ONE, (tx) => requestRender(tx, ctx(TENANT_A, A_ONE), { entityType: 'purchase_order', entityId: ORDER, request: order('PO-DEAD-3') }))).render;
    await handleDeadRenderJobs(runtime, [{ data: { tenantId: TENANT_A, renderId: queued.id } }], log);
    expect((await stateOf(TENANT_A, A_ONE, queued.id))?.state).toBe('failed');
    // the second time it was failed already: the ordinary end, said once and not as an error
    await handleDeadRenderJobs(runtime, [{ data: { tenantId: TENANT_A, renderId: queued.id } }], log);
    expect(lines).toEqual([
      { level: 'error', message: 'a render job ran out of retries before it finished; its render is failed', renderId: queued.id },
      { level: 'info', message: 'a render job ran out of retries; its render was already finished or failed', renderId: queued.id },
    ]);
    // a job the database refuses (here, a tenant that is no id) is said and thrown, so pg-boss retries it
    await expect(handleDeadRenderJobs(runtime, [{ data: { tenantId: 'not-a-tenant', renderId: queued.id } }], log)).rejects.toThrow();
    expect(lines.at(-1)).toMatchObject({ level: 'error', message: 'a render job out of retries could not fail its render; pg-boss retries it' });
  });
});
