import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { captureDownload, sha256 } from '../support/files';
import { isOpen } from '../support/known-bugs';
import { ORIGIN } from '../support/env';
import { anonContext } from '../auth/_helpers';
import { putCookie } from '../security/_helpers-c';
import { makeVendor } from '../orders/_helpers';
import {
  PROVISION,
  VAULT,
  WF,
  asApi,
  bugOnPage,
  bulkDelete,
  choose,
  deleterOf,
  docById,
  expectPageRefused,
  docsOf,
  tile,
  docTenant,
  docsNamed,
  expectNotThrottled,
  makeProject,
  open,
  openUpload,
  pdf,
  pressUpload,
  projectVault,
  rowOf,
  storage,
  successOf,
  uploadDoc,
  uploadForm,
  userOf,
} from './_helpers';

/**
 * T-DOC-007…011: downloading a file: the signed link, the bytes, the name, its life, its refusals.
 *
 * Plan deviations written once:
 * - **T-DOC-007's deleting login.** The plan names admin. No default role holds `delete_document` (CF-MNY-04), so a fix would
 *   refuse admin; the delete is made by a login holding a custom role that carries the grant (`deleterOf`), which works
 *   today and after the fix.
 * - **The link's `Location`** is minted by a request of its own that does not follow the redirect (`maxRedirects: 0`), from the
 *   same signed-in page, because a click that downloads gives the test the file but not the redirect. It is a second link for
 *   the same document, minted the same way the click's was, and is used for the lifetime and the after-delete checks.
 * - **"The object stays"** is claimed by CF-MNY-04 (Expected: the stored object is removed too) and by RPT-E-6; T-DOC-007
 *   asserts that it stays, and that the captured link still serves, only while both are open.
 * - **T-DOC-010's 409.** "409 for any other refusal code" cannot be reached by the two addresses the plan lists; it is
 *   observed with a session nobody holds, which the API refuses and the route turns into 409. (Until RPT-B-2 it was a credential
 *   nobody holds, 403 TENANT_NOT_RESOLVED, CF-RG-47: a browser can no longer hold one.)
 */

test.describe.configure({ mode: 'default' });

const tenantOf = docTenant('download', ['admin', 'site', 'proc', 'accountant']);
const otherTenant = docTenant('download-other', ['admin', 'site']);

test.beforeAll(async () => {
  // two tenants are provisioned in this hook, each of which may wait out the platform's provisioning ceiling
  test.setTimeout(PROVISION * 2);
  await tenantOf();
  await otherTenant();
});

const HINDI = 'GFC-A-101 रेखाचित्र ₹ rev 2.pdf';

/** A link on the storage origin, minted for one click of the file name, and the request that got it. */
async function mint(page: import('@playwright/test').Page, id: string): Promise<{ status: number; location: string; headers: Record<string, string> }> {
  const res = await page.request.get(`/documents/${id}/download`, { maxRedirects: 0 });
  return { status: res.status(), location: res.headers()['location'] ?? '', headers: res.headers() };
}

