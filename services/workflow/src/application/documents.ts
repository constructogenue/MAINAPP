import { randomUUID } from 'node:crypto';
import type { Page, TenantContext, TenantId } from '@cog/contracts';
import { searchPattern, finishPage, keyset, precedingFilter, type ObjectStore, type PageQuery } from '@cog/service-kit';
import {
  MAX_SIGNED_URL_TTL_SECONDS,
  SIGNATURE_BYTES,
  VaultError,
  assertAcceptable,
  assertMaySign,
  matchesSignature,
  objectKey,
  stagingKey,
} from '../domain/vault.js';
import type { TxLike } from './tasks.js';
import { notTakenSentence, notThisTypeSentence, vaultFileType } from '@cog/contracts';

/**
 * Document metadata.
 *
 * **Every rule is in `domain/vault.ts`**, which records VAULT-01, VAULT-02 and
 * VAULT-03 and holds the content-type allowlist, the size cap and the key
 * construction. This file registers what the domain accepts and refuses what it
 * refuses.
 *
 * **Registering is not uploading.** The row records a document that the caller
 * has already written to object storage under a key this service issued — bytes
 * do not pass through here, and there is no endpoint that takes them. That is
 * the shape VAULT-02 forces: `attachments.file_data TEXT NOT NULL` means the
 * bytes are in the row, so every list query carries every payload.
 *
 * **VAULT-04: `listAllDocuments` (`attachments.js:137-140`) reassigns its
 * `session` parameter from `filters`** when that object carries `.email` or
 * `.roles` — the same argument-sniffing that makes the RPC dispatcher a
 * privilege-escalation surface. No handler here reads a principal from a body;
 * the tenant context comes from middleware and nothing else.
 */

export class DocumentNotFound extends Error {
  override readonly name = 'DocumentNotFound';
}

export interface DocumentRecord {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly checksum: string;
  readonly objectKey: string;
  readonly uploadedBy: string;
  readonly createdAt: string;
  /** The project this document belongs to — its own, or its order's — or null (0105). */
  readonly projectId: string | null;
}

type Row = {
  id: string;
  entity_type: string;
  entity_id: string;
  file_name: string;
  content_type: string;
  size_bytes: string;
  checksum: string;
  object_key: string;
  uploaded_by: string;
  created_at: string;
  project_id: string | null;
};

const COLUMNS = `id, entity_type, entity_id, file_name, content_type,
                 size_bytes::text AS size_bytes, checksum, object_key,
                 uploaded_by, created_at::text AS created_at, project_id`;

function toRecord(r: Row): DocumentRecord {
  return {
    id: r.id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    fileName: r.file_name,
    contentType: r.content_type,
    sizeBytes: Number(r.size_bytes),
    checksum: r.checksum,
    objectKey: r.object_key,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at,
    projectId: r.project_id,
  };
}

export interface DocumentFilter {
  /** The screen's own name for `entity_type` — a vault has folders, not entities. */
  readonly folder?: string | undefined;
  /** ILIKE over the file name or the folder, or who uploaded it (`uploadedBy`), same as the screen's own search box. */
  readonly q?: string | undefined;
  /**
   * The people `q` names, by name or address, as the composition root found them (D-09): a document they uploaded matches.
   * This service may not read identity's people itself.
   */
  readonly uploadedBy?: readonly string[] | undefined;
  /** The project's twin: only documents stamped with this project. */
  readonly projectId?: string | undefined;
  /** The caller's project scope (ADR-0018): `null` reaches every project; a document with no project only that. */
  readonly scope: readonly string[] | null;
}

/**
 * The documents registered against one record — its `entity_type` and
 * `entity_id` — newest first, at most two hundred. RLS scopes it.
 */
export async function documentsFor(
  tx: TxLike,
  entityType: string,
  entityId: string,
): Promise<readonly DocumentRecord[]> {
  const rows = await tx.query<Row>(
    `SELECT ${COLUMNS}
       FROM workflow.documents
      WHERE entity_type = $1 AND entity_id = $2
      ORDER BY documents.created_at DESC, documents.id DESC
      LIMIT 200`,
    [entityType, entityId],
  );
  return rows.map(toRecord);
}

