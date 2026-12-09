import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { TenantId } from '@cog/contracts';
import { streamZip, systemContext, withTenant, type ObjectStore, type StreamedZipEntry, type TenantTx, type ZipEntry } from '@cog/service-kit';
import type { ExportJob } from './render-queue.js';

/**
 * A tenant's export (later-list item 12, the export half): every row of one
 * tenant, as JSON per table, in a zip under the tenant's prefix.
 *
 * WHICH TABLES. Found, not listed: every table the runtime role can read that
 * carries a `tenant_id`, plus `tenancy.tenants` itself — so a table added next
 * month is exported without anyone remembering this file. The rows are read
 * as `app_runtime` with the tenant set, in one transaction, so what the policy
 * pair lets through is exactly this tenant's rows. What the runtime role cannot
 * read is named in the manifest with the reason, never silently left out.
 *
 * AND THE FILES (O-13). A document's row says where its bytes are; the export carries the bytes too, under
 * `files/<object key>`, read from storage as the archive is written, so neither a file nor the archive is held whole
 * (`streamZip`, `ObjectStore.putStream`). A row whose object is not in storage is named in the manifest with the reason.
 * The manifest also says what the numbers are: money in paise, rates in basis points.
 *
 * NOR A TABLE (RPT-D-11). The rows are read on one read-only snapshot (`withTenant`'s `readOnlySnapshot`), each table
 * through a cursor, `EXPORT_BATCH` rows a fetch, as the archive reaches its entry: no table's rows are in memory whole (the
 * documents' keys and names, two columns, are), and every table, and the counts the manifest gives, are the database as it
 * was at one moment. The snapshot is open only while the tables are read into the archive: it takes one of the worker's two
 * runtime connections, holds ACCESS SHARE on every table it counts (a migration altering one waits, and gives up at its
 * 10 s lock_timeout), holds the cluster's xmin back, and may wait up to five minutes on storage between two fetches. It ends
 * before any file is read; the files are then found and streamed, and the manifest, which names what was found, is the
 * archive's last entry. The job's lease is a heartbeat (`EXPORT_QUEUE_OPTIONS`), so an export that runs long is not handed
 * out again.
 */

export interface ExportRow {
  readonly id: string;
  readonly tenantId: string;
  readonly requestedBy: string;
  readonly state: 'queued' | 'exporting' | 'exported' | 'failed';
  readonly attempts: number;
  readonly objectKey: string | null;
  readonly checksum: string | null;
  readonly sizeBytes: string | null;
  readonly tables: Readonly<Record<string, number>> | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

type Row = {
  id: string;
  tenant_id: string;
  requested_by: string;
  state: ExportRow['state'];
  attempts: number;
  object_key: string | null;
  checksum: string | null;
  size_bytes: string | null;
  tables: Record<string, number> | null;
  created_at: string;
  finished_at: string | null;
};

const COLUMNS = `id, tenant_id, requested_by, state, attempts, object_key, checksum, size_bytes::text AS size_bytes, tables,
                 created_at::text AS created_at, finished_at::text AS finished_at`;

const toExport = (r: Row): ExportRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  requestedBy: r.requested_by,
  state: r.state,
  attempts: r.attempts,
  objectKey: r.object_key,
  checksum: r.checksum,
  sizeBytes: r.size_bytes,
  tables: r.tables,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
});

export const EXPORT_ATTEMPTS = 3;

export function exportKey(tenantId: string, id: string): string {
  return `tenants/${tenantId}/exports/${id}.zip`;
}