test('T-DOC-007 · Flow: upload → list → download → identical bytes → delete → gone from the list and from storage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const name = `Handover checklist ${testId}.pdf`;
  const bytes = pdf(60_000, testId);
  const site = await asUser(userOf(t, 'site'));
  await openUpload(site, projectVault(prj.id));
  await choose(site, name, bytes);
  await pressUpload(site);
  await expect(successOf(uploadForm(site))).toHaveText(`${name} stored and registered.`);
  const stored = (await docsNamed(t, name))[0];
  expect(stored?.checksum).toBe(sha256(bytes));
  // a file on a real vendor, so the vault has two folders and the folder tiles are drawn
  const vendor = await makeVendor(t, testId, 'Kaveri Buildcon Pvt Ltd');
  // on no project: filed by a login that sees every project (a scoped login is refused it, ADR-0018)
  await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: 'Kaveri rate note.pdf', bytes: pdf(10_000, `${testId}:v`), entityType: 'vendor', entityId: vendor.id });
  // the list, then the download by a click on the name
  const admin = await asUser(userOf(t, 'admin'));
  await open(admin, `${VAULT}?q=${encodeURIComponent(testId)}`);
  const row = rowOf(admin, name);
  await expect(row).toHaveCount(1);
  const link = await mint(admin, stored?.id ?? '');
  expect(link.status).toBe(303);
  const file = await captureDownload(admin, () => row.getByRole('link', { name, exact: true }).click());
  expect(file.suggestedName).toBe(name);
  expect(file.sha256).toBe(sha256(bytes));
  expect(file.sha256).toBe(stored?.checksum);
  // delete it, as a login that may
  const deleter = await asUser(await deleterOf(t));
  await open(deleter, `${VAULT}?q=${encodeURIComponent(testId)}`);
  const projectFiles = async (): Promise<number> => (await docsOf(t)).filter((d) => d.entityType === 'project').length;
  const projectsBefore = await projectFiles();
  await expect(tile(deleter, 'Projects').locator('.v')).toHaveText(String(projectsBefore));
  await bulkDelete(deleter, [name]);
  await expectNotThrottled(deleter);
  expect(await docsNamed(t, name)).toEqual([]);
  expect(await projectFiles()).toBe(projectsBefore - 1);
  for (const reloaded of [false, true]) {
    if (reloaded) await deleter.reload();
    // the search finds nothing, and the vault is not empty (the vendor's file is there)
    await expect(rowOf(deleter, name)).toHaveCount(0);
    await expect(deleter.locator('main .empty .es-h')).toHaveText('No document matches this filter');
    await expect(deleter.locator('main .empty p')).toHaveText(`Search ${testId}. Widen it, or drop one.`);
    // and gone from the folder tile
    // (a folder with no file left has no tile)
    if (projectsBefore === 1) await expect(tile(deleter, 'Projects')).toHaveCount(0);
    else await expect(tile(deleter, 'Projects').locator('.v')).toHaveText(String(projectsBefore - 1));
  }
  // the captured link, within its two minutes
  const again = await fetch(link.location);
  // the object stays only while both claims on it are open
  const stays = async (): Promise<void> => {
    if (isOpen('CF-MNY-04') && isOpen('RPT-E-6')) {
      expect(again.status).toBe(200);
      expect(sha256(Buffer.from(await again.arrayBuffer()))).toBe(sha256(bytes));
      expect((await storage.head(stored?.objectKey ?? ''))?.size).toBe(bytes.length);
    } else {
      expect(again.status).toBe(404);
      expect(await storage.head(stored?.objectKey ?? '')).toBeNull();
    }
  };
  await bugOnPage(admin, ['CF-MNY-04', 'RPT-E-6'], { symptom: stays, fixed: stays });
});

test('T-DOC-008 · Download keeps a Hindi and ₹ file name, the type and the bytes', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const bytes = pdf(70_000, testId);
  const doc = await uploadDoc(asApi(userOf(t, 'site')), { fileName: HINDI, bytes, entityType: 'project', entityId: prj.id });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, projectVault(prj.id));
  const file = await captureDownload(page, () => rowOf(page, HINDI).getByRole('link', { name: HINDI, exact: true }).click());
  expect(file.suggestedName).toBe(HINDI);
  expect(file.sha256).toBe(sha256(bytes));
  const link = await mint(page, doc.id);
  expect(link.status).toBe(303);
  expect(link.headers['cache-control']).toBe('no-store');
  const served = await fetch(link.location);
  expect(served.status).toBe(200);
  expect(served.headers.get('content-type')).toBe('application/pdf');
  const disposition = served.headers.get('content-disposition') ?? '';
  expect(disposition).toMatch(/^attachment;/);
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1] ?? '';
  expect(decodeURIComponent(encoded)).toBe(HINDI);
  expect(sha256(Buffer.from(await served.arrayBuffer()))).toBe((await docById(t, doc.id))?.checksum);
  await expectNotThrottled(page);
});

test('T-DOC-009 · The presigned link dies after two minutes', async ({ asUser, testId }) => {
  // the plan's budget: a 130 s wait for the 2-minute link to die, plus the setup
  test.setTimeout(180_000);
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const doc = await uploadDoc(asApi(userOf(t, 'site')), { fileName: `Expiry ${testId}.pdf`, bytes: pdf(30_000, testId), entityType: 'project', entityId: prj.id });
  const page = await asUser(userOf(t, 'admin'));
  await open(page, projectVault(prj.id));
  const link = await mint(page, doc.id);
  expect(link.status).toBe(303);
  expect(new URL(link.location).searchParams.get('X-Amz-Expires')).toBe('120');
  // alive at first
  const early = await fetch(link.location);
  expect(early.status).toBe(200);
  await early.arrayBuffer();
  await new Promise((r) => setTimeout(r, 130_000));
  const late = await fetch(link.location);
  const text = await late.text();
  expect(late.status).toBe(403);
  // MinIO's error body also carries per-request elements (Key, Resource, RequestId, HostId), so the two elements that name the
  // refusal are asserted exactly, not the whole body
  expect(text).toContain('<Code>AccessDenied</Code>');
  expect(text).toContain('<Message>Request has expired</Message>');
  await expectNotThrottled(page);
});

