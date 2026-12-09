import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { DEMO, ORIGIN, sessionCookie } from './routes.js';

/**
 * File storage end to end, against the stack's MinIO: the bytes go from the
 * browser to the storage origin, the API registers what was stored, and a
 * download comes back from storage as the same bytes. Then the refusals: a
 * renamed executable, and a file larger than its form allows.
 */
const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';

/**
 * Every test here files as the second tenant's administrator, so the first
 * tenant's shape — which most suites read — is not touched. On the seed only
 * the first tenant's administrator holds `upload_document` (the vault's Upload
 * is drawn only for it, `scripts/seed-demo.mjs`), and no role holds
 * `delete_document` (CF-MNY-04, 29bbec49), so the describe below lends both to
 * the second's role for its length, once, and puts the grants back. Without
 * the delete, each clean-up that had a file to remove was refused, unread:
 * twelve uploads (from 2026-11-05) and two filed controls were left in the
 * gate's database by 2026-11-28.
 */
const UPLOADER = DEMO.adminB;
// `e2e/routes.ts` falls back to the first tenant's administrator when the seed made one tenant, and a lend to that role
// would change the first tenant after all
if (UPLOADER === DEMO.admin) throw new Error('the seed made one tenant: these tests file on the second, and lend to its role');
const asUploader = { authorization: `Bearer ${UPLOADER}`, 'content-type': 'application/json' };

async function signIn(context: BrowserContext, who: string): Promise<void> {
  await context.addCookies([await sessionCookie('web', who)]);
}

type Role = { key: string; modules: string[]; actions: string[] };

async function adminGrants(): Promise<Role> {
  const res = await fetch(`${API}/api/v1/identity/roles`, { headers: asUploader });
  const role = ((await res.json()) as { items: Role[] }).items.find((r) => r.key === 'admin');
  if (role === undefined) throw new Error('the second tenant has no admin role');
  return role;
}