/** Ask for an export of the tenant `tx` is set to. The caller adds its job in the same transaction. */
export async function requestExport(
  tx: TenantTx,
  tenantId: string,
  requestedBy: string,
  /** The operator's Idempotency-Key and the hash of the request it came with (RPT-F-5, migration 0159). */
  keyed?: { readonly key: string; readonly requestHash: string },
): Promise<ExportRow> {
  const [row] = await tx.query<Row>(
    `INSERT INTO jobs.tenant_exports (tenant_id, id, requested_by, idempotency_key, request_hash) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
    [tenantId, randomUUID(), requestedBy, keyed?.key ?? null, keyed?.requestHash ?? null],
  );
  if (row === undefined) throw new Error('an export was not recorded');
  return toExport(row);
}

/** An export this operator already asked for with this key, if any: the request it came with, and the answer it was given. */
export async function keyedExport(
  tx: TenantTx,
  requestedBy: string,
  key: string,
): Promise<{ readonly requestHash: string; readonly responseBody: string | null } | null> {
  const [row] = await tx.query<{ request_hash: string; response_body: string | null }>(
    `SELECT request_hash, response_body FROM jobs.tenant_exports WHERE requested_by = $1 AND idempotency_key = $2`,
    [requestedBy, key],
  );
  return row === undefined ? null : { requestHash: row.request_hash, responseBody: row.response_body };
}

/** The answer a keyed export was given, kept so the same request with the same key is answered with it again. */
export async function keepExportAnswer(tx: TenantTx, id: string, responseBody: string): Promise<void> {
  await tx.query(`UPDATE jobs.tenant_exports SET response_body = $2 WHERE id = $1 AND idempotency_key IS NOT NULL`, [id, responseBody]);
}

export async function getExport(tx: TenantTx, id: string): Promise<ExportRow | null> {
  const [row] = await tx.query<Row>(`SELECT ${COLUMNS} FROM jobs.tenant_exports WHERE id = $1`, [id]);
  return row === undefined ? null : toExport(row);
}

async function claimExport(tx: TenantTx, id: string): Promise<ExportRow | null> {
  const [row] = await tx.query<Row>(
    `UPDATE jobs.tenant_exports
        SET state = 'exporting', claimed_at = now(), attempts = attempts + 1
      WHERE id = $1 AND state IN ('queued', 'exporting') AND attempts < ${String(EXPORT_ATTEMPTS)}
      RETURNING ${COLUMNS}`,
    [id],
  );
  return row === undefined ? null : toExport(row);
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** The tables an export reads, and the ones it cannot, with why. */
async function exportTables(tx: TenantTx): Promise<{ read: string[]; unreadable: string[] }> {
  const rows = await tx.query<{ name: string; readable: boolean }>(
    `SELECT n.nspname || '.' || c.relname AS name,
            has_table_privilege(current_user, c.oid, 'SELECT') AS readable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ('information_schema', 'public', 'migrations')
        AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
             OR (n.nspname = 'tenancy' AND c.relname = 'tenants'))
      ORDER BY 1`,
  );
  return {
    read: rows.filter((r) => r.readable).map((r) => r.name),
    unreadable: rows.filter((r) => !r.readable).map((r) => r.name),
  };
}

/** A row as JSON: bigints and numerics are already strings from pg; bytes become base64. */
function plain(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return { base64: value.toString('base64') };
  if (value instanceof Date) return value.toISOString();
  return value;
}

/** A document the export carries: where its bytes are, and the name it was registered under. */
export interface ExportDocument {
  readonly objectKey: string;
  readonly fileName: string;
}

/** How many rows of a table the export holds at once: each table is read through a cursor, this many rows a fetch. */
export const EXPORT_BATCH = 500;

/** A table's schema and name, each an identifier, or a refusal to read it. */
function identifiersOf(name: string): readonly [string, string] {
  const [schema, table] = name.split('.');
  if (schema === undefined || table === undefined || !IDENTIFIER.test(schema) || !IDENTIFIER.test(table)) {
    throw new Error(`an export will not read a table named ${JSON.stringify(name)}`);
  }
  return [schema, table];
}

/**
 * What an export of the tenant `tx` is set to will hold, read on its snapshot before any row is: the tables it reads and
 * the ones it cannot, how many rows each holds (the manifest's counts, which the entries then hold exactly) and the
 * documents those rows name.
 */
export async function exportPlan(
  tx: TenantTx,
): Promise<{ read: string[]; unreadable: string[]; tables: Record<string, number>; documents: ExportDocument[] }> {
  const { read, unreadable } = await exportTables(tx);
  const tables: Record<string, number> = {};
  for (const name of read) {
    const [schema, table] = identifiersOf(name);
    const [counted] = await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${schema}"."${table}"`);
    tables[name] = Number(counted?.n ?? '0');
  }
  const documents: ExportDocument[] = [];
  if (read.includes('workflow.documents')) {
    for (const r of await tx.query<{ object_key: unknown; file_name: unknown }>(`SELECT object_key, file_name FROM workflow.documents ORDER BY id`)) {
      if (typeof r.object_key === 'string' && typeof r.file_name === 'string') documents.push({ objectKey: r.object_key, fileName: r.file_name });
    }
  }
  return { read, unreadable, tables, documents };
}

/**
 * One table's rows, as the JSON array its entry holds, fetched through a cursor `batch` rows at a time as the archive
 * reaches the entry: no more than a batch of them is in memory at once (RPT-D-11).
 */
