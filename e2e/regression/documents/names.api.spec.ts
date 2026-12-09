import { test, expect } from '../support/fixtures';
import { sha256 } from '../support/files';
import { WF, asApi, docById, docTenant, docsNamed, makeProject, pdf, postToStorage, startUpload, uploadDoc, userOf } from './_helpers';

/**
 * T-DOC-054: what the vault does with a file's name, end to end (coverage audit G9). The name is the caller's text and only
 * ever metadata: the object key is the server's (`tenants/<tenant>/documents/<id>`), and the name reaches a response header
 * only through `contentDisposition` (`packages/service-kit/src/storage.ts`), which folds it to printable ASCII for `filename`
 * and percent-encodes it whole for `filename*`. So a name shaped like a path is stored as typed and changes nothing about
 * where the bytes go, and the 300-character limit holds at both steps.
 *
 * What this does not pin (`coverage-gaps.md`, G9; `docs/BACKLOG.md` 36): a tab, an escape, a text-direction override or a name
 * of spaces are stored as typed today, which is not a behaviour to call right; and a name holding `/../` is stored but
 * cannot be downloaded from the local storage, whose request check answers `XMinioInvalidResourceName` to the signed link's
 * `response-content-disposition` (measured 2026-11-27; S3's answer is not measured).
 */

const tenantOf = docTenant('names', ['site']);

/** The file the download link serves, and the header it names it with. */
async function served(site: ReturnType<typeof asApi>, id: string): Promise<{ status: number; disposition: string; sha: string }> {
  const link = await site.get<{ url: string }>(`${WF}/documents/${id}/download`);
  expect(link.status, 'the download link').toBe(200);
  const res = await fetch(link.body.url);
  return { status: res.status, disposition: res.headers.get('content-disposition') ?? '', sha: sha256(Buffer.from(await res.arrayBuffer())) };
}

test('T-DOC-054 · A file name is metadata only: a path is stored as typed and changes no key, and 300 characters is the limit at both steps', async ({ testId }) => {
  const t = await tenantOf();
  const site = asApi(userOf(t, 'site'));
  const prj = await makeProject(t, testId);
  const key = new RegExp(`^tenants/${t.id}/documents/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);

  // names shaped like paths: stored as typed, the key the server's own, and the file served under a header that cannot be
  // split or read as a path. Each with the plain `filename` it must be served under: a quote and a backslash folded to `_`,
  // a forward slash left (a browser saving the file folds it), and `filename*` the name percent-encoded whole (RFC 6266)
  const PATHS: ReadonlyArray<readonly [string, string]> = [
    [`../${testId} plan.pdf`, `../${testId} plan.pdf`],
    [`site/drawings/${testId} plan.pdf`, `site/drawings/${testId} plan.pdf`],
    [`C:\\Windows\\${testId} "quoted".pdf`, `C:_Windows_${testId} _quoted_.pdf`],
  ];
  for (const [name, plain] of PATHS) {
    const bytes = pdf(20_000, `${testId}:${name}`);
    const doc = await uploadDoc(site, { fileName: name, bytes, entityType: 'project', entityId: prj.id });
    const row = await docById(t, doc.id);
    expect(row?.fileName, name).toBe(name);
    expect(row?.objectKey, `${name}: the key`).toMatch(key);
    const file = await served(site, doc.id);
    expect({ status: file.status, sha: file.sha }, name).toEqual({ status: 200, sha: sha256(bytes) });
    expect(file.disposition, name).toBe(`attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  }

  // 300 characters is kept, at the start of the upload and at its registration
  const longest = `${testId} `.padEnd(296, 'x') + '.pdf';
  expect(longest).toHaveLength(300);
  const kept = await uploadDoc(site, { fileName: longest, bytes: pdf(20_000, `${testId}:300`), entityType: 'project', entityId: prj.id });
  expect((await docById(t, kept.id))?.fileName).toBe(longest);

  // 301 is refused naming the field: when the upload is asked for, and when a stored file is registered under it
  const tooLong = `${longest.slice(0, -4)}y.pdf`;
  expect(tooLong).toHaveLength(301);
  const refusedStart = await site.post<{ code?: string; details?: { path: string }[] }>(`${WF}/documents/uploads`, { fileName: tooLong, contentType: 'application/pdf', sizeBytes: 20_000 });
  expect(refusedStart.status, 'start').toBe(400);
  expect(refusedStart.body).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'fileName' }] });
  const bytes = pdf(20_000, `${testId}:301`);
  const upload = await startUpload(site, { fileName: `${testId} short.pdf`, sizeBytes: bytes.length });
  expect((await postToStorage(upload, bytes)).status).toBeLessThan(300);
  const refusedRegister = await site.post<{ code?: string; details?: { path: string }[] }>(`${WF}/documents`, { objectKey: upload.objectKey, entityType: 'project', entityId: prj.id, fileName: tooLong });
  expect(refusedRegister.status, 'register').toBe(400);
  expect(refusedRegister.body).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'fileName' }] });
  expect(await docsNamed(t, tooLong), 'nothing stored under 301 characters').toEqual([]);
});