async function setAdminGrants(role: Role): Promise<void> {
  const current = await fetch(`${API}/api/v1/identity/roles`, { headers: asUploader });
  const found = ((await current.json()) as { items: { key: string; grantsVersion: number }[] }).items.find((r) => r.key === 'admin');
  if (found === undefined) throw new Error('the second tenant has no admin role');
  const res = await fetch(`${API}/api/v1/identity/roles/admin/grants`, {
    method: 'PUT',
    headers: asUploader,
    body: JSON.stringify({ modules: role.modules, actions: role.actions, expectedGrantsVersion: found.grantsVersion }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function seededProject(headers: Record<string, string>): Promise<{ id: string; code: string }> {
  const res = await fetch(`${API}/api/v1/projects`, { headers });
  const body = (await res.json()) as { items: { id: string; code: string }[] };
  const first = body.items[0];
  if (first === undefined) throw new Error('no seeded project — run the seed first');
  return first;
}

/** A small real PDF, different on every run so a stale object cannot pass for it. */
function pdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

type Upload = { objectKey: string; url: string; fields: Record<string, string> };

async function startUpload(fileName: string, contentType: string, sizeBytes: number): Promise<Upload> {
  const res = await fetch(`${API}/api/v1/workflow/documents/uploads`, {
    method: 'POST',
    headers: asUploader,
    body: JSON.stringify({ fileName, contentType, sizeBytes }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as Upload;
}

async function postToStorage(upload: Upload, bytes: Buffer, contentType: string, override: Record<string, string> = {}): Promise<Response> {
  const body = new FormData();
  for (const [name, value] of Object.entries({ ...upload.fields, ...override })) body.append(name, value);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: contentType }), 'file');
  return fetch(upload.url, { method: 'POST', body });
}

/**
 * The record the refused uploads are filed on: a real vendor of the second tenant's, since a registration naming a record that
 * is not one is refused before its bytes are read (RPT-C-31), and the refusals below are about the bytes. Read once.
 */
let vendor: Promise<string> | undefined;
function seededVendor(): Promise<string> {
  vendor ??= (async () => {
    const res = await fetch(`${API}/api/v1/purchase-orders/vendors`, { headers: asUploader });
    expect(res.status, await res.clone().text()).toBe(200);
    const first = ((await res.json()) as { items: { id: string }[] }).items[0];
    if (first === undefined) throw new Error('no seeded vendor — run the seed first');
    return first.id;
  })();
  return vendor;
}

/** The vault's documents by that file name, as the second tenant's administrator reads them: a refusal leaves none. */
async function documentsNamed(fileName: string): Promise<{ id: string; fileName: string }[]> {
  const res = await fetch(`${API}/api/v1/workflow/documents?q=${encodeURIComponent(fileName)}`, { headers: asUploader });
  expect(res.status, await res.clone().text()).toBe(200);
  // only the id and the name: the list item carries the uploader, sizes and dates too, which the tests compare nothing on
  return ((await res.json()) as { items: { id: string; fileName: string }[] }).items
    .filter((d) => d.fileName === fileName)
    .map((d) => ({ id: d.id, fileName: d.fileName }));
}

/**
 * The rows a clean-up removes: those the search for `q` finds that `mine` claims. Soft throughout, the list's answer
 * included, so a clean-up in a `finally` never replaces the failure that brought it there.
 */
async function leftOver(q: string, mine: (fileName: string) => boolean): Promise<{ id: string; fileName: string }[]> {
  const res = await fetch(`${API}/api/v1/workflow/documents?q=${encodeURIComponent(q)}`, { headers: asUploader });
  expect.soft(res.status, `list ${q}: ${await res.clone().text()}`).toBe(200);
  if (res.status !== 200) return [];
  return ((await res.json()) as { items: { id: string; fileName: string }[] }).items
    .filter((d) => mine(d.fileName))
    .map((d) => ({ id: d.id, fileName: d.fileName }));
}

/**
 * Each row deleted as the lent role with its answer read, then the search read again. A refused delete leaves the file
 * behind, as the browser test's did unread from 2026-11-05 (above); rows past the search's first page show on the second
 * read.
 */
async function cleanUp(q: string, mine: (fileName: string) => boolean): Promise<void> {
  for (const doc of await leftOver(q, mine)) {
    const res = await fetch(`${API}/api/v1/workflow/documents/${doc.id}`, { method: 'DELETE', headers: asUploader });
    expect.soft(res.status, `delete ${doc.fileName}: ${await res.clone().text()}`).toBe(204);
  }
  expect.soft(await leftOver(q, mine), `left after the clean-up of ${q}`).toEqual([]);
}

/** Whatever a test filed under that name goes, whichever step failed: the vendor is a seeded record other suites read. */
async function removeDocumentsNamed(fileName: string): Promise<void> {
  await cleanUp(fileName, (f) => f === fileName);
}

async function register(objectKey: string, fileName: string): Promise<Response> {
  return fetch(`${API}/api/v1/workflow/documents`, {
    method: 'POST',
    headers: asUploader,
    body: JSON.stringify({ objectKey, entityType: 'vendor', entityId: await seededVendor(), fileName }),
  });
}

test.describe('file storage', () => {
  // In order, on one worker: the lend below is one change to one role, and the project's `fullyParallel` would otherwise
  // run these tests side by side, each lending and putting back under the others (`expectedGrantsVersion` refuses the
  // second write, or one test's put-back takes the grant from another mid-test).
  test.describe.configure({ mode: 'default', timeout: 120_000 });

  let found: Role | undefined;
  test.beforeAll(async () => {
    const start = await adminGrants();
    // No role is given `delete_document`, by default or by the seed (CF-MNY-04), so a role holding it here holds a lend a
    // run that died left (the gate's database outlives a run). Refused and named, rather than read as the role found and
    // put back that way for good.
    expect(
      start.actions,
      "the second tenant's administrator holds delete_document: a lend left by a run that died. As seeded it holds " +
        'neither delete_document nor upload_document: take both off it (Settings > Roles) and run again',
    ).not.toContain('delete_document');
    found = start;
    await setAdminGrants({ ...start, actions: [...new Set([...start.actions, 'upload_document', 'delete_document'])] });
  });
  test.afterAll(async () => {
    if (found === undefined) return;
    await setAdminGrants(found);
    // read back: the role as it was found, not only a 200
    const back = await adminGrants();
    const sorted = (r: Role) => ({ modules: [...r.modules].sort(), actions: [...r.actions].sort() });
    expect(sorted(back), "the second tenant's administrator role, put back").toEqual(sorted(found));
  });

  test('a PDF uploaded in the browser is stored, registered, and downloads as the same bytes', async ({ page, context }) => {
    try {
      await uploadInTheBrowser(page, context);
    } finally {
      // leave the vault as found, whichever step failed: other suites count it
      await cleanUp('e2e-upload-', (f) => f.startsWith('e2e-upload-'));
    }
  });

  async function uploadInTheBrowser(page: Page, context: BrowserContext): Promise<void> {
    await signIn(context, UPLOADER);
    const project = await seededProject(asUploader);
    const name = `e2e-upload-${String(Date.now())}.pdf`;
    const bytes = pdf(name);

    await page.goto(`${ORIGIN.web}/projects/${project.id}/documents?new=1#register`, { waitUntil: 'networkidle' });
    // exact: holding the lent `delete_document`, a list with rows carries its closed delete question, "Delete these 0 files?"
    await page.getByLabel('File', { exact: true }).setInputFiles({ name, mimeType: 'application/pdf', buffer: bytes });
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await expect(page.getByText(`${name} stored and registered.`)).toBeVisible();

    await page.goto(`${ORIGIN.web}/projects/${project.id}/documents?q=${encodeURIComponent(name)}`, { waitUntil: 'networkidle' });
    // the list's own link: the applied-filter chip names the file too
    const link = page.locator('.docs').getByRole('link', { name, exact: true });
    const href = await link.getAttribute('href');
    expect(href).toMatch(/^\/documents\/[0-9a-f-]{36}\/download$/);

    // the app answers with a redirect to storage, never with the bytes itself
    const hop = await page.request.get(`${ORIGIN.web}${href ?? ''}`, { maxRedirects: 0 });
    expect(hop.status()).toBe(303);
    const location = hop.headers()['location'] ?? '';
    expect(new URL(location).origin).not.toBe(new URL(ORIGIN.web).origin);
    expect(location).toContain('X-Amz-Signature=');

    const file = await page.request.get(location);
    expect(file.status()).toBe(200);
    expect(Buffer.compare(await file.body(), bytes)).toBe(0);
    expect(file.headers()['content-disposition']).toMatch(/^attachment;/);
    expect(file.headers()['content-type']).toBe('application/pdf');

  }

  test('a PDF registered on a vendor is found by its name, and goes when deleted', async () => {
    // the control for the refusals below: the read they rely on finds a row when there is one
    const name = `e2e-filed-${String(Date.now())}.pdf`;
    const bytes = pdf(name);
    try {
      const upload = await startUpload(name, 'application/pdf', bytes.length);
      expect((await postToStorage(upload, bytes, 'application/pdf')).status).toBe(204);
      const filed = await register(upload.objectKey, name);
      expect(filed.status, await filed.clone().text()).toBe(201);
      const id = ((await filed.json()) as { id: string }).id;
      expect(await documentsNamed(name)).toEqual([{ id, fileName: name }]);
    } finally {
      await removeDocumentsNamed(name);
    }
    expect(await documentsNamed(name)).toEqual([]);
  });

  test('a renamed executable claiming to be a PDF is refused, and its object is gone', async () => {
    const exe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), Buffer.alloc(120, 0x41)]);
    const name = `e2e-refused-${String(Date.now())}.pdf`;
    try {
    const upload = await startUpload(name, 'application/pdf', exe.length);
    // storage takes it: the policy pins the declared type, and the bytes are only read at registration
    expect((await postToStorage(upload, exe, 'application/pdf')).status).toBe(204);

    const refused = await register(upload.objectKey, name);
    expect(refused.status).toBe(409);
    // in the upload form's words, said again by the vault for a caller that skipped the form (O-10)
    expect(((await refused.json()) as { message: string }).message).toBe('This file is not a PDF.');

    // the refusal deleted it: a second registration finds nothing under the key
    const again = await register(upload.objectKey, name);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toMatch(/nothing is stored under that key/);
    // and no row: nothing is filed on the vendor
    expect(await documentsNamed(name)).toEqual([]);
    } finally {
      await removeDocumentsNamed(name);
    }
  });

  test('a file larger than its form allows is refused by storage itself', async () => {
    const declared = pdf('declared small');
    const name = `e2e-too-large-${String(Date.now())}.pdf`;
    try {
    const upload = await startUpload(name, 'application/pdf', declared.length);
    const bigger = Buffer.concat([declared, Buffer.from('one byte too many')]);
    const res = await postToStorage(upload, bigger, 'application/pdf');
    // the POST policy's content-length-range, answered by storage, not by the API
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/EntityTooLarge|content-length-range|too large/i);

    const nothing = await register(upload.objectKey, name);
    expect(nothing.status).toBe(409);
    expect(((await nothing.json()) as { message: string }).message).toMatch(/nothing is stored/);
    expect(await documentsNamed(name)).toEqual([]);
    } finally {
      await removeDocumentsNamed(name);
    }
  });

  test('a form for one type does not take another', async () => {
    const upload = await startUpload('photo.png', 'image/png', 64);
    // the form's own Content-Type field changed: the policy pins it, so storage refuses the signature
    const res = await postToStorage(upload, pdf('a pdf posing as the png'), 'application/pdf', { 'Content-Type': 'application/pdf' });
    expect(res.status).toBe(403);
  });
});