export function tableRows(tx: TenantTx, name: string, cursor: string, batch: number = EXPORT_BATCH): AsyncIterable<Uint8Array> {
  const [schema, table] = identifiersOf(name);
  if (!IDENTIFIER.test(cursor)) throw new Error(`not a cursor name: ${JSON.stringify(cursor)}`);
  // FETCH FORWARD 0 answers the current row, and a loop that stops on a short batch would never stop on it
  if (!Number.isInteger(batch) || batch < 1) throw new Error(`an export reads a table at least one row at a time, not ${String(batch)}`);
  return {
    async *[Symbol.asyncIterator]() {
      await tx.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT * FROM "${schema}"."${table}"`);
      let first = true;
      yield Buffer.from('[', 'utf8');
      for (;;) {
        const rows = await tx.query(`FETCH FORWARD ${String(batch)} FROM ${cursor}`);
        if (rows.length > 0) {
          const text = rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, plain(v)])))).join(',\n');
          yield Buffer.from(`${first ? '\n' : ',\n'}${text}`, 'utf8');
          first = false;
        }
        if (rows.length < batch) break;
      }
      await tx.query(`CLOSE ${cursor}`);
      yield Buffer.from(first ? ']\n' : '\n]\n', 'utf8');
    },
  };
}

/** What the archive holds and how to read it, its last entry: it names the files found, which the entries before it are. */
export function exportManifest(
  meta: { readonly tenantId: string; readonly exportId: string; readonly exportedAt: string },
  read: { readonly tables: Record<string, number>; readonly unreadable: readonly string[] },
  files: { readonly stored: readonly ExportDocument[]; readonly missing: readonly ExportDocument[] },
): ZipEntry {
  const manifest = {
    tenantId: meta.tenantId,
    exportId: meta.exportId,
    exportedAt: meta.exportedAt,
    format: 'one JSON array of rows per table, named <schema>.<table>.json',
    // the numbers as the database holds them, which is not how a screen prints them (O-13)
    money: 'every amount is a whole number of paise, as stored: 100 paise is one rupee, so 175999995 is Rs 17,59,999.95',
    rates: 'rates are basis points: 100 is 1%, 1800 is 18%',
    tables: read.tables,
    notExported: read.unreadable.map((name) => ({
      table: name,
      why: 'not readable by the runtime role: a lookup kept before any tenant is known (a hash or an id pointing at rows exported here), or a platform record',
    })),
    files: {
      format: 'each document\'s bytes as stored, at files/<object_key>; workflow.documents.json names each by object_key and file_name',
      count: files.stored.length,
      notStored: files.missing.map((d) => ({ objectKey: d.objectKey, fileName: d.fileName, why: 'nothing is stored under this key' })),
    },
  };
  return { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') };
}

/** A stored object's bytes, read only when the archive reaches its entry. */
function storedBytes(store: ObjectStore, key: string): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* await store.read(key);
    },
  };
}

/**
 * An export job that came to the dead-letter queue (RPT-D-11): its export failed, with its tenant set, unless it was
 * exported or failed already. Whether this failed it.
 */
export async function abandonExportJob(pool: pg.Pool, job: ExportJob): Promise<boolean> {
  return withTenant(pool, systemContext(job.tenantId as TenantId, `abandon-export:${job.exportId}`), async (tx) => {
    const rows = await tx.query(
      `UPDATE jobs.tenant_exports
          SET state = 'failed', error = COALESCE(error, 'its job ran out of retries before it finished')
        WHERE id = $1 AND state IN ('queued', 'exporting')
        RETURNING id`,
      [job.exportId],
    );
    return rows.length > 0;
  });
}

/**
 * The export dead-letter queue's handler: each job's export failed, said at the level it deserves (one the last attempt
 * failed already is the ordinary end, said once as "export failed"). A refusal is said and thrown, so pg-boss retries it.
 */
export async function handleDeadExportJobs(
  pool: pg.Pool,
  jobs: ReadonlyArray<{ readonly data: ExportJob }>,
  log: { info(fields: Record<string, unknown>, message: string): void; error(fields: Record<string, unknown>, message: string): void },
): Promise<void> {
  for (const job of jobs) {
    let failed: boolean;
    try {
      failed = await abandonExportJob(pool, job.data);
    } catch (err) {
      log.error({ err, exportId: job.data.exportId }, 'an export job out of retries could not fail its export; pg-boss retries it');
      throw err;
    }
    if (failed) log.error({ exportId: job.data.exportId }, 'an export job ran out of retries before it finished; its export is failed');
    else log.info({ exportId: job.data.exportId }, 'an export job ran out of retries; its export was already exported or failed');
  }
}

/** A promise with its settlement handed out: how the export ends its snapshot from inside the archive's entries. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}

/**
 * One export, as the worker does it: take the row with the tenant set; on one read-only snapshot with the same tenant set,
 * count every table and stream each into the zip as it is stored under the tenant's prefix; end the snapshot; then find
 * and stream the files, and the manifest last; then mark it exported, or failed, for pg-boss to try again.
 */
export async function runExportJob(
  deps: { readonly pool: pg.Pool; readonly store: ObjectStore; readonly now?: () => Date; readonly batch?: number },
  job: ExportJob,
): Promise<'exported' | 'nothing to do'> {
  const ctx = systemContext(job.tenantId as TenantId, `export:${job.exportId}`);
  const row = await withTenant(deps.pool, ctx, (tx) => claimExport(tx, job.exportId));
  if (row === null) return 'nothing to do';
  const claimed: ExportRow = row;
  // the snapshot is held open by its callback until the archive has read the last table, then let go to commit
  const opened = deferred<{ tx: TenantTx; plan: Awaited<ReturnType<typeof exportPlan>> }>();
  const tablesRead = deferred<void>();
  const snapshot = withTenant(
    deps.pool,
    ctx,
    async (tx) => {
      // between two fetches the snapshot waits on the store taking the archive; the runtime role's 15 s idle limit
      // (migration 0001) is a request's, and this read-only transaction is allowed five minutes
      await tx.query(`SET LOCAL idle_in_transaction_session_timeout = '5min'`);
      opened.resolve({ tx, plan: await exportPlan(tx) });
      await tablesRead.promise;
    },
    { readOnlySnapshot: true },
  );
  // settled below, on every path; this only keeps a failure before it is awaited from being reported as unhandled
  snapshot.catch(() => undefined);
  try {
    const exportedAt = (deps.now?.() ?? new Date()).toISOString();
    const key = exportKey(row.tenantId, row.id);
    // the snapshot's plan, or its failure. It ends normally only once the tables are read, after this race, so that ending
    // is a refusal here, and handled when it comes later: a rejection nobody handles ends the process
    const endedEarly = snapshot.then(() => Promise.reject(new Error('the export\'s snapshot ended before its tables were read')));
    endedEarly.catch(() => undefined);
    const { tx, plan } = await Promise.race([opened.promise, endedEarly]);
    const stored: ExportDocument[] = [];
    const missing: ExportDocument[] = [];
    async function* entries(): AsyncGenerator<StreamedZipEntry> {
      // every table, on the snapshot, each read through its cursor as the archive reaches it
      for (const [i, name] of plan.read.entries()) yield { name: `${name}.json`, data: tableRows(tx, name, `export_table_${String(i)}`, deps.batch) };
      // the last table read: the snapshot commits before any file is touched
      tablesRead.resolve();
      await snapshot;
      // the files, found as they are reached; one not in storage is named in the manifest
      for (const document of plan.documents) {
        if ((await deps.store.head(document.objectKey)) === null) {
          missing.push(document);
          continue;
        }
        stored.push(document);
        yield { name: `files/${document.objectKey}`, data: storedBytes(deps.store, document.objectKey) };
      }
      yield exportManifest({ tenantId: claimed.tenantId, exportId: claimed.id, exportedAt }, plan, { stored, missing });
    }
    const archive = await deps.store.putStream(key, streamZip(entries()), 'application/zip');
    const tables = plan.tables;
    const checksum = archive.sha256;
    await withTenant(deps.pool, ctx, (tx) =>
      tx.query(
        `UPDATE jobs.tenant_exports
            SET state = 'exported', object_key = $2, checksum = $3, size_bytes = $4, tables = $5::jsonb, finished_at = now(), error = NULL
          WHERE id = $1`,
        [row.id, key, checksum, archive.sizeBytes, JSON.stringify(tables)],
      ),
    );
    return 'exported';
  } catch (err) {
    // a failure while the tables are read ends the snapshot too, rolled back, before the row is marked
    tablesRead.reject(err);
    await snapshot.catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    await withTenant(deps.pool, ctx, (tx) =>
      tx.query(`UPDATE jobs.tenant_exports SET state = $2, error = $3 WHERE id = $1`, [
        row.id,
        row.attempts >= EXPORT_ATTEMPTS ? 'failed' : 'queued',
        message.slice(0, 500),
      ]),
    );
    throw err;
  }
}
