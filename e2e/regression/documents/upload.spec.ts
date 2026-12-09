import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { sha256 } from '../support/files';
import { isOpen } from '../support/known-bugs';
import { L2, makeVendor, raise } from '../orders/_helpers';
import {
  PROVISION,
  VAULT,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  choose,
  docCount,
  docTenant,
  docsNamed,
  docsOf,
  dwgBytes,
  expectCrashPage,
  expectDetails,
  expectServerRefusal,
  holdActions,
  isStorage,
  xlsxBytes,
  detailOf,
  rowOf,
  expectNotThrottled,
  expectUnreachable,
  exeBytes,
  fileInput,
  makeProject,
  openUpload,
  padTo,
  pdf,
  prefixOf,
  pressUpload,
  projectVault,
  uploadDoc,
  refusalOf,
  seedFixture,
  storage,
  successOf,
  uploadForm,
  userOf,
} from './_helpers';

/**
 * T-DOC-006, 012…028: uploading through the Upload form, firm-level and from a project.
 *
 * Plan deviations written once:
 * - **Own project per test.** Each test makes a project of its own (`makeProject`, by admin) so the rows it looks for are its
 *   own; the tenant is the spec's, provisioned once per worker and run in order.
 * - **Big files** (T-DOC-020, -021) are written to the test's output folder and chosen by path, so Playwright streams them
 *   instead of sending 70 MB through the protocol.
 * - **T-DOC-028** refuses the upload with the vault's register-time refusal (an EXE named `.pdf`, a `VaultError`), not with the
 *   plan's DWG: a DWG is refused only while O-10 is open. CF-PO-12 is about a SERVER refusal losing what was typed, so a
 *   browser-side refusal (the storage origin's 403) would not do. It attaches to a real order.
 * - **The firm-level Attached to / Entity id fields** are free text today (CF-MNY-09). If CF-MNY-09's fix replaces them with a
 *   picker, T-DOC-012, -013 and -028 take the picker path (`attachTo`), whose shape (a select for the folder, a select for the
 *   record) is inferred.
 * - **T-DOC-016 and -017** send real signatures for the type they declare (a DWG's `AC1032`; a zip for XLSX, minimal and not a
 *   workbook), so a fix of O-10 that accepts the type is not refused by the signature check.
 * - **Timeouts** are the config's, except where a cause is written beside one.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = docTenant('upload', ['admin', 'site', 'accountant', 'proc']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** The word the Upload form's own refusals carry (plain text, no code). */
const NO_FILE = 'Choose a file to upload.';

async function projectPage(page: Page, projectId: string): Promise<void> {
  await openUpload(page, projectVault(projectId));
}

/** What the vault holds under a file name, as `[file name, entity type, project id]`. */
async function storedAs(t: { id: string }, name: string): Promise<Array<[string, string, string | null]>> {
  return (await docsNamed(t, name)).map((d) => [d.fileName, d.entityType, d.projectId]);
}

/**
 * Fill the firm-level form's "Attached to" and "Entity id". Today both are free text (CF-MNY-09's Actual). If that is fixed
 * and they are pickers, the choice is made from the folder's word and the record's label (the picker's shape is inferred).
 */
async function attachTo(form: Locator, type: string, id: string, pick: { folder: string; record: string }): Promise<'text' | 'picker'> {
  const free = isOpen('CF-MNY-09') || (await form.locator('input[name="entityId"]:not([type="hidden"])').count()) > 0;
  if (free) {
    await form.getByLabel('Attached to').fill(type);
    await form.getByLabel('Entity id').fill(id);
    return 'text';
  }
  await form.getByLabel('Attached to').selectOption({ label: pick.folder });
  await form.getByLabel(/record|entity/i).selectOption({ label: pick.record });
  return 'picker';
}

/** A real draft order, to attach files to. */
async function realOrder(t: Awaited<ReturnType<typeof tenantOf>>, testId: string): Promise<{ id: string; number: string }> {
  const vendor = await makeVendor(t, testId, 'Kaveri Buildcon Pvt Ltd');
  const order = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2] });
  return { id: order.id, number: order.number };
}

