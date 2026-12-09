import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantContext, TenantId } from '@cog/contracts';
import { memoryObjectStore, readZip, systemContext, withTenant } from '@cog/service-kit';
import { exportKey, getExport, requestExport, requestRender, runExportJob } from '@cog/worker';

/**
 * A tenant's export (later-list item 12, the export half), against a real
 * Postgres with every migration applied: exporting tenant A gives A's rows —
 * its tenant row, its people, its renders, its own export record — and not one
 * byte of B's, and a job naming B cannot export A.
 *
 * The export is read as `app_runtime` with the tenant set, so this is the
 * policy pair's proof as much as the export's.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const A_ONE = '3a000000-0000-4000-8000-000000000001';
const B_ONE = '3b000000-0000-4000-8000-000000000001';
const PLATFORM = '7f000000-0000-4000-8000-000000000001';
const ORDER_A = '6a000000-0000-4000-8000-00000000000a';
const ORDER_B = '6a000000-0000-4000-8000-00000000000b';

let postgres: StartedTestContainer;
let runtime: pg.Pool;

const ctx = (tenantId: string, principalId: string): TenantContext =>
  ({ tenantId, principal: { id: principalId, kind: 'staff', roles: [] }, requestId: 'test' }) as unknown as TenantContext;

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const port = postgres.getMappedPort(5432);
  const admin = new pg.Client({ host: 'localhost', port, user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();
  const migrations: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(SERVICES_DIR)) {
    const d = join(SERVICES_DIR, service, 'src/infrastructure/migrations');
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (f.endsWith('.sql')) migrations.push({ id: f, path: join(d, f) });
  }
  for (const m of migrations.sort((a, b) => a.id.localeCompare(b.id))) await admin.query(readFileSync(m.path, 'utf8'));
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);
  for (const [t, p, slug] of [
    [TENANT_A, A_ONE, 'aarambh'],
    [TENANT_B, B_ONE, 'dvitiya'],
  ] as const) {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', t]);
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, 'https://x.example')`, [t, slug, `${slug} legal name`]);
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2::uuid, 'staff', $3, $4)`, [t, p, p, `${slug}-person@example.test`]);
    await admin.query('COMMIT');
  }
  await admin.end();
  runtime = new pg.Pool({ host: 'localhost', port, user: 'app_runtime', password: 'runtime_pw', database: 'cog', max: 2 });

  // Each tenant has a render of its own, so the export has more than people in it.
  for (const [t, p, order, number] of [
    [TENANT_A, A_ONE, ORDER_A, 'PO-A-ONLY'],
    [TENANT_B, B_ONE, ORDER_B, 'PO-B-ONLY'],
  ] as const) {
    await withTenant(runtime, ctx(t, p), (tx) =>
      requestRender(tx, ctx(t, p), {
        entityType: 'purchase_order',
        entityId: order,
        request: { template: 'purchase-order', templateVersion: '1', data: { number } },
      }),
    );
  }
}, 300_000);

afterAll(async () => {
  await runtime?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('a tenant export', () => {
  it('holds that tenant’s rows and none of another’s', async () => {
    const store = memoryObjectStore();
    const asked = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_A, PLATFORM));

    // A job naming B, with A's export: B's context sees no such export.
    expect(await runExportJob({ pool: runtime, store }, { tenantId: TENANT_B, exportId: asked.id })).toBe('nothing to do');
    expect(store.objects.size).toBe(0);

    expect(await runExportJob({ pool: runtime, store }, { tenantId: TENANT_A, exportId: asked.id })).toBe('exported');
    const done = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'read'), (tx) => getExport(tx, asked.id));
    expect(done?.state).toBe('exported');
    const archive = store.objects.get(exportKey(TENANT_A, asked.id))?.bytes;
    if (archive === undefined) throw new Error('the export was not stored under the tenant’s prefix');
    expect(done?.checksum).toBe(createHash('sha256').update(archive).digest('hex'));
    expect(done?.sizeBytes).toBe(String(archive.length));

    const files = new Map(readZip(archive).map((e) => [e.name, Buffer.from(e.data).toString('utf8')]));
    const manifest = JSON.parse(files.get('manifest.json') ?? '{}') as {
      tenantId: string;
      tables: Record<string, number>;
      notExported: Array<{ table: string }>;
    };
    expect(manifest.tenantId).toBe(TENANT_A);
    expect(manifest.tables).toEqual(done?.tables);
    // One file per table the manifest names, and the tables that matter are there (the vault's files are the next test's).
    expect([...files.keys()].filter((n) => n !== 'manifest.json' && !n.startsWith('files/')).sort()).toEqual(
      Object.keys(manifest.tables).map((t) => `${t}.json`).sort(),
    );
    expect(manifest.tables['tenancy.tenants']).toBe(1);
    expect(manifest.tables['identity.principals']).toBe(1);
    expect(manifest.tables['jobs.document_renders']).toBe(1);
    expect(manifest.tables['jobs.tenant_exports']).toBe(1);
    // What the runtime role cannot read is named, not silently dropped.
    expect(manifest.notExported.map((n) => n.table)).toContain('identity.principal_lookup');

    // Every row in every file is A's.
    for (const [name, text] of files) {
      if (name === 'manifest.json') continue;
      for (const row of JSON.parse(text) as Array<Record<string, unknown>>) {
        const owner = name === 'tenancy.tenants.json' ? row['id'] : row['tenant_id'];
        expect(owner, `${name} holds a row of ${String(owner)}`).toBe(TENANT_A);
      }
    }
    // And not one byte of B's: its tenant id, its person, its order.
    const everything = [...files.values()].join('\n');
    for (const theirs of [TENANT_B, B_ONE, ORDER_B, 'PO-B-ONLY', 'dvitiya']) expect(everything).not.toContain(theirs);
    for (const ours of [TENANT_A, A_ONE, ORDER_A, 'PO-A-ONLY', 'aarambh']) expect(everything).toContain(ours);
  });

  it("carries the vault's files, names one that is not stored, and says what its numbers are (O-13)", async () => {
    const store = memoryObjectStore();
    // a document's key is its tenant's prefix and its own id (documents_key_prefix_check)
    const keptId = randomUUID();
    const goneId = randomUUID();
    const kept = `tenants/${TENANT_A}/documents/${keptId}`;
    const gone = `tenants/${TENANT_A}/documents/${goneId}`;
    const drawing = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * 7) % 256));
    store.objects.set(kept, { bytes: drawing, contentType: 'image/vnd.dwg' });
    await withTenant(runtime, systemContext(TENANT_A as TenantId, 'files'), async (tx) => {
      for (const [id, key, name] of [[keptId, kept, 'plan-L2.dwg'], [goneId, gone, 'lost.pdf']] as const) {
        await tx.query(
          `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
           VALUES ($1, $2, 'project', 'p1', $3, 'application/pdf', 1, repeat('0', 64), $4, $5)`,
          [TENANT_A, id, name, key, A_ONE],
        );
      }
    });
    const asked = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_A, PLATFORM));
    expect(await runExportJob({ pool: runtime, store }, { tenantId: TENANT_A, exportId: asked.id })).toBe('exported');
    const archive = store.objects.get(exportKey(TENANT_A, asked.id))?.bytes;
    if (archive === undefined) throw new Error('the export was not stored');
    const done = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'read'), (tx) => getExport(tx, asked.id));
    expect(done?.checksum).toBe(createHash('sha256').update(archive).digest('hex'));
    expect(done?.sizeBytes).toBe(String(archive.length));

    const entries = new Map(readZip(archive).map((e) => [e.name, Buffer.from(e.data)]));
    // the stored file, byte for byte, under its object key: `Buffer.equals`, as `toEqual` walks the bytes one at a time
    // through its generic matcher (TOOLING-DEFECTS 33, the zip test's sixth case)
    const stored = entries.get(`files/${kept}`);
    expect(stored?.length).toBe(drawing.length);
    const differs = stored === undefined || stored.equals(drawing) ? -1 : stored.findIndex((b, i) => b !== drawing[i]);
    expect(differs, 'the first byte the stored file read back differs at').toBe(-1);
    expect(entries.has(`files/${gone}`)).toBe(false);
    const manifest = JSON.parse(entries.get('manifest.json')?.toString('utf8') ?? '{}') as {
      money: string;
      rates: string;
      files: { count: number; notStored: Array<{ objectKey: string; fileName: string }> };
    };
    expect(manifest.money).toMatch(/paise/);
    expect(manifest.rates).toMatch(/basis points/);
    expect(manifest.files.count).toBe(1);
    expect(manifest.files.notStored).toEqual([{ objectKey: gone, fileName: 'lost.pdf', why: 'nothing is stored under this key' }]);
  });

  it('a file that goes between finding it and reading it fails the export, which is tried again, and stores nothing', async () => {
    const store = memoryObjectStore();
    const id = randomUUID();
    const key = `tenants/${TENANT_A}/documents/${id}`;
    store.objects.set(key, { bytes: Buffer.from('%PDF-1.7 a page'), contentType: 'application/pdf' });
    await withTenant(runtime, systemContext(TENANT_A as TenantId, 'files'), (tx) =>
      tx.query(
        `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
         VALUES ($1, $2, 'project', 'p1', 'going.pdf', 'application/pdf', 1, repeat('0', 64), $3, $4)`,
        [TENANT_A, id, key, A_ONE],
      ),
    );
    // found by its head, gone by its read
    const vanishing = { ...store, read: (k: string) => (k === key ? Promise.reject(new Error('nothing is stored under that key')) : store.read(k)) };
    const asked = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_A, PLATFORM));
    await expect(runExportJob({ pool: runtime, store: vanishing }, { tenantId: TENANT_A, exportId: asked.id })).rejects.toThrow('nothing is stored under that key');
    const after = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'read'), (tx) => getExport(tx, asked.id));
    expect(after?.state).toBe('queued');
    expect(store.objects.has(exportKey(TENANT_A, asked.id))).toBe(false);
  });
});

describe('jobs.tenant_exports, across tenants', () => {
  it('B reads none of A’s exports, cannot plant one in A’s tenant, and cannot move its own there', async () => {
    const theirs = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_A, PLATFORM));
    expect(await withTenant(runtime, systemContext(TENANT_B as TenantId, 'read'), (tx) => getExport(tx, theirs.id))).toBeNull();
    await expect(
      withTenant(runtime, systemContext(TENANT_B as TenantId, 'plant'), (tx) =>
        tx.query('INSERT INTO jobs.tenant_exports (tenant_id, id, requested_by) VALUES ($1, gen_random_uuid(), $2)', [TENANT_A, PLATFORM]),
      ),
    ).rejects.toThrow(/row-level security|violates/);
    const own = await withTenant(runtime, systemContext(TENANT_B as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_B, PLATFORM));
    await expect(
      withTenant(runtime, systemContext(TENANT_B as TenantId, 'move'), (tx) =>
        tx.query('UPDATE jobs.tenant_exports SET tenant_id = $1 WHERE id = $2', [TENANT_A, own.id]),
      ),
    ).rejects.toThrow(/row-level security|violates/);
  });

  it('an unwrapped query after a wrapped transaction on the same connection answers nothing, not an error', async () => {
    const one = new pg.Pool({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'app_runtime', password: 'runtime_pw', database: 'cog', max: 1 });
    try {
      await withTenant(one, systemContext(TENANT_A as TenantId, 'wrapped'), (tx) => tx.query('SELECT count(*) FROM jobs.tenant_exports'));
      const { rows } = await one.query('SELECT count(*)::int AS n FROM jobs.tenant_exports');
      expect(rows[0]).toEqual({ n: 0 });
    } finally {
      await one.end();
    }
  });

  // last: the renders it adds would move the counts the tests above pin
  it('reads every table through a cursor, a batch at a time, on one read-only snapshot, and holds what the manifest counts (RPT-D-11)', async () => {
    // five renders for A, so one table takes three fetches of two
    for (let i = 0; i < 4; i += 1) {
      await withTenant(runtime, ctx(TENANT_A, A_ONE), (tx) =>
        requestRender(tx, ctx(TENANT_A, A_ONE), {
          entityType: 'purchase_order',
          entityId: ORDER_A,
          request: { template: 'purchase-order', templateVersion: '1', data: { number: `PO-A-${String(i)}` } },
        }),
      );
    }
    // every statement the export sends, as Postgres is sent it; and at its first fetch, a render for A committed on
    // another connection, which the export's snapshot, taken before it, must not hold
    const sent: string[] = [];
    let late: string | null = null;
    const counting = {
      connect: async () => {
        const client = await runtime.connect();
        return new Proxy(client, {
          get(target, key) {
            if (key === 'query') {
              return async (sql: unknown, ...rest: unknown[]) => {
                const text = typeof sql === 'string' ? sql : String((sql as { text?: unknown }).text);
                sent.push(text);
                if (late === null && text.startsWith('FETCH FORWARD ')) {
                  late = 'planting';
                  const { render } = await withTenant(runtime, ctx(TENANT_A, A_ONE), (tx) =>
                    requestRender(tx, ctx(TENANT_A, A_ONE), {
                      entityType: 'purchase_order',
                      entityId: ORDER_A,
                      request: { template: 'purchase-order', templateVersion: '1', data: { number: 'PO-A-LATE' } },
                    }),
                  );
                  late = render.id;
                }
                return (target.query as (...a: unknown[]) => unknown).call(target, sql, ...rest);
              };
            }
            const value: unknown = Reflect.get(target, key);
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    } as unknown as pg.Pool;
    const store = memoryObjectStore();
    const asked = await withTenant(runtime, systemContext(TENANT_A as TenantId, 'ask'), (tx) => requestExport(tx, TENANT_A, PLATFORM));
    expect(await runExportJob({ pool: counting, store, batch: 2 }, { tenantId: TENANT_A, exportId: asked.id })).toBe('exported');

    // one read-only snapshot for the reads, each table declared as a cursor and fetched two rows at a time: no table is read
    // whole by one statement
    expect(sent.filter((q) => q === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')).toHaveLength(1);
    // which may wait on the store between fetches longer than a request's transaction may (the role's 15 s, 0001)
    expect(sent).toContain(`SET LOCAL idle_in_transaction_session_timeout = '5min'`);
    expect(sent.filter((q) => q.includes('"jobs"."document_renders"') && q.startsWith('DECLARE '))).toHaveLength(1);
    expect(sent.filter((q) => /^SELECT \* FROM "/.test(q)), 'a table read whole').toEqual([]);
    const fetches = sent.filter((q) => q.startsWith('FETCH FORWARD '));
    expect(new Set(fetches.map((q) => q.split(' ')[2]))).toEqual(new Set(['2']));

    // and the archive holds exactly what the manifest counts, every table's JSON whole
    const archive = store.objects.get(exportKey(TENANT_A, asked.id))?.bytes;
    if (archive === undefined) throw new Error('the export was not stored');
    const files = new Map(readZip(archive).map((e) => [e.name, Buffer.from(e.data).toString('utf8')]));
    const manifest = JSON.parse(files.get('manifest.json') ?? '{}') as { tables: Record<string, number> };
    // five, not six: the render committed mid-export is not in it, nor in its count (one snapshot, RPT-D-11)
    expect(late).toMatch(/^[0-9a-f-]{36}$/);
    expect(manifest.tables['jobs.document_renders']).toBe(5);
    expect((JSON.parse(files.get('jobs.document_renders.json') ?? '[]') as Array<{ id: string }>).map((r) => r.id)).not.toContain(late);
    for (const [table, count] of Object.entries(manifest.tables)) {
      const rows = JSON.parse(files.get(`${table}.json`) ?? 'null') as unknown[];
      expect(rows, table).toHaveLength(count);
    }
    expect((JSON.parse(files.get('jobs.document_renders.json') ?? '[]') as Array<{ tenant_id: string }>).every((r) => r.tenant_id === TENANT_A)).toBe(true);
  });
});