test('T-DOC-010 · Download refusals are in-app pages with honest statuses', { tag: ['@bug'] }, async ({ asUser, browser, testId }) => {
  const t = await tenantOf();
  const other = await otherTenant();
  const prj = await makeProject(other, testId);
  const foreign = await uploadDoc(asApi(userOf(other, 'site')), { fileName: `Foreign ${testId}.pdf`, bytes: pdf(20_000, testId), entityType: 'project', entityId: prj.id });
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  const unknown = randomUUID();
  for (const [what, id] of [
    ['an id nobody holds', unknown],
    ["another tenant's id", foreign.id],
  ] as const) {
    const res = await page.goto(`/documents/${id}/download`);
    await expectNotThrottled(page);
    expect(res?.status(), what).toBe(404);
    await bugOnPage(page, 'CF-MNY-12', {
      symptom: async () => {
        expect(res?.headers()['content-type'], what).toBe('text/plain; charset=utf-8');
        expect(await res?.text(), what).toBe('No such document.');
      },
      fixed: async () => {
        // the fix's shape is left open: an HTML page in the app's frame that draws the not-found state or a refusal in `main` (exactly
        // one), with a link back to the vault inside `main`; its wording is not pinned
        expect(res?.headers()['content-type'], what).toMatch(/^text\/html/);
        await expectPageRefused(page, what);
        await expect(page.locator('main a[href="/documents"]').first(), what).toBeVisible();
      },
    });
  }
  // CF-MNY-12: asked from a project's documents, the same refusal comes back to that project's vault (`vaultOf` reads the Referer),
  // with its own way back, not to the firm's. The project's page draws the not-found state without `notFound()`, so its status is
  // not pinned here: the page says the document could not be found, and where to go
  const mine = await makeProject(t, testId);
  await open(page, projectVault(mine.id));
  const fromProject = await page.goto(`/documents/${unknown}/download`, { referer: `${ORIGIN.web}${projectVault(mine.id)}` });
  await expectNotThrottled(page);
  await bugOnPage(page, 'CF-MNY-12', {
    symptom: async () => {
      expect(fromProject?.headers()['content-type'], 'from a project').toBe('text/plain; charset=utf-8');
      expect(await fromProject?.text(), 'from a project').toBe('No such document.');
    },
    fixed: async () => {
      expect(fromProject?.headers()['content-type'], 'from a project').toMatch(/^text\/html/);
      await expect(page, 'from a project: that project’s vault, not the firm’s').toHaveURL(`${ORIGIN.web}${projectVault(mine.id)}?missing=${unknown}`);
      await expectPageRefused(page, 'from a project');
      await expect(page.locator('main .empty b.es-h'), 'from a project').toHaveText('This document could not be found');
      const back = page.locator('main').getByRole('link', { name: `Back to ${mine.code}’s documents` });
      await expect(back, 'the way back is that project’s documents').toBeVisible();
      await expect(back).toHaveAttribute('href', projectVault(mine.id));
    },
  });
  // a session the API cannot resolve: it used to be refused and the route said 409 (the symptom); the fixed route reads it as a
  // caller who is nobody and answers 303 to /sign-in. Since sessions (RPT-B-2) nobody holds any other kind of credential: a
  // browser holds a session, or a session gone
  const { context: ghost, page: ghostPage } = await anonContext(browser, 'web');
  await putCookie(ghost, 'web', `ses_${'A'.repeat(43)}`);
  const refused = await ghostPage.request.get(`/documents/${unknown}/download`, { maxRedirects: 0 });
  await bugOnPage(page, 'CF-MNY-12', {
    symptom: async () => {
      expect(refused.status()).toBe(409);
    },
    fixed: async () => {
      // CF-MNY-12: a session nobody holds is refused by the API as AUTH_INVALID (`session.ts`), which the route reads as "identifies
      // nobody" and answers with a 303 to /sign-in, never the 409 of before, bare text or document bytes. (The API's own 403/401
      // for such a credential is CF-RG-47's, asserted there.)
      expect(refused.status()).toBe(303);
      expect(new URL(refused.headers()['location'] ?? '', 'http://app.invalid').pathname).toBe('/sign-in');
      expect(refused.headers()['cache-control']).toBe('no-store');
      expect((await refused.body()).length, 'a redirect carries no bytes').toBe(0);
    },
  });
});

test('T-DOC-011 · Another tenant\'s document cannot be downloaded', async ({ testId }) => {
  const t = await tenantOf();
  const other = await otherTenant();
  const prj = await makeProject(other, testId);
  const foreign = await uploadDoc(asApi(userOf(other, 'site')), { fileName: `Theirs ${testId}.pdf`, bytes: pdf(20_000, testId), entityType: 'project', entityId: prj.id });
  const res = await asApi(userOf(t, 'admin')).get<Record<string, unknown>>(`${WF}/documents/${foreign.id}/download`);
  expect(res.status).toBe(404);
  expect(res.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such document.' });
  expect(res.body['url']).toBeUndefined();
  // the owner can: the refusal is about the tenant, not the document
  const own = await asApi(userOf(other, 'admin')).get<{ url?: string }>(`${WF}/documents/${foreign.id}/download`);
  expect(own.status).toBe(200);
  expect(own.body.url).toContain(foreign.objectKey);
});