test('T-DOC-006 · Flow: upload from the project; bytes, size, type and checksum come from storage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const name = 'GFC-A-101 रेखाचित्र ₹ rev 2.pdf';
  const bytes = pdf(120_000, testId);
  const page = await asUser(userOf(t, 'site'));
  const order: string[] = [];
  const storageStatus: number[] = [];
  await projectPage(page, prj.id);
  // the page posts a server action of its own once on load (the Recent note, CF-RG-10), so the order of actions is recorded from here:
  // the page has loaded and hydrated and has been quiet, and what is counted is the upload's own
  await page.waitForLoadState('networkidle');
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    if (isStorage(new URL(r.url()))) order.push('storage');
    else if (r.headers()['next-action'] !== undefined) order.push('action');
  });
  page.on('response', (r) => {
    if (r.request().method() === 'POST' && isStorage(new URL(r.url()))) storageStatus.push(r.status());
  });
  const form = uploadForm(page);
  await expect(form).toContainText(`Attached to ${prj.code} — this project.`);
  await choose(page, name, bytes);
  await pressUpload(page);
  await expect(successOf(form)).toHaveText(`${name} stored and registered.`);
  // the row is on the tab at once, without a reload
  await expect(rowOf(page, name)).toHaveCount(1);
  expect(order).toEqual(['action', 'storage', 'action']);
  expect(storageStatus).toEqual([204]);
  const stored = await docsNamed(t, name);
  expect(stored).toHaveLength(1);
  const doc = stored[0];
  expect(doc).toMatchObject({
    fileName: name,
    entityType: 'project',
    entityId: prj.id,
    projectId: prj.id,
    contentType: 'application/pdf',
    sizeBytes: bytes.length,
    checksum: sha256(bytes),
  });
  expect(doc?.objectKey.startsWith(prefixOf(t))).toBe(true);
  expect(await storage.head(doc?.objectKey ?? '')).toEqual({ size: bytes.length, contentType: 'application/pdf' });
  // and after a reload
  await page.reload();
  await expect(rowOf(page, name)).toHaveCount(1);
  // and in the firm's vault, with the project's code
  await page.goto(`${VAULT}?q=${encodeURIComponent('GFC-A-101')}`);
  const row = page.locator('main ul.docs > li').filter({ has: page.getByRole('link', { name, exact: true }) });
  await expectDetails(page, [{ detail: detailOf(row), type: 'application/pdf', bytes: bytes.length, tail: prj.code }]);
  await expectNotThrottled(page);
});

test('T-DOC-012 · Firm-level Upload: a wrong "Entity id" is refused plainly and leaves nothing in storage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = `P-101 ${testId}.pdf`;
  const before = await storage.list(prefixOf(t));
  const rowsBefore = await docCount(t);
  // the project exists before the form opens, so a picker would find it
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'accountant'));
  await openUpload(page, VAULT);
  const form = uploadForm(page);
  const how = await attachTo(form, 'project', 'P-101', { folder: 'Projects', record: prj.code });
  await choose(page, name, pdf(30_000, testId));
  await pressUpload(page);
  if (how === 'picker') {
    // a picker offers only real records: no id like "P-101" can be sent, so nothing is refused and nothing is orphaned
    await expect(successOf(form)).toHaveText(`${name} stored and registered.`);
    expect(await storedAs(t, name)).toEqual([[name, 'project', prj.id]]);
    expect(await storage.list(prefixOf(t))).toHaveLength(before.length + 1);
    return;
  }
  await expect(refusalOf(form)).toBeVisible();
  expect(await docsNamed(t, name)).toEqual([]);
  expect(await docCount(t)).toBe(rowsBefore);
  await bugOnPage(page, 'CF-MNY-09', {
    symptom: async () => {
      // refused by the registration's project check (`stampFiledProject`, `document-project.ts`): no project has that id. The
      // answer is the field's own sentence, whole, not "Some of the submitted values are not valid" (the generic words this
      // asserted before, CF-PRJ-18's `spelled`)
      await expect(refusalOf(form)).toHaveText('There is no project with that id.');
      // the bytes reached storage before the registration was refused, and the refusal is made in the middleware, ahead of
      // `registerDocument`, which is the only place that removes a stored object: still one orphan (read from the code, not assumed)
      expect((await storage.list(prefixOf(t))).length).toBe(before.length + 1);
    },
    fixed: async () => {
      await expect(refusalOf(form)).not.toContainText('Something went wrong');
      await expect(refusalOf(form)).toContainText('Entity id');
      expect(await storage.list(prefixOf(t))).toEqual(before);
    },
  });
});

