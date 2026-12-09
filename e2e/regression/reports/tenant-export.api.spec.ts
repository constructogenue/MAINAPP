import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db } from '../support/db';
import { sha256 } from '../support/files';
import { download, readZip, requestExport, tableRows, waitExported } from '../admin/_helpers';
import { PROVISION, asApi, expectApiNotThrottled, makeVendor, ownWorld, pdf, uploadDoc, todayIST, uniqueName, userOf, world } from './_helpers';

/**
 * T-RPT-088 and -089: the tenant export zip (OUT-039), asked for by the platform operator
 * (`ops@construct-o-genie.example`) through `POST /platform/v1/tenants/:id/exports`. It has no screen, so these rows
 * are the API and the file. T-ADM-052 and -053 read the same output from the console's side.
 *
 * Plan deviation: FX-DOC's three files are one file named for the test here, filed against a project of the
 * worker's world: the rows need a document whose bytes could be in the zip, not three.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

/** The key the document is filed under: `documents/<uuid>`. The upload's own key is its staged copy, which registration copies from and deletes (RPT-C-31). */
const filedKey = async (documentId: string): Promise<string> => String(await db.value(`SELECT object_key FROM workflow.documents WHERE id = $1`, [documentId]));

test('T-RPT-088 · The tenant export zip holds the documents and labels its money', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const name = `${uniqueName('Site layout', testId)}.pdf`;
  const doc = await uploadDoc(asApi(userOf(w.tenant, 'site')), { fileName: name, bytes: pdf(30_000, testId), entityType: 'project', entityId: w.project.id });
  const requested = await requestExport(w.tenant.id);
  expect(requested.export.state).toBe('queued');
  const done = await waitExported(w.tenant.id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const file = await download(done.download?.url ?? '');
  expect(file.status).toBe(200);
  expect(done.export.checksum).toBe(sha256(file.bytes));
  const entries = readZip(file.bytes);
  const manifest = entries.find((e) => e.name === 'manifest.json')?.data.toString('utf8') ?? '';
  const rows = tableRows(entries, 'workflow.documents').filter((r) => r['id'] === doc.id);
  const notJson = entries.filter((e) => !e.name.endsWith('.json')).map((e) => e.name);
  // the document's row is there, as metadata
  const key = await filedKey(doc.id);
  expect(rows.map((r) => r['object_key'])).toEqual([key]);
  await bug('O-13', {
    symptom: async () => {
      expect(notJson, 'the zip holds no file bytes').toEqual([]);
      expect(/paise|rupee|currency|unit/i.test(manifest), 'the manifest names no unit').toBe(false);
      expect(file.disposition).toContain(`export-${requested.export.id}.zip`);
    },
    fixed: async () => {
      expect(notJson.some((n) => n.includes(key) || n.includes(name)), 'the document is in the zip').toBe(true);
      expect(manifest).toMatch(/paise/i);
      expect(file.disposition).toContain(w.tenant.slug);
      expect(file.disposition).toContain(todayIST());
    },
  });
});

