import { createHash, createHmac } from 'node:crypto';
import { expect, type Dialog, type Locator, type Page } from '@playwright/test';
import { expectStatus, type Api } from '../support/api';
import { db, grantsVersion, type Row } from '../support/db';
import { sha256 } from '../support/files';
import { elementHydrated, formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { PROVISION_WAIT_MS, inviteStaff, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import {
  asApi,
  chip,
  chooseFilter,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  goesTo,
  makeProject,
  open,
  pagerLine,
  principalId,
  testAddress,
  userOf,
} from '../orders/_helpers';
import { actionPosts, bugOnPage, bypassRequired, expectServerRefusal, expectUnreachable, holdActions, refusalOf, successOf, wide } from '../stock/_helpers';

/**
 * Module-local helpers for T-DOC: the document vault (`/documents`, Project › Documents, the Drawings File column).
 *
 * **Plan deviations written once, here.**
 *
 * - **Dependencies.** This module imports `testAddress`, `asApi`, `makeProject`, `open` and the page helpers from
 *   `orders/_helpers.ts`, and `actionPosts`, `bugOnPage`, `refusalOf`, `successOf` and friends from `stock/_helpers.ts` (both
 *   committed). The specs also import `makeVendor`, `raise` and `L2` (a vendor and a draft order to attach files to) from
 *   `orders/_helpers.ts`, and `expectOwnBucket` from `security/_helpers-b.ts`.
 * - **Tenants.** The vault's sub line, folder tiles and pager count the whole tenant, so a spec runs in a tenant of its own,
 *   provisioned once per worker (`docTenant`), in order on that worker (`mode: 'default'`); no test here takes a `freshTenant`.
 *   Where a count is tenant-wide it is read from the database or the API at assertion time (the plan's "n = COUNT(workflow.documents)"),
 *   or the tenant holds only what its seed made, so a literal is exact.
 * - **Who deletes.** No default role holds `delete_document` (CF-MNY-04), so a delete that a fix of CF-MNY-04 allows is made by a
 *   login holding a custom role that carries the grant (`deleterOf`); the plan names admin, which the fix refuses. Where CF-MNY-04's
 *   fix adds a confirmation, `bulkDelete` accepts it; the confirmation's shape (an in-page dialog, an inline button or a native
 *   confirm) and wording are inferred.
 * - **Records.** A file is registered against a real record: a project, or a vendor or order made through the API
 *   (`CF-MNY-09`: a raw id for a record that does not exist registers anyway).
 * - **Fixture files.** FX-DOC's three PDFs are synthetic (`pdf()`): a `%PDF-` header, a seed line and filler, 40 to 120 KB,
 *   different bytes per name. They are uploaded through the API's three steps, as `site` (a role that holds `upload_document`).
 * - **Setup roles.** Uploads are made by `site` or `accountant`; projects and vendors by `admin` (`makeVendor`); orders are raised
 *   by `proc`; the deleter's custom role is made by `admin`; drawings by `engineer`. Nothing goes through a role a fix of RPT-B-1
 *   would refuse.
 * - **Storage.** `storage.head(key)` and `storage.list(prefix)` read MinIO read-only, with SigV4 headers signed here (no helper
 *   exists in `support/`). The credentials are compose's own, overridable with `E2E_MINIO_*`.
 * - **Pager text.** The plan writes "Ranges and count correct"; the vault pager prints `Total <n> documents · <per page> per page · <from>–<to>`
 *   and, under a filter, `filtered from <total>`.
 * - **Crash page.** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2.
 * - **Dates are IST.** The expected day is built from `created_at AT TIME ZONE 'Asia/Kolkata'`, never from the text of the column.
 */

export {
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  chip,
  chooseFilter,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  expectServerRefusal,
  expectUnreachable,
  goesTo,
  holdActions,
  makeProject,
  open,
  pagerLine,
  principalId,
  refusalOf,
  successOf,
  testAddress,
  userOf,
  wide,
};

type TenantId = { readonly id: string };

export const WF = '/api/v1/workflow';
/**
 * A `beforeAll` that provisions an own tenant: the platform's worst-case wait for the provisioning ceiling
 * (`PROVISION_WAIT_MS`) plus a minute for the invites and the seed that follows. A hook that provisions or seeds more says so.
 */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

// ------------------------------------------------------------- projects --

/** A project on site with a literal code (the plan's `KOR-01`, `KOR-02`), for a tenant of the test's own. */
export async function literalProject(tenant: Tenant, code: string, name: string, client: string): Promise<{ id: string; code: string; name: string }> {
  const admin = asApi(userOf(tenant, 'admin'));
  const made = expectStatus(await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: client, originalValue: '1200000000' }), 201, `create project ${code}`);
  for (const state of ['won', 'in_progress']) expectStatus(await admin.post(`/api/v1/projects/${made.id}/state`, { state }), 200, `move ${code} to ${state}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  return { id: made.id, code, name };
}

// -------------------------------------------------------------- tenants --

/** A spec's own tenant, provisioned once per worker; `seed` runs once on it. */
export function docTenant(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`documents ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

// ---------------------------------------------------------------- files --

/**
 * A synthetic PDF of exactly `size` bytes: `%PDF-1.4`, a line naming the seed (so two seeds never share a checksum), then
 * filler, then `%%EOF`.
 */
export function pdf(size: number, seed: string): Buffer {
  const head = Buffer.from(`%PDF-1.4\n% synthetic regression file: ${seed}\n`, 'utf8');
  const tail = Buffer.from('\n%%EOF\n', 'utf8');
  if (size < head.length + tail.length) throw new Error(`a PDF of ${String(size)} bytes cannot hold its header`);
  const body = Buffer.alloc(size - head.length - tail.length, 0x20);
  // a readable pattern every 64 bytes, so the filler is not one repeated byte
  for (let i = 0; i < body.length; i += 64) body.write(`obj ${String(i)}`, i, 'latin1');
  return Buffer.concat([head, body, tail]);
}

/** `MZ` and the DOS stub's first bytes: what a renamed executable begins with. */
export function exeBytes(size = 2048): Buffer {
  const out = Buffer.alloc(size, 0x00);
  out.write('MZ\x90\x00\x03\x00\x00\x00', 0, 'latin1');
  return out;
}

export { sha256 };

export interface Fixture {
  readonly name: string;
  readonly bytes: Buffer;
}

/** FX-DOC's three files. */
export const AGREEMENT = 'Agreement signed.pdf';
export const GFC = 'GFC-A-101 rev 2.pdf';
export const RCP = 'RCP ceiling.pdf';
export function fixtureFiles(tag: string): Fixture[] {
  return [
    { name: AGREEMENT, bytes: pdf(40_000, `${tag}:agreement`) },
    { name: GFC, bytes: pdf(120_000, `${tag}:gfc`) },
    { name: RCP, bytes: pdf(80_000, `${tag}:rcp`) },
  ];
}

// -------------------------------------------------------------- storage --

const MINIO = {
  endpoint: process.env['E2E_MINIO_URL'] ?? `http://localhost:${process.env['MINIO_PORT'] ?? '9000'}`,
  bucket: process.env['E2E_MINIO_BUCKET'] ?? 'cog-local',
  region: 'us-east-1',
  user: process.env['E2E_MINIO_USER'] ?? 'cog',
  password: process.env['E2E_MINIO_PASSWORD'] ?? 'cog_local_dev',
};

const hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();
const enc = (value: string, slash: boolean): string => {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-._~]/.test(ch) || (ch === '/' && !slash) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
};

/** A read-only, header-signed (SigV4) request to the bucket. */
async function signed(method: 'GET' | 'HEAD', path: string, query: Record<string, string> = {}): Promise<Response> {
  const url = new URL(`${MINIO.endpoint}/${enc(MINIO.bucket, false)}${path === '' ? '' : `/${enc(path, false)}`}`);
  const now = new Date();
  const amz = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const scope = `${amz.slice(0, 8)}/${MINIO.region}/s3/aws4_request`;
  const payload = hex('');
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payload, 'x-amz-date': amz };
  const names = Object.keys(headers).sort();
  const q = Object.entries(query)
    .map(([k, v]) => [enc(k, true), enc(v, true)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [method, url.pathname, q, names.map((n) => `${n}:${headers[n] ?? ''}\n`).join(''), names.join(';'), payload].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${MINIO.password}`, amz.slice(0, 8)), MINIO.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  const { host: _host, ...sent } = headers;
  url.search = q;
  return fetch(url, {
    method,
    headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${MINIO.user}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
  });
}

export const storage = {
  /** The stored object's size and type, or null when nothing is stored under the key. */
  async head(key: string): Promise<{ size: number; contentType: string } | null> {
    const res = await signed('HEAD', key);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`storage answered ${String(res.status)} to a HEAD of ${key}`);
    return { size: Number(res.headers.get('content-length')), contentType: res.headers.get('content-type') ?? '' };
  },
  /** Every key under a prefix (one page of up to 1000, which no tenant here exceeds). */
  async list(prefix: string): Promise<string[]> {
    const res = await signed('GET', '', { 'list-type': '2', prefix });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`storage answered ${String(res.status)} to a list: ${text.slice(0, 200)}`);
    return [...text.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? '');
  },
};

/**
 * The prefix every object of a tenant lives under: its documents (`documents/<uuid>`) and the uploads staged before they are registered
 * (`uploads/<uuid>`, RPT-C-31), so that "nothing is left in storage" looks at both.
 */
export const prefixOf = (tenant: TenantId): string => `tenants/${tenant.id}/`;

// ------------------------------------------------------- the three steps --

export interface Upload {
  readonly objectKey: string;
  readonly url: string;
  readonly fields: Record<string, string>;
}

export async function startUpload(as: Api, file: { fileName: string; contentType?: string; sizeBytes: number }): Promise<Upload> {
  return expectStatus(
    await as.post<Upload>(`${WF}/documents/uploads`, { fileName: file.fileName, contentType: file.contentType ?? 'application/pdf', sizeBytes: file.sizeBytes }),
    201,
    `start the upload of ${file.fileName}`,
  );
}

/** The browser's step: a multipart POST of the fields, then the file, to the storage origin. */
export async function postToStorage(upload: Upload, bytes: Buffer, fileName = 'file'): Promise<Response> {
  const body = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) body.append(name, value);
  body.append('file', new Blob([new Uint8Array(bytes)]), fileName);
  return fetch(upload.url, { method: 'POST', body });
}

export interface DocWire {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly checksum: string;
  readonly objectKey: string;
  readonly projectId: string | null;
}

export interface UploadOptions {
  readonly fileName: string;
  readonly bytes: Buffer;
  readonly contentType?: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly projectId?: string | null;
}

/** Start, store and register: the three steps, as the role given. */
export async function uploadDoc(as: Api, o: UploadOptions): Promise<DocWire> {
  const contentType = o.contentType ?? 'application/pdf';
  const upload = await startUpload(as, { fileName: o.fileName, contentType, sizeBytes: o.bytes.length });
  const stored = await postToStorage(upload, o.bytes, o.fileName);
  if (stored.status < 200 || stored.status >= 300) throw new Error(`storage answered ${String(stored.status)} to the file ${o.fileName}`);
  return expectStatus(
    await as.post<DocWire>(`${WF}/documents`, {
      objectKey: upload.objectKey,
      entityType: o.entityType,
      entityId: o.entityId,
      fileName: o.fileName,
      ...(o.projectId === undefined ? {} : { projectId: o.projectId }),
    }),
    201,
    `register ${o.fileName}`,
  );
}

/** FX-DOC: the three files, against a project, uploaded by `site`. */
export async function seedFixture(tenant: Tenant, projectId: string, tag: string): Promise<Record<string, DocWire>> {
  const site = asApi(userOf(tenant, 'site'));
  const out: Record<string, DocWire> = {};
  for (const f of fixtureFiles(tag)) {
    out[f.name] = await uploadDoc(site, { fileName: f.name, bytes: f.bytes, entityType: 'project', entityId: projectId });
  }
  return out;
}

// -------------------------------------------------------------------- DB --

export interface DocDb {
  readonly id: string;
  readonly fileName: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly projectId: string | null;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly checksum: string;
  readonly objectKey: string;
  readonly uploadedBy: string;
}

const toDoc = (r: Row): DocDb => ({
  id: String(r['id']),
  fileName: String(r['file_name']),
  entityType: String(r['entity_type']),
  entityId: String(r['entity_id']),
  projectId: r['project_id'] === null ? null : String(r['project_id']),
  contentType: String(r['content_type']),
  sizeBytes: Number(r['size_bytes']),
  checksum: String(r['checksum']),
  objectKey: String(r['object_key']),
  uploadedBy: String(r['uploaded_by']),
});

const DOC_COLUMNS = `id::text AS id, file_name, entity_type, entity_id, project_id::text AS project_id, content_type, size_bytes::text AS size_bytes, checksum, object_key, uploaded_by::text AS uploaded_by`;

/** Every document the tenant holds, oldest first. */
export async function docsOf(tenant: TenantId): Promise<DocDb[]> {
  return (await db.many(`SELECT ${DOC_COLUMNS} FROM workflow.documents WHERE tenant_id = $1 ORDER BY created_at, id`, [tenant.id])).map(toDoc);
}

export async function docsNamed(tenant: TenantId, fileName: string): Promise<DocDb[]> {
  return (await db.many(`SELECT ${DOC_COLUMNS} FROM workflow.documents WHERE tenant_id = $1 AND file_name = $2 ORDER BY created_at, id`, [tenant.id, fileName])).map(toDoc);
}

export async function docById(tenant: TenantId, id: string): Promise<DocDb | undefined> {
  const r = await db.maybe(`SELECT ${DOC_COLUMNS} FROM workflow.documents WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]);
  return r === undefined ? undefined : toDoc(r);
}

