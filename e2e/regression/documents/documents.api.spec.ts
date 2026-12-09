import { test, expect } from '../support/fixtures';
import { sha256 } from '../support/files';
import { bug } from '../support/known-bugs';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  PROVISION,
  WF,
  asApi,
  docById,
  docTenant,
  docsNamed,
  expectApiNotThrottled,
  makeProject,
  pdf,
  postToStorage,
  startUpload,
  storage,
  testAddress,
  uploadDoc,
  userOf,
} from './_helpers';

/**
 * T-DOC-029, -030: the two ways a key issued for one upload can be used again (RPT-C-30, RPT-C-31).
 *
 * Plan deviations written once:
 * - **The victim is the test's own file**, uploaded for the purpose, so the destroyed bytes of T-DOC-029 are not another
 *   test's fixture. The attack is the plan's: re-registering that file's `objectKey` with a name that fails validation.
 * - **The fixed branch of T-DOC-029 names the status** that the vault's own refusals carry (409 CONFLICT, `VaultError`).
 *   Which refusal a fix of RPT-C-30 gives is the fix's to choose, so that status is inferred. T-DOC-030's fixed branch says
 *   nothing about the second storage POST (a fix that stages uploads lets storage accept it): it asserts what is served.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = docTenant('api', ['admin', 'site']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** The bytes a signed download link serves for a document, and the status of that GET. */
async function downloaded(who: ReturnType<typeof asApi>, id: string): Promise<{ status: number; sha: string | null }> {
  const link = await who.get<{ url: string }>(`${WF}/documents/${id}/download`);
  expect(link.status).toBe(200);
  const res = await fetch(link.body.url);
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, sha: res.status === 200 ? sha256(bytes) : null };
}

test('T-DOC-029 · Registering another document\'s key destroys nothing', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  await expectApiNotThrottled();
  const site = asApi(userOf(t, 'site'));
  // the per-test address is believed by the API: a refused call is charged to its own sign-in bucket (brief rule 11)
  await expectOwnBucket(testAddress());
  const prj = await makeProject(t, testId);
  const bytes = pdf(40_000, testId);
  const victim = await uploadDoc(site, { fileName: `Victim ${testId}.pdf`, bytes, entityType: 'project', entityId: prj.id });
  expect(await downloaded(site, victim.id)).toEqual({ status: 200, sha: sha256(bytes) });
  const attack = await site.post<{ code?: string; message?: string }>(`${WF}/documents`, {
    objectKey: victim.objectKey,
    entityType: 'project',
    entityId: prj.id,
    fileName: 'a\nb.pdf',
  });
  // the row is never touched by the attack, and no row is made under the attacking name
  expect(await docById(t, victim.id)).toMatchObject({ checksum: sha256(bytes), objectKey: victim.objectKey });
  expect(await docsNamed(t, 'a\nb.pdf')).toEqual([]);
  const after = await downloaded(site, victim.id);
  await bug('RPT-C-30', {
    symptom: async () => {
      expect(attack.status).toBe(409);
      expect(attack.body).toMatchObject({ code: 'CONFLICT', message: 'a file name must not contain a line break' });
      // the validation failure reached `store.delete(key)`: the bytes are gone, the row and its checksum remain
      expect(await storage.head(victim.objectKey)).toBeNull();
      expect(after).toEqual({ status: 404, sha: null });
    },
    fixed: async () => {
      // a key already registered is refused before storage is touched (`registerDocument`, 067e5740)
      expect(attack.status).toBe(409);
      expect(attack.body).toMatchObject({ code: 'CONFLICT', message: 'That file is already registered.' });
      expect(await storage.head(victim.objectKey)).toEqual({ size: bytes.length, contentType: 'application/pdf' });
      expect(after).toEqual({ status: 200, sha: sha256(bytes) });
    },
  });
});

test('T-DOC-030 · The presigned upload cannot replace verified bytes', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  await expectApiNotThrottled();
  const site = asApi(userOf(t, 'site'));
  const prj = await makeProject(t, testId);
  const x = pdf(50_000, `${testId}:X`);
  const y = pdf(30_000, `${testId}:Y`);
  expect(sha256(x)).not.toBe(sha256(y));
  // 1. start an upload, post X, register
  const upload = await startUpload(site, { fileName: `Replaced ${testId}.pdf`, sizeBytes: x.length });
  const first = await postToStorage(upload, x, `Replaced ${testId}.pdf`);
  expect(first.status).toBe(204);
  const registered = await site.post<{ id: string; checksum: string }>(`${WF}/documents`, {
    objectKey: upload.objectKey,
    entityType: 'project',
    entityId: prj.id,
    fileName: `Replaced ${testId}.pdf`,
  });
  expect(registered.status).toBe(201);
  expect(registered.body.checksum).toBe(sha256(x));
  // 2. within the form's five minutes, post Y with the same fields
  const second = await postToStorage(upload, y, `Replaced ${testId}.pdf`);
  // 3. download
  const served = await downloaded(site, registered.body.id);
  expect((await docById(t, registered.body.id))?.checksum).toBe(sha256(x));
  await bug('RPT-C-31', {
    symptom: async () => {
      expect(second.status).toBe(204);
      expect(served).toEqual({ status: 200, sha: sha256(y) });
    },
    fixed: async () => {
      // however a fix gets there (refusing the second POST, or staging uploads and copying on registration so that storage may
      // accept Y), the document serves X and its checksum still describes it
      expect(served).toEqual({ status: 200, sha: sha256(x) });
      expect((await docById(t, registered.body.id))?.checksum).toBe(sha256(x));
    },
  });
});