test('T-DOC-013 · Firm-level Upload: a misspelt type registers against nothing', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  // the vault draws its folder tiles beside a second folder: a file of this test's own in Projects, rather than whichever
  // other test of this tenant's happened to file first
  await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: `Brief ${testId}.pdf`, bytes: pdf(10_000, `${testId}:brief`), entityType: 'project', entityId: prj.id, projectId: prj.id });
  const name = `Misspelt ${testId}.pdf`;
  const page = await asUser(userOf(t, 'accountant'));
  await openUpload(page, VAULT);
  const form = uploadForm(page);
  const how = await attachTo(form, 'Project', prj.id, { folder: 'Projects', record: prj.code });
  await choose(page, name, pdf(30_000, testId));
  await pressUpload(page);
  // the register is over (a success or a refusal is drawn) before the database is read
  await expect(refusalOf(form).or(successOf(form)).first()).toBeVisible();
  await expectNotThrottled(page);
  if (how === 'picker') {
    // a picker cannot misspell the folder: the file is registered against the project
    await expect(successOf(form)).toHaveText(`${name} stored and registered.`);
    expect(await storedAs(t, name)).toEqual([[name, 'project', prj.id]]);
    return;
  }
  await bugOnPage(page, 'CF-MNY-09', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText(`${name} stored and registered.`);
      expect(await storedAs(t, name)).toEqual([[name, 'Project', null]]);
      // and a folder named "Project" appears among the tiles
      await page.goto(VAULT);
      await expect(page.locator('main .stat').filter({ has: page.locator('.l').getByText('Project', { exact: true }) })).toHaveCount(1);
    },
    fixed: async () => {
      // refused, or corrected to the project: never a row against the raw text
      const stored = await storedAs(t, name);
      if (stored.length === 0) await expect(refusalOf(form)).toBeVisible();
      else expect(stored).toEqual([[name, 'project', prj.id]]);
    },
  });
});

test('T-DOC-014 · Upload E1: no file chosen', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const rowsBefore = await docCount(t);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await bypassRequired(form);
  await pressUpload(page);
  await expect(refusalOf(form)).toHaveText(NO_FILE);
  expect(await docCount(t)).toBe(rowsBefore);
  expect(await storage.list(prefixOf(t))).toEqual(before);
  await expectNotThrottled(page);
});

test('T-DOC-015 · Upload E1: a 0-byte file gets an honest message', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const rowsBefore = await docCount(t);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await choose(page, 'empty.pdf', Buffer.alloc(0));
  await pressUpload(page);
  await expect(refusalOf(form)).toBeVisible();
  expect(await docCount(t)).toBe(rowsBefore);
  expect(await storage.list(prefixOf(t))).toEqual(before);
  await bugOnPage(page, 'O-12', {
    symptom: async () => {
      await expect(refusalOf(form)).toHaveText(NO_FILE);
    },
    fixed: async () => {
      await expect(refusalOf(form)).toHaveText('The file is empty.');
    },
  });
});

const DWG = { name: 'plan-L2.dwg', mime: 'image/vnd.dwg', bytes: (seed: string) => dwgBytes(seed), word: 'DWG files are not accepted' };
const XLSX = {
  name: 'BOQ-client.xlsx',
  mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  bytes: (_seed: string) => xlsxBytes(),
  word: 'XLSX files are not accepted',
};

type Fixtures = { asUser: (credential: string) => Promise<Page>; testId: string };