export async function docCount(tenant: TenantId): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.documents WHERE tenant_id = $1`, [tenant.id]));
}

/** The IST calendar day a document was created on. */
export async function istDay(tenant: TenantId, id: string): Promise<string> {
  return String(await db.value(`SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') FROM workflow.documents WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
}

/** The UTC calendar day a document was created on (what the list prints today, O-14). */
export async function utcDay(tenant: TenantId, id: string): Promise<string> {
  return String(await db.value(`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM workflow.documents WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
}

export async function savedViewsOf(tenant: TenantId, listKey: string): Promise<Array<{ name: string; criteria: unknown }>> {
  const rows = await db.many(`SELECT name, criteria FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = $2 ORDER BY created_at`, [tenant.id, listKey]);
  return rows.map((r) => ({ name: String(r['name']), criteria: r['criteria'] }));
}

// ------------------------------------------------------------- the pages --

export const VAULT = '/documents';
export const projectVault = (projectId: string): string => `/projects/${projectId}/documents`;
export const drawingsOf = (projectId: string): string => `/projects/${projectId}/drawings`;

/** The page's title (`h1.pt`; on the vault it is the views menu's opener). */
export const h1 = (page: Page): Locator => page.locator('main header.pgh h1.pt');
export const subLine = (page: Page): Locator => page.locator('main header.pgh p.ps');

/** The vault's rows. */
export const rows = (page: Page): Locator => page.locator('main ul.docs > li');

/** One row by its exact file name. */
export function rowOf(page: Page, fileName: string): Locator {
  return rows(page).filter({ has: page.getByRole('link', { name: fileName, exact: true }) });
}

/** The file names listed, in order. */
export async function listedNames(page: Page): Promise<string[]> {
  await expect(rows(page).first().or(page.locator('main .empty'))).toBeVisible();
  return (await rows(page).locator('b a').allTextContents()).map((s) => s.trim());
}

/** The row's detail line: `<type> · <size> bytes · <entity type> <id8>[ · <project code>]`. */
export const detailOf = (row: Locator): Locator => row.locator('small');

/** A folder stat tile by its label. */
export function tile(page: Page, label: string): Locator {
  return page.locator('main .stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

/** The file input and form of the Upload section. */
export const uploadForm = (page: Page): Locator => page.locator('#register form');
export const fileInput = (page: Page): Locator => uploadForm(page).locator('input[type="file"]');

export async function openUpload(page: Page, path: string): Promise<void> {
  await open(page, `${path}${path.includes('?') ? '&' : '?'}new=1`);
  await expect(uploadForm(page)).toBeVisible();
  await formHydrated(uploadForm(page).getByRole('button', { name: 'Upload', exact: true }));
}

/** Choose a file in the Upload form. */
export async function choose(page: Page, name: string, buffer: Buffer, mimeType = 'application/pdf'): Promise<void> {
  await fileInput(page).setInputFiles({ name, mimeType, buffer });
}

/** Press Upload. It does not wait: the caller waits for the notice it expects (a success, or the refusal or crash page). */
export async function pressUpload(page: Page): Promise<void> {
  const form = uploadForm(page);
  await form.getByRole('button', { name: 'Upload', exact: true }).click();
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

// -------------------------------------------------------- deleting, bulk --

const deleters = new Map<string, Promise<string>>();

/**
 * A login holding a custom role that carries `delete_document`: no default role does (CF-MNY-04), so a delete that a fix of
 * CF-MNY-04 allows is made by this one, and the setup never goes through a role the fix would refuse.
 */
export function deleterOf(tenant: Tenant): Promise<string> {
  let made = deleters.get(tenant.id);
  if (made === undefined) {
    made = (async () => {
      const admin = asApi(userOf(tenant, 'admin'));
      expectStatus(await admin.post('/api/v1/identity/roles', { key: 'doc_deleter', label: 'Document deleter' }), 201, 'create the doc_deleter role');
      expectStatus(await admin.put('/api/v1/identity/roles/doc_deleter/grants', { modules: ['documents'], actions: ['delete_document', 'see_all_projects'], expectedGrantsVersion: await grantsVersion(tenant.id, 'doc_deleter') }), 200, 'grant delete_document');
      return inviteStaff(admin, `deleter.${tenant.slug}@regress.example`, ['doc_deleter'], `deleter ${tenant.slug}`);
    })();
    deleters.set(tenant.id, made);
  }
  return made;
}

/** The row's checkbox, once the list is React's. */
export async function tick(page: Page, fileName: string): Promise<void> {
  const box = page.getByRole('checkbox', { name: `Select ${fileName}`, exact: true });
  await elementHydrated(box);
  await box.check();
}

export const bulkBar = (page: Page, selected: number): Locator => page.getByRole('region', { name: `${String(selected)} selected` });

/**
 * Tick the files and press the bulk bar's Delete. Where CF-MNY-04 is fixed, Delete asks first, and the confirmation is
 * accepted whichever shape it takes: an in-page dialog, an inline confirm button in the bar, or a native `confirm()`. Those
 * shapes and their wording are inferred. Returns whether any confirmation was drawn.
 */
export async function bulkDelete(page: Page, names: readonly string[]): Promise<{ asked: boolean }> {
  for (const name of names) await tick(page, name);
  const bar = bulkBar(page, names.length);
  await expect(bar).toBeVisible();
  let native = false;
  const onDialog = (d: Dialog): void => {
    native = true;
    void d.accept();
  };
  page.on('dialog', onDialog);
  try {
    let finished = false;
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined).then(() => {
      finished = true;
    });
    await bar.getByRole('button', { name: 'Delete', exact: true }).click();
    const inPage = page.getByRole('dialog').or(page.getByRole('alertdialog'));
    const inline = bar.getByRole('button', { name: /^(confirm|yes)/i });
    const drawn = async (): Promise<boolean> => native || (await inPage.count()) > 0 || (await inline.count()) > 0;
    let asked = false;
    if (!isOpen('CF-MNY-04')) {
      // the fix asks first: wait until it has, or until the delete was sent without asking
      await expect.poll(async () => finished || (await drawn())).toBe(true);
      if (!finished) {
        if ((await inPage.count()) > 0) {
          asked = true;
          await inPage.getByRole('button', { name: /^(delete|confirm|yes)/i }).first().click();
        } else if ((await inline.count()) > 0) {
          asked = true;
          await inline.first().click();
        }
      }
    }
    await answered;
    return { asked: asked || (await drawn()) };
  } finally {
    page.off('dialog', onDialog);
  }
}

// ------------------------------------------------------- search, views --

const searchBox = (page: Page): Locator => page.getByRole('searchbox', { name: 'Search documents' });

/** Type in the search box and press Enter: a GET of the form, so a navigation. */
export async function searchFor(page: Page, text: string): Promise<void> {
  const box = searchBox(page);
  await box.fill(text);
  await goesTo(page, () => box.press('Enter'));
}

export const viewsMenu = (page: Page): Locator => page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
const viewsWrap = (page: Page): Locator => page.locator('main header.pgh details.views-wrap');

export async function openViewsMenu(page: Page): Promise<void> {
  if ((await viewsWrap(page).getAttribute('open')) === null) await viewsWrap(page).locator('> summary').click();
  await expect(viewsMenu(page)).toBeVisible();
}

/** Save what the address now shows as a view, from the title menu's "New view". */
export async function saveCurrentAsView(page: Page, name: string): Promise<void> {
  await openViewsMenu(page);
  const details = viewsMenu(page).locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  const form = viewsMenu(page).locator('form.views-form');
  await expect(form).toBeVisible();
  await elementHydrated(form);
  await form.locator('input[name="name"]').fill(name);
  await form.getByRole('button', { name: 'Save the view' }).click();
}

// ----------------------------------------------------------- refused pages --

/**
 * A page refused to a login: the app's frame stands, it is not Next's error page, and the page is the not-found state OR a
 * refusal alert, exactly one (the fix chooses which); none of `hidden` is on it.
 */
export async function expectPageRefused(page: Page, who: string, hidden: readonly string[] = []): Promise<void> {
  await expect(page.locator('header.topbar'), who).toBeVisible();
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), who).toHaveCount(0);
  const notFound = page.locator('main .empty b.es-h').filter({ hasText: /could not be found$/ });
  const alert = page.locator('main [role="alert"]');
  await expect
    .poll(async () => Number((await notFound.count()) > 0) + Number((await alert.count()) > 0), { message: `${who}: the page is the not-found state or a refusal alert, exactly one` })
    .toBe(1);
  for (const name of hidden) await expect(page.getByText(name), `${who}: ${name}`).toHaveCount(0);
}

// ------------------------------------------------------------ list sizes --

export interface DetailSpec {
  /** The row's detail line. */
  readonly detail: Locator;
  readonly type: string;
  readonly bytes: number;
  /** What follows the size: `<entity type> <id8>[ · <project code>]`. */
  readonly tail: string;
  /** An exact size text the log itself gives (O-12's "20 MB" for 20,971,529 bytes): the test's own arithmetic is checked against it. */
  readonly pin?: string;
}


/**
 * A file's size as the design writes it (`packages/design-system/src/bytes.ts`, written out here and not imported, so the test
 * does not share the product's oracle): bytes under 1 KB, else KB, MB or GB (1024-based), with one decimal truncated, not
 * rounded, and a ".0" dropped. 20,971,529 bytes is "20 MB", 1,500 bytes is "1.4 KB".
 */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} bytes`;
  const unit = bytes < 1024 ** 2 ? 1024 : bytes < 1024 ** 3 ? 1024 ** 2 : 1024 ** 3;
  const label = unit === 1024 ? 'KB' : unit === 1024 ** 2 ? 'MB' : 'GB';
  const whole = Math.floor(bytes / unit);
  const tenth = Math.floor(((bytes % unit) * 10) / unit);
  return `${String(whole)}${tenth === 0 ? '' : `.${String(tenth)}`} ${label}`;
}

/**
 * The detail lines of rows, with their size part pinned through O-12: today `<n> bytes`; once fixed, exactly `sizeText(bytes)`
 * (a file under 1 KB keeps its bytes), and the whole line is compared. A `pin` the log gives is checked against that arithmetic.
 */
export async function expectDetails(page: Page, specs: readonly DetailSpec[]): Promise<void> {
  await bugOnPage(page, 'O-12', {
    symptom: async () => {
      for (const s of specs) await expect(s.detail).toHaveText(`${s.type} · ${String(s.bytes)} bytes · ${s.tail}`);
    },
    fixed: async () => {
      for (const s of specs) {
        const size = sizeText(s.bytes);
        if (s.pin !== undefined) expect(size, `the log's own example for ${String(s.bytes)} bytes`).toBe(s.pin);
        await expect(s.detail).toHaveText(`${s.type} · ${size} · ${s.tail}`);
      }
    },
  });
}

// ------------------------------------------------- file types the vault refuses --

/**
 * Where the browser posts the bytes: the storage origin and bucket the helpers read (`MINIO`), the same ones compose
 * publishes.
 */
export const isStorage = (url: URL): boolean => url.origin === new URL(MINIO.endpoint).origin && url.pathname.startsWith(`/${MINIO.bucket}`);

/** A DWG's first bytes: `AC1032` (AutoCAD 2018), then filler. A fix of O-10 that accepts DWG must check this signature. */
export function dwgBytes(seed: string, size = 20_000): Buffer {
  const head = Buffer.from(`AC1032\0\0\0\0\0\0${seed}`, 'latin1');
  return Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]);
}

/**
 * An XLSX's first bytes: a ZIP (`PK\x03\x04`). This is a MINIMAL zip with one stored entry (`[Content_Types].xml`), which is
 * enough for a signature check; it is not a workbook a spreadsheet program, or a fix that parses the file, would open.
 */
export function xlsxBytes(): Buffer {
  const name = Buffer.from('[Content_Types].xml', 'latin1');
  const data = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', 'latin1');
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const entry = Buffer.concat([local, name, data]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const directory = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(entry.length, 16);
  return Buffer.concat([entry, directory, end]);
}

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