/** One document by its id, or `null` when there is none (RLS keeps it to the tenant). */
export async function documentById(tx: TxLike, id: string): Promise<DocumentRecord | null> {
  const rows = await tx.query<Row>(`SELECT ${COLUMNS} FROM workflow.documents WHERE id = $1`, [id]);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

export async function listDocuments(
  tx: TxLike,
  page: PageQuery,
  filter: DocumentFilter,
): Promise<Page<DocumentRecord>> {
  const params: unknown[] = [
    filter.folder === undefined || filter.folder === '' ? null : filter.folder,
    searchPattern(filter.q),
    filter.projectId === undefined || filter.projectId === '' ? null : filter.projectId,
    filter.scope === null ? null : [...filter.scope],
    [...(filter.uploadedBy ?? [])],
  ];
  const where = `($1::text IS NULL OR entity_type = $1)
              AND ($2::text IS NULL OR file_name ILIKE $2 OR entity_type ILIKE $2
                   -- who uploaded it, by the name the screen shows or the address behind it (D-09): the people named, found
                   -- by the composition root
                   OR uploaded_by = ANY($5::uuid[]))
              AND ($3::uuid IS NULL OR project_id = $3)
              AND ($4::uuid[] IS NULL OR project_id = ANY($4::uuid[]))`;
  // No `WHERE tenant_id` — RLS applies it.
  const k = keyset(page, 'documents.created_at', 'id', 'timestamptz', true, params.length + 1);
  const rows = await tx.query<Row>(
    `SELECT ${COLUMNS}
       FROM workflow.documents
      WHERE ${where}
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${params.length + k.params.length + 1}`,
    [...params, ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.created_at, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter('documents.created_at', 'id', 'timestamptz', true, first === undefined ? undefined : { key: first.created_at, id: first.id }, params.length + 1);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM workflow.documents WHERE ${where}`,
    [...params, ...before.params],
  );
  return {
    items: paged.items.map(toRecord),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

export interface DocumentSummary {
  readonly total: number;
  readonly byFolder: readonly { readonly folder: string; readonly count: number }[];
}

/** Over the whole vault (or the whole of one project's), ignoring the folder and search — the folder stats name every folder, not just the ones on this page. */
export async function documentSummary(
  tx: TxLike,
  projectId: string | undefined,
  /** The caller's project scope (ADR-0018): `null` reaches every project. */
  scope: readonly string[] | null,
): Promise<DocumentSummary> {
  const rows = await tx.query<{ folder: string; count: number }>(
    `SELECT entity_type AS folder, count(*)::int AS count
       FROM workflow.documents
      WHERE ($1::uuid IS NULL OR project_id = $1)
        AND ($2::uuid[] IS NULL OR project_id = ANY($2::uuid[]))
      GROUP BY entity_type
      ORDER BY count(*) DESC`,
    [projectId === undefined || projectId === '' ? null : projectId, scope === null ? null : [...scope]],
  );
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  return { total, byFolder: rows.map((r) => ({ folder: r.folder, count: r.count })) };
}

/** How long an upload form stays usable. */
export const UPLOAD_TTL_SECONDS = 5 * 60;
/** How long a download link stays usable. */
export const DOWNLOAD_TTL_SECONDS = 2 * 60;

export interface StartUploadInputLike {
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/**
 * An upload form for one new object.
 *
 * The key is this tenant's prefix and a fresh id; the caller names neither.
 * The form accepts only the declared content type and at most the declared
 * size, and storage enforces both before a byte is kept. Nothing is written to
 * the database: the document exists once `registerDocument` has read what was
 * stored.
 *
 * The form puts the bytes under a STAGING key (RPT-C-31), the one answered here: the form stays valid for its minutes after
 * registration, and pointed at the document's own key it could replace bytes already checked and hashed.
 */
export function startUpload(
  store: ObjectStore,
  ctx: TenantContext,
  input: StartUploadInputLike,
): { objectKey: string; url: string; fields: Readonly<Record<string, string>>; expiresAt: string } {
  assertAcceptable(input.contentType, input.sizeBytes, input.fileName);
  const key = stagingKey({ tenantId: ctx.tenantId, id: randomUUID() });
  const post = store.presignPost({
    key,
    contentType: input.contentType,
    maxBytes: input.sizeBytes,
    ttlSeconds: UPLOAD_TTL_SECONDS,
  });
  return { objectKey: key, ...post };
}

export interface RegisterDocumentInputLike {
  /** The key `startUpload` issued: the staging key its form put the bytes under. */
  readonly objectKey: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fileName: string;
  /**
   * Stamped by the caller that knows — the composition root, through the route (O-08). `null` is its decision: on no project.
   * Only a caller that decided nothing (`undefined`) has a project record's own id taken for it.
   */
  readonly projectId?: string | null | undefined;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * The document a key is the stored file of, when it is one under this tenant's prefix: what a registration answers as the
 * document's `objectKey`. Never a key a registration takes (only a staged one is, `idFromKey`); read so a retry that posts
 * it back is told the file is registered, not that the key is another tenant's.
 */
function documentIdOfKey(tenantId: TenantId, key: string): string | undefined {
  return new RegExp(`^tenants/${tenantId}/documents/(${UUID})$`).exec(key)?.[1];
}

/** The upload a staged key is of, when it is one under this tenant's staging prefix (`stagingKey`); otherwise nothing. */
export function stagedDocumentId(tenantId: TenantId, key: string): string | undefined {
  return new RegExp(`^tenants/${tenantId}/uploads/(${UUID})$`).exec(key)?.[1];
}

/**
 * A registration this route refuses, before `registerDocument` reads it (its body, its project) or inside it, lets the bytes
 * its upload staged go (RPT-C-31). The composition root's `letGoStagedUploadOnRefusal`, mounted around this route and the
 * checks before it from the upload grant on, does the same after any of their refusals, so a refusal here is let go twice,
 * the second time a key already gone. An upload never registered at all is the gap (docs/BACKLOG.md 34). Only a key under
 * this tenant's staging prefix is ever let go; anything else a body names is left as it is. The tenant is asked for only when
 * the body names a staged key. A delete that fails leaves the bytes, never the refusal unsaid: the caller is answered either
 * way.
 */
export async function discardStagedUpload(store: ObjectStore, tenantOf: () => TenantId, body: unknown): Promise<void> {
  const key = typeof body === 'object' && body !== null ? (body as { objectKey?: unknown }).objectKey : undefined;
  if (typeof key !== 'string' || !key.includes('/uploads/') || stagedDocumentId(tenantOf(), key) === undefined) return;
  await letGo(store, key);
}

/**
 * An object let go after a refusal, or a staged copy after its document is kept: best effort. A storage that fails to delete
 * (or is not configured, and throws as it is asked) leaves the bytes behind, never the refusal unsaid nor a kept document
 * unrecorded; what is left is a stray object under the tenant's prefix, not a wrong answer.
 */
async function letGo(store: ObjectStore, key: string): Promise<void> {
  try {
    await store.delete(key);
  } catch {
    // left behind; the answer stands
  }
}

/**
 * The upload id a staged key names, when the key is under this tenant's staging prefix; otherwise a refusal. Object storage
 * is outside Postgres, so this prefix is the only thing that stops one tenant registering — and then downloading — another's
 * object.
 */
function idFromKey(tenantId: TenantId, key: string): string {
  const id = stagedDocumentId(tenantId, key);
  if (id === undefined) throw new VaultError("refusing an object key outside this tenant's prefix");
  return id;
}

/**
 * Register a stored document.
 *
 * **Nothing about the file is taken from the caller.** The size and stored
 * type come from storage; the checksum is the sha256 of the stored bytes; the
 * first bytes must carry the signature of that type (`matchesSignature`). A
 * mismatch — a renamed `.exe` stored as `application/pdf` — deletes the object
 * and refuses, so a refused file does not stay in the bucket.
 *
 * The object key's tenant prefix is checked before storage is touched, and the
 * table's CHECK constraint re-derives the same string, so the key and the row
 * cannot disagree about whose it is.
 */
export async function registerDocument(
  tx: TxLike,
  ctx: TenantContext,
  store: ObjectStore,
  input: RegisterDocumentInputLike,
  /**
   * Whether `entityType` is a kind of record the vault files on and `entityId` one of them (CF-MNY-09): the records are
   * other services', so the composition root answers. A file registered against nothing, or a typo, was kept under a folder
   * named by the raw text.
   */
  isRecord: (entityType: string, entityId: string) => Promise<boolean>,
): Promise<DocumentRecord> {
  // a registered document's own key posted again (a retry with what the registration answered): that file is registered,
  // and its bytes are not touched; any other key outside the staged prefix is refused as one no upload form gave
  const own = documentIdOfKey(ctx.tenantId, input.objectKey);
  if (own !== undefined && (await tx.query<{ id: string }>(`SELECT id FROM workflow.documents WHERE id = $1`, [own]))[0] !== undefined) {
    throw new VaultError('That file is already registered.');
  }
  const id = idFromKey(ctx.tenantId, input.objectKey);
  // the bytes the form put down, and the document's own key, which no upload form ever names (RPT-C-31)
  const staged = input.objectKey;
  const key = objectKey({ tenantId: ctx.tenantId, id });

  // a key already registered is that document's, and its bytes are never touched from here: every refusal below lets the
  // object under the key go, so a re-post of a registered document's key (a retry, a double submit, or a login that may
  // upload but not delete, naming a key it was shown) would erase the registered file. Refused first, before any of them.
  // Locked on the key's row so two registrations of one fresh key cannot both pass this
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`workflow.documents:key:${ctx.tenantId}:${id}`]);
  const registered = await tx.query<{ id: string }>(`SELECT id FROM workflow.documents WHERE id = $1`, [id]);
  if (registered[0] !== undefined) throw new VaultError('That file is already registered.');

  // attached to a record there is, or not kept: refused before the bytes are read, and the staged bytes let go (CF-MNY-09)
  if (!(await isRecord(input.entityType, input.entityId))) {
    await letGo(store, staged);
    throw new VaultError('A file is attached to a record: choose what it is attached to, and which one, from the lists.');
  }

  const stored = await store.head(staged);
  if (stored === null) throw new VaultError('nothing is stored under that key: upload the file first');

  // The staged bytes are copied to the document's key as they are read, and the checksum is the hash of what was stored
  // there (`putStream`), so the record describes the stored file by construction, whatever is posted to the form after. The
  // first bytes are kept as they pass, for the type's signature. A refusal lets both copies go.
  let checksum: string;
  let sizeBytes: number;
  try {
    assertAcceptable(stored.contentType, stored.sizeBytes, input.fileName);
    let head: Uint8Array = new Uint8Array(0);
    const source = await store.read(staged);
    async function* passing(): AsyncIterable<Uint8Array> {
      for await (const chunk of source) {
        if (head.length < SIGNATURE_BYTES) head = concat(head, chunk.subarray(0, SIGNATURE_BYTES - head.length));
        yield chunk;
      }
    }
    const put = await store.putStream(key, passing(), stored.contentType);
    if (!matchesSignature(stored.contentType, head)) {
      // "This file is not a PDF.": what the upload form says before a byte is sent, said again for a caller that skipped it
      const type = vaultFileType(stored.contentType);
      throw new VaultError(type === undefined ? notTakenSentence(input.fileName) : notThisTypeSentence(type));
    }
    checksum = put.sha256;
    sizeBytes = put.sizeBytes;
  } catch (error) {
    if (error instanceof VaultError) {
      await letGo(store, key);
      await letGo(store, staged);
    }
    throw error;
  }
  // checked and kept: the staged copy is no longer anything
  await letGo(store, staged);

  // what the caller decided, `null` included (0105, O-08): the route passes the composition root's answer in
  const projectId = input.projectId !== undefined ? input.projectId : input.entityType === 'project' ? input.entityId : null;
  // the same file twice on the same project is one document (O-12): same name, same bytes. Asked under a lock on that
  // file, so two registrations of it at once cannot both find nothing; the copy just stored is let go, as a refused file is
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`workflow.documents:${ctx.tenantId}:${projectId ?? ''}:${checksum}`]);
  const twin = await tx.query<{ file_name: string; day: string }>(
    `SELECT file_name, ((created_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS day
       FROM workflow.documents
      WHERE project_id IS NOT DISTINCT FROM $1::uuid AND file_name = $2 AND checksum = $3
      ORDER BY created_at
      LIMIT 1`,
    [projectId, input.fileName, checksum],
  );
  if (twin[0] !== undefined) {
    await letGo(store, key);
    // the upload form's own words (`documents/actions.ts`), said again for a caller that skipped its check
    throw new VaultError(`This file is already in the vault as ${twin[0].file_name}, uploaded ${twin[0].day}.`);
  }

  try {
    await tx.query(
      `INSERT INTO workflow.documents
         (tenant_id, id, entity_type, entity_id, file_name, content_type,
          size_bytes, checksum, object_key, uploaded_by, project_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        ctx.tenantId,
        id,
        input.entityType,
        input.entityId,
        input.fileName,
        stored.contentType,
        sizeBytes,
        checksum,
        key,
        ctx.principal.id,
        projectId,
      ],
    );
  } catch (error) {
    // no row holds the copy just stored, so it is let go, as a refused file's is; the staged one already is (RPT-C-31)
    await letGo(store, key);
    throw error;
  }

  const rows = await tx.query<Row>(`SELECT ${COLUMNS} FROM workflow.documents WHERE id = $1`, [id]);
  return toRecord(rows[0]!);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * A download link for one registered document. RLS finds the row, so another
 * tenant's id is "no such document", and `assertMaySign` checks the tenant
 * again before anything is signed: a signed URL is a bearer credential that
 * no later check can take back.
 */
export async function downloadLink(
  tx: TxLike,
  ctx: TenantContext,
  store: ObjectStore,
  id: string,
): Promise<{ url: string; expiresAt: string }> {
  const [row] = await tx.query<Row & { tenant_id: string }>(
    `SELECT ${COLUMNS}, tenant_id FROM workflow.documents WHERE id = $1`,
    [id],
  );
  if (row === undefined) throw new DocumentNotFound(`no such document: ${id}`);
  const record = toRecord(row);
  assertMaySign({
    ref: { ...record, tenantId: row.tenant_id as TenantId },
    ttlSeconds: Math.min(DOWNLOAD_TTL_SECONDS, MAX_SIGNED_URL_TTL_SECONDS),
    callerTenantId: ctx.tenantId,
  });
  return store.presignGet({
    key: record.objectKey,
    ttlSeconds: DOWNLOAD_TTL_SECONDS,
    fileName: record.fileName,
    contentType: record.contentType,
  });
}

/**
 * Delete a document: its row and the file it stored (CF-MNY-04). The row went and the object stayed, so a deleted
 * signed contract was still in the bucket under its key, outside every screen and every retention rule.
 *
 * The row first, inside the request's transaction, then the object: a store that fails throws, and the transaction
 * rolls the row back, so a document is never listed without its file. The one order that can leave a gap, the object
 * deleted and the commit then failing, leaves a row whose download answers not found, which says what happened rather
 * than serving a file nobody can see. The trail's row is written after this, in the same transaction (RPT-E-3), and is one
 * more step whose failure leaves that gap.
 */
/** The project a document is on and what it is filed against, or null for a document on no project or none at all. */
export async function documentFiledOn(tx: TxLike, id: string): Promise<{ projectId: string; entityId: string } | null> {
  const rows = await tx.query<{ project_id: string | null; entity_id: string }>(
    `SELECT project_id::text, entity_id FROM workflow.documents WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  return row === undefined || row.project_id === null ? null : { projectId: row.project_id, entityId: row.entity_id };
}

export async function deleteDocument(tx: TxLike, storage: ObjectStore, id: string): Promise<void> {
  const rows = await tx.query<{ object_key: string }>(
    `DELETE FROM workflow.documents WHERE id = $1 RETURNING object_key`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw new DocumentNotFound(`no such document: ${id}`);
  await storage.delete(row.object_key);
}

export { VaultError };