/** E2: a file type the vault does not accept (O-10): the form is refused in developer wording. */
async function refusedType({ asUser, testId }: Fixtures, file: typeof DWG | typeof XLSX): Promise<void> {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  // the bytes carry the signature of the type declared, so a fix that accepts the type is not refused by the signature check
  await choose(page, file.name, file.bytes(testId), file.mime);
  await pressUpload(page);
  // the register is over (a success or a refusal is drawn) before the database is read
  await expect(refusalOf(form).or(successOf(form)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bugOnPage(page, 'O-10', {
    symptom: async () => {
      await expectServerRefusal(form, `content type ${file.mime} is not accepted`, 'CONFLICT');
      expect(await docsNamed(t, file.name)).toEqual([]);
      expect(await storage.list(prefixOf(t))).toEqual(before);
    },
    fixed: async () => {
      // accepted, or refused in plain words before any byte was sent (the wording is inferred)
      const stored = await docsNamed(t, file.name);
      if (stored.length === 1) {
        await expect(successOf(form)).toHaveText(`${file.name} stored and registered.`);
      } else {
        await expect(refusalOf(form)).toContainText(file.word);
        await expect(refusalOf(form)).not.toContainText('CONFLICT');
        expect(await storage.list(prefixOf(t))).toEqual(before);
      }
    },
  });
}

test('T-DOC-016 · Upload E2: a DWG is accepted, or refused before upload in plain words', { tag: ['@bug'] }, async ({ asUser, testId }) => refusedType({ asUser, testId }, DWG));

test('T-DOC-017 · Upload E2: an XLSX', { tag: ['@bug'] }, async ({ asUser, testId }) => refusedType({ asUser, testId }, XLSX));

test('T-DOC-018 · Upload E2: an EXE renamed .pdf is refused and removed, in plain words', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await choose(page, 'invoice.pdf', exeBytes(), 'application/pdf');
  await pressUpload(page);
  await expect(refusalOf(form)).toBeVisible();
  await expectNotThrottled(page);
  // the refusal is right today: no row, and the vault deleted what it had been sent
  expect(await docsNamed(t, 'invoice.pdf')).toEqual([]);
  expect(await storage.list(prefixOf(t))).toEqual(before);
  await bugOnPage(page, 'O-10', {
    symptom: async () => {
      await expectServerRefusal(form, 'the file is not the application/pdf it was declared as', 'CONFLICT');
    },
    fixed: async () => {
      await expect(refusalOf(form)).toHaveText('This file is not a PDF.');
    },
  });
});

test('T-DOC-019 · The file picker offers only the accepted types', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  await expect(fileInput(page)).toBeAttached();
  await expect(fileInput(page)).toHaveAttribute('type', 'file');
  const accept = await fileInput(page).getAttribute('accept');
  await bugOnPage(page, 'O-10', {
    symptom: async () => {
      expect(accept).toBeNull();
    },
    fixed: async () => {
      expect(accept).not.toBeNull();
      for (const kind of [/pdf/i, /png/i, /jpe?g/i, /webp/i]) expect(accept ?? '').toMatch(kind);
    },
  });
});

/** A big PDF on disk, chosen by path. */
function bigFile(testId: string, size: number): { path: string; bytes: Buffer } {
  const info = test.info();
  const path = info.outputPath(`${testId}-${String(size)}.pdf`);
  mkdirSync(dirname(path), { recursive: true });
  const bytes = pdf(size, testId);
  writeFileSync(path, bytes);
  return { path, bytes };
}

test('T-DOC-020 · Upload E3: exactly 50 MB is accepted', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const big = bigFile(testId, 52_428_800);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await fileInput(page).setInputFiles(big.path);
  await pressUpload(page);
  await expect(successOf(form)).toHaveText(`${testId}-52428800.pdf stored and registered.`);
  const stored = await docsNamed(t, `${testId}-52428800.pdf`);
  expect(stored.map((d) => [d.sizeBytes, d.checksum, d.projectId])).toEqual([[52_428_800, sha256(big.bytes), prj.id]]);
  expect((await storage.head(stored[0]?.objectKey ?? ''))?.size).toBe(52_428_800);
  await expectNotThrottled(page);
});

test('T-DOC-021 · Upload E3: 51 MB says it is too large', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const rowsBefore = await docCount(t);
  const big = bigFile(testId, 53_477_385);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await fileInput(page).setInputFiles(big.path);
  await pressUpload(page);
  await expect(refusalOf(form).or(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i }))).toBeVisible();
  expect(await docCount(t)).toBe(rowsBefore);
  expect(await storage.list(prefixOf(t))).toEqual(before);
  await bugOnPage(page, 'O-11', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(refusalOf(form)).toHaveText('The file is larger than 50 MB.');
    },
  });
});