test('T-RPT-089 · The tenant export zip has every table and only this tenant', async ({ testId }, testInfo) => {
  const a = await world();
  const b = await ownWorld(testInfo, ['admin', 'site', 'proc', 'finance']);
  await expectApiNotThrottled();
  const mine = await uploadDoc(asApi(userOf(a.tenant, 'site')), { fileName: `${uniqueName('A file', testId)}.pdf`, bytes: pdf(10_000, `a${testId}`), entityType: 'project', entityId: a.project.id });
  const theirs = await uploadDoc(asApi(userOf(b.tenant, 'site')), { fileName: `${uniqueName('B file', testId)}.pdf`, bytes: pdf(10_000, `b${testId}`), entityType: 'project', entityId: b.project.id });
  const theirVendor = await makeVendor(b, 'C', testId);

  const requested = await requestExport(a.tenant.id);
  const done = await waitExported(a.tenant.id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const res = await fetch(done.download?.url ?? '');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/zip');
  const entries = readZip(Buffer.from(await res.arrayBuffer()));
  expect(entries.map((e) => e.name)).toContain('manifest.json');
  // since O-13 the vault's files travel too, under files/<object key>: each is this tenant's, and the rest are the tables
  const files = entries.filter((e) => e.name.startsWith('files/'));
  for (const e of files) expect(e.name, 'a file of this tenant').toMatch(new RegExp(`^files/tenants/${a.tenant.id}/documents/`));
  expect(files.map((e) => e.name)).toContain(`files/${await filedKey(mine.id)}`);
  expect(files.map((e) => e.name)).not.toContain(`files/${await filedKey(theirs.id)}`);
  const tables = entries.filter((e) => e.name !== 'manifest.json' && !e.name.startsWith('files/'));
  // one JSON array per table, named schema.table
  for (const e of tables) {
    expect(e.name, 'one JSON file per table').toMatch(/^[a-z_]+\.[a-z_0-9]+\.json$/);
    expect(Array.isArray(JSON.parse(e.data.toString('utf8'))), e.name).toBe(true);
  }
  // the row counts equal this tenant's own counts in the database, table by table
  const counts = done.export.tables ?? {};
  // The tables the zip must hold are found in the database, not in the export's own report of them, by the rule the
  // export documents (`services/worker/src/application/tenant-export.ts:11-15`, its query at :106): every table the
  // runtime role can read that carries a tenant_id, plus tenancy.tenants. The job connects as the runtime role
  // (`app_runtime`, the role RLS is written for), so readability is asked of that role. Declared exclusions: schemas
  // public and migrations (bookkeeping, no tenant data; the query's own filter), and a table the runtime role cannot
  // read, which the manifest must name in `notExported` (:150), never silently leave out.
  const scoped = await db.many(
    `SELECT n.nspname || '.' || c.relname AS name, has_table_privilege('app_runtime', c.oid, 'SELECT') AS readable
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ('information_schema', 'public', 'migrations')
        AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) OR (n.nspname = 'tenancy' AND c.relname = 'tenants'))
      ORDER BY 1`,
  );
  const readable = scoped.filter((r) => r['readable'] === true).map((r) => String(r['name']));
  const unreadable = scoped.filter((r) => r['readable'] !== true).map((r) => String(r['name']));
  // both sides sorted here, in one order: the database's collation would order `schema.table` names differently
  expect(tables.map((e) => e.name.replace(/\.json$/, '')).sort()).toEqual([...readable].sort());
  const manifest = entries.find((e) => e.name === 'manifest.json')?.data.toString('utf8') ?? '';
  const named = (JSON.parse(manifest) as { notExported: Array<{ table: string }> }).notExported.map((n) => n.table);
  expect(named.sort(), 'the manifest names exactly the tables the runtime role cannot read').toEqual([...unreadable].sort());
  expect(Object.keys(counts).sort()).toEqual([...readable].sort());
  // Every table's file agrees with the count the export reports for it. The database's own count is compared too, except
  // for the tables the worker and the API write while the export is read (jobs.* are the worker's own records, and the
  // notifications and events a request or a job appends), whose count moves between the export's snapshot and this
  // read; the export reads them in one transaction, at its own snapshot, which this test cannot join. The trail is one of them
  // since RPT-E-3: every write is on it, the operator's fetch of this very export among them.
  const MOVING = /^(jobs\.|workflow\.(events|notifications|audit_events)$|identity\.rate_windows$)/;
  for (const e of tables) {
    const table = e.name.replace(/\.json$/, '');
    const inFile = (JSON.parse(e.data.toString('utf8')) as unknown[]).length;
    expect(counts[table], `${table}: the count the export reports`).toBe(inFile);
    if (MOVING.test(table)) continue;
    const inDb = Number(await db.value(`SELECT count(*)::int FROM ${table} WHERE ${table === 'tenancy.tenants' ? 'id' : 'tenant_id'} = $1`, [a.tenant.id]));
    expect(inFile, `${table}: rows in the file`).toBe(inDb);
  }
  // the document of A is in, and none of B's ids is anywhere in the zip
  expect(tableRows(entries, 'workflow.documents').map((r) => r['id'])).toContain(mine.id);
  const everything = tables.map((e) => e.data.toString('utf8')).join('\n');
  for (const id of [theirs.id, theirVendor.id, b.project.id, b.tenant.id]) expect(everything, `B's id ${id}`).not.toContain(id);
  expect(everything).not.toContain(theirVendor.name);
});