test('T-DOC-022 · Upload E3: a 301-character file name', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const before = await storage.list(prefixOf(t));
  const rowsBefore = await docCount(t);
  const name = `${padTo(testId, 297)}.pdf`;
  expect(name).toHaveLength(301);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await choose(page, name, pdf(20_000, testId));
  await pressUpload(page);
  await expect(refusalOf(form).or(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i }))).toBeVisible();
  await bugOnPage(page, 'O-11', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      // the wording is inferred: a refusal that names the field ("file name"), in any case
      await expect(refusalOf(form)).toContainText(/file ?name/i);
    },
  });
  expect(await docCount(t)).toBe(rowsBefore);
  expect(await storage.list(prefixOf(t))).toEqual(before);
});

test('T-DOC-023 · Upload E3: the same file twice is flagged', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const fixture = await seedFixture(t, prj.id, testId);
  const original = fixture['RCP ceiling.pdf'];
  if (original === undefined) throw new Error('the fixture holds no RCP ceiling.pdf');
  const same = pdf(80_000, `${testId}:rcp`);
  expect(sha256(same)).toBe(original.checksum);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const form = uploadForm(page);
  await choose(page, 'RCP ceiling.pdf', same);
  await pressUpload(page);
  await expect(refusalOf(form).or(successOf(form)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bugOnPage(page, 'O-12', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText('RCP ceiling.pdf stored and registered.');
      const twins = (await docsNamed(t, 'RCP ceiling.pdf')).filter((d) => d.projectId === prj.id);
      expect(twins).toHaveLength(2);
      expect(twins.map((d) => d.checksum)).toEqual([original.checksum, original.checksum]);
    },
    fixed: async () => {
      // O-12's Expected allows either: a warning that the file is already in the vault, or the two rows merged into one
      const warning = page.getByText(/already in the vault/i);
      if ((await warning.count()) > 0) await expect(warning.first()).toContainText('This file is already in the vault as');
      else expect((await docsNamed(t, 'RCP ceiling.pdf')).filter((d) => d.projectId === prj.id && d.checksum === original.checksum)).toHaveLength(1);
    },
  });
});

test('T-DOC-024 · Upload E5: API unreachable', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const rowsBefore = await docCount(t);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  await rerouteActionsToDead(page, 'web');
  const form = uploadForm(page);
  await choose(page, `Unreachable ${testId}.pdf`, pdf(20_000, testId));
  await pressUpload(page);
  await expect(refusalOf(form)).toHaveText('The API is not reachable. Nothing was saved.');
  expect(await docCount(t)).toBe(rowsBefore);
  // the page survives: the form is still there, and a dead copy of the page says the same of a plain read
  await expect(form).toBeVisible();
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto(projectVault(prj.id));
  await expectUnreachable(dead);
});

test('T-DOC-025 · Upload E5: storage unreachable from the browser', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const rowsBefore = await docCount(t);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  let aborted = 0;
  await page.route(
    (url) => isStorage(url),
    async (route) => {
      aborted += 1;
      await route.abort();
    },
  );
  const form = uploadForm(page);
  await choose(page, `Unreachable storage ${testId}.pdf`, pdf(20_000, testId));
  await pressUpload(page);
  await expect(refusalOf(form)).toHaveText('File storage could not be reached, so nothing was uploaded.');
  expect(aborted).toBe(1);
  expect(await docCount(t)).toBe(rowsBefore);
  await expectNotThrottled(page);
});

test('T-DOC-026 · Upload E5: storage refuses the form', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const rowsBefore = await docCount(t);
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  await page.route(
    (url) => isStorage(url),
    async (route) => {
      await route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error><Code>AccessDenied</Code></Error>', headers: { 'access-control-allow-origin': '*' } });
    },
  );
  const form = uploadForm(page);
  await choose(page, `Refused storage ${testId}.pdf`, pdf(20_000, testId));
  await pressUpload(page);
  // CF-RG-100: a bare 403 AccessDenied is storage refusing, not the file's fault, and the sentence says so
  await expect(refusalOf(form)).toHaveText('File storage refused the file (AccessDenied), so nothing was uploaded.');
  expect(await docCount(t)).toBe(rowsBefore);
  await expectNotThrottled(page);
});

test('T-DOC-027 · Upload E7: a double click uploads once', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const name = `Double ${testId}.pdf`;
  const page = await asUser(userOf(t, 'site'));
  await projectPage(page, prj.id);
  const posts = actionPosts(page);
  const form = uploadForm(page);
  await choose(page, name, pdf(30_000, testId));
  // hold every server action for 1.5 s, so the second click lands while the first upload is still in flight
  await holdActions(page, 1_500);
  await form.getByRole('button', { name: 'Upload', exact: true }).dblclick();
  await expect(refusalOf(form).or(successOf(form)).first()).toBeVisible();
  // the form is itself again: nothing is still in flight
  await expect(form.getByRole('button', { name: 'Upload', exact: true })).toBeEnabled();
  // one upload is two server actions (start, register); a second click that got through would make four
  const sent = posts.count();
  if (sent === 2) {
    await expect(successOf(form)).toHaveText(`${name} stored and registered.`);
  } else {
    // a second upload ran. A double write must fail loudly (brief rule 25): the vault keeps one row, and says that the second
    // was the same file. Two rows would fail here.
    expect(sent).toBe(4);
    await expect(refusalOf(form)).toContainText(/already in the vault/i);
  }
  expect(await docsNamed(t, name)).toHaveLength(1);
  expect((await docsOf(t)).filter((d) => d.projectId === prj.id && d.fileName === name)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-DOC-028 · Upload E8: a refusal keeps the entity fields', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const order = await realOrder(t, testId);
  const page = await asUser(userOf(t, 'accountant'));
  await openUpload(page, VAULT);
  const form = uploadForm(page);
  const posts = actionPosts(page);
  const how = await attachTo(form, 'purchase_order', order.id, { folder: 'Orders', record: order.number });
  // the server refuses at registration: an executable declared as a PDF (a VaultError), so the typed values were sent.
  // Since O-10 the form reads a file's first bytes before sending it, so the executable reaches storage as a caller that
  // skipped the form would send it: the PDF the form checked has its first bytes rewritten to an executable's on the way
  // to storage, and registration refuses what was stored (fix-plan, "Fixed branches changed with their fix, phase D")
  await page.route(
    (url) => isStorage(url),
    async (route) => {
      const body = route.request().postDataBuffer();
      const at = body === null ? -1 : body.indexOf(Buffer.from('%PDF-'));
      if (body === null || at < 0) return route.continue();
      Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]).copy(body, at);
      return route.continue({ postData: body });
    },
  );
  await choose(page, `Kept ${testId}.pdf`, pdf(4_000, testId), 'application/pdf');
  await pressUpload(page);
  await expect(refusalOf(form)).toBeVisible();
  // CF-PO-12 is about a SERVER refusal, so the path is checked: start and register both ran. A fix of O-10 that sniffed the bytes
  // in the browser would refuse before any server action; this line then fails, and the test must be re-pointed at another
  // server-side refusal rather than quietly testing a browser-side one.
  expect(posts.count()).toBe(2);
  expect(await docsNamed(t, `Kept ${testId}.pdf`)).toEqual([]);
  await expectNotThrottled(page);
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      if (how === 'text') {
        await expect(form.getByLabel('Attached to')).toHaveValue('');
        await expect(form.getByLabel('Entity id')).toHaveValue('');
      } else {
        await expect(form.getByLabel('Attached to')).not.toHaveValue('purchase_order');
      }
    },
    fixed: async () => {
      if (how === 'text') {
        await expect(form.getByLabel('Attached to')).toHaveValue('purchase_order');
        await expect(form.getByLabel('Entity id')).toHaveValue(order.id);
      } else {
        await expect(form.getByLabel('Attached to')).toHaveValue('purchase_order');
        await expect(form.getByLabel(/record|entity/i)).toHaveValue(order.id);
      }
    },
  });
});
