import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { bugAll } from '../money/_helpers';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import {
  PROVISION,
  SAMARACHANA,
  WIDE,
  allPages,
  asApi,
  csvOf,
  daysOf,
  downloadVia,
  expectDayCell,
  expectApiNotThrottled,
  expectNotThrottled,
  open,
  pdf,
  objectStored,
  stageUpload,
  uploadDoc,
  rowWhere,
  toolbarExport,
  uniqueName,
  userOf,
  world,
  type RptWorld,
} from './_helpers';

/**
 * T-RPT-046 to -050: the Documents export (`/export/documents`, OUT-018, CTL-282, CTL-275).
 *
 * Plan deviations: FX-DOC's three files are named `<plan name> · <test id> · <run>` so a test finds exactly its own
 * (the vault of a worker's world holds every earlier test's files). The filters the plan sets are set through the
 * address the screen's own filters write, and the screen's Export control is pressed. "Registered on" is the UTC day
 * of the timestamp (O-14) and is asserted through that bug.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

// the columns before O-06's fix, which T-RPT-047's fixed branch counts the file's new columns against
const HEADER = ['File', 'Folder', 'Type', 'Size (bytes)', 'Registered on'];
// the columns now: O-06's fix adds the project and the record each file is on (fix-plan, "Fixed branches changed with
// their fix, phase D")
const HEADER_NOW = isOpen('O-06') ? HEADER : [...HEADER, 'Project', 'Record'];

interface Doc {
  readonly id: string;
  readonly fileName: string;
  readonly entityType: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** A synthetic PDF uploaded by `site` and registered against a project: the three steps, as the plan's FX-DOC does. */
async function filed(w: RptWorld, project: { id: string }, name: string, size = 40_000): Promise<{ id: string; fileName: string }> {
  return uploadDoc(asApi(userOf(w.tenant, 'site')), { fileName: name, bytes: pdf(size, name), entityType: 'project', entityId: project.id });
}

test('T-RPT-046 · Documents export: columns, search and folder', async ({ asUser, testId }) => {
  const w = await world();
  const gfc = await filed(w, w.project, uniqueName('GFC-A-101 rev 2', testId) + '.pdf', 120_000);
  const agreement = await filed(w, w.project, uniqueName('Agreement signed', testId) + '.pdf');

  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize(WIDE);
  await open(page, '/documents?folder=project&q=GFC');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/documents?q=GFC&folder=project');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(HEADER_NOW);
  const listed = await allPages<Doc>(asApi(userOf(w.tenant, 'admin')), '/api/v1/workflow/documents?folder=project&q=GFC');
  // the folder is the stored kind (`project`) while O-15 is open; a fix may print it as a word, so only its letters are held
  const folder = (v: string): string => (isOpen('O-15') ? v : v.toLowerCase());
  expect(csv.rows.map((r) => [r[0], folder(r[1] ?? ''), r[2], r[3]])).toEqual(listed.map((d) => [d.fileName, folder(d.entityType), d.contentType, String(d.sizeBytes)]));
  const row = rowWhere(csv, 'File', gfc.fileName);
  expect({ folder: folder(row['Folder'] ?? ''), type: row['Type'], size: row['Size (bytes)'] }).toEqual({ folder: 'project', type: 'application/pdf', size: '120000' });
  expect(csv.records.map((r) => r['File'])).not.toContain(agreement.fileName);
  await expectDayCell(row['Registered on'] ?? '', await daysOf('workflow.documents', 'created_at', w.tenant, gfc.id), 'Registered on');
});

test('T-RPT-047 · Documents export says which project and record each row is', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = SAMARACHANA?.admin.email ?? '';
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/documents');
  await expectNotThrottled(page);
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  const joined = csv.rows.map((r) => r.join('\u0001'));
  const copies = new Map<string, number>();
  for (const j of joined) copies.set(j, (copies.get(j) ?? 0) + 1);
  const proposal = csv.records.filter((r) => r['File'] === 'Commercial proposal, rev C.pdf');
  await bug('O-06', {
    symptom: async () => {
      expect(csv.header).toEqual(HEADER);
      // four different projects' proposals, four identical rows
      expect(proposal.length).toBe(4);
      expect(new Set(proposal.map((r) => JSON.stringify(r))).size).toBe(1);
      expect(copies.get(joined[csv.records.findIndex((r) => r['File'] === 'Commercial proposal, rev C.pdf')] ?? '')).toBe(4);
    },
    fixed: async () => {
      // one new column (the project, or the record) is enough to tell the rows apart; what must hold is that they are
      expect(csv.header.filter((h) => !HEADER.includes(h)).length, 'a column the file did not have').toBeGreaterThanOrEqual(1);
      expect(Math.max(...copies.values()), 'no two rows are indistinguishable').toBe(1);
    },
  });
});

test('T-RPT-048 · Documents export holds the Project filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const one = await filed(w, w.project, uniqueName('KOR-01 plan', testId) + '.pdf');
  const two = await filed(w, w.project2, uniqueName('KOR-02 plan', testId) + '.pdf');
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize(WIDE);
  await open(page, `/documents?project=${w.project2.id}`);
  await expectNotThrottled(page);
  await expect(page.locator('main ul.docs > li').filter({ hasText: two.fileName })).toHaveCount(1);
  await expect(page.locator('main ul.docs > li').filter({ hasText: one.fileName })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const names = csvOf(text).records.map((r) => r['File']);
  await bugAll(['CF-MNY-06', 'RPT-F-11'], {
    symptom: async () => {
      expect(href).toBe('/export/documents');
      expect(names).toEqual(expect.arrayContaining([one.fileName, two.fileName]));
    },
    fixed: async () => {
      expect(names).toContain(two.fileName);
      expect(names).not.toContain(one.fileName);
    },
  });
});

test('T-RPT-049 · A project\'s Documents export holds only that project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const one = await filed(w, w.project, uniqueName('KOR-01 drawing', testId) + '.pdf');
  const two = await filed(w, w.project2, uniqueName('KOR-02 drawing', testId) + '.pdf');
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/documents`);
  await expectNotThrottled(page);
  await expect(page.locator('main ul.docs > li').filter({ hasText: one.fileName })).toHaveCount(1);
  await expect(page.locator('main ul.docs > li').filter({ hasText: two.fileName })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const names = csvOf(text).records.map((r) => r['File']);
  await bugAll(['CF-MNY-05', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries q and folder only, so the file is the firm's
      expect(href).toBe('/export/documents');
      expect(names).toEqual(expect.arrayContaining([one.fileName, two.fileName]));
    },
    fixed: async () => {
      expect(names).toContain(one.fileName);
      expect(names).not.toContain(two.fileName);
    },
  });
});

test('T-RPT-050 · Documents export neutralises a typed folder name', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const formula = '=HYPERLINK("http://x.example","y")';
  const fileName = uniqueName('Folder formula', testId) + '.pdf';
  const stored = async (): Promise<Array<Record<string, unknown>>> => db.many(`SELECT entity_type FROM workflow.documents WHERE tenant_id = $1 AND file_name = $2`, [w.tenant.id, fileName]);

  if (!isOpen('CF-MNY-09')) {
    // CF-MNY-09 closed: a folder that is no kind of record is refused and nothing is registered, so there is no typed
    // folder name for a spreadsheet to run, and RPT-C-32's branch cannot be reached. The form may no longer have a free
    // "Attached to" field, so only the API is asked: a really uploaded object, registered against a folder that is no
    // kind of record, answers a validation refusal.
    const site = asApi(userOf(w.tenant, 'site'));
    await expectApiNotThrottled();
    const objectKey = await stageUpload(site, { fileName, bytes: pdf(2_000, fileName) });
    expect(await objectStored(objectKey), 'the staged object is in storage before it is refused').toBe(true);
    const refused = await site.post<{ code?: string; message?: string }>('/api/v1/workflow/documents', { objectKey, entityType: formula, entityId: w.project.id, fileName });
    // the site login reaches only its own projects' records (ADR-0018), and a folder that is no kind of record is none of
    // them: the route's scope check answers it as a record that is not there, before the vault is asked (a login that
    // reaches every project is refused by the vault instead, T-SEC-517)
    expect(refused.status, 'a folder that is no kind of record is refused').toBe(404);
    expect(refused.body).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
    expect(await stored(), 'and registers nothing').toEqual([]);
    // Read straight after the refusal, not polled: every refusal of a registration from the upload grant on deletes the
    // staged object before it is answered (`letGoStagedUploadOnRefusal`, services/host/src/api/document-project.ts)
    expect(await objectStored(objectKey), 'and keeps nothing in storage').toBe(false);
    return;
  }
  // CF-MNY-09 open: the vault takes the typed folder as it is, through the form a person fills
  const page = await asUser(userOf(w.tenant, 'accountant'));
  await page.setViewportSize(WIDE);
  await open(page, '/documents?new=1');
  const form = page.locator('#register form');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Upload', exact: true }));
  await expectNotThrottled(page);
  // The Entity id is a real record (KOR-01's id), never text made up for the purpose; the folder is the free text.
  await form.getByLabel('Attached to').fill(formula);
  await form.getByLabel('Entity id').fill(w.project.id);
  await form.locator('input[type="file"]').setInputFiles({ name: fileName, mimeType: 'application/pdf', buffer: pdf(2_000, fileName) });
  await form.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect.poll(async () => (await stored()).length).toBe(1);
  expect((await stored())[0]?.['entity_type']).toBe(formula);

  await open(page, '/documents');
  const { text } = await downloadVia(page, toolbarExport(page));
  const row = rowWhere(csvOf(text), 'File', fileName);
  await bug('RPT-C-32', {
    // the folder is the typed text, raw: a spreadsheet would run it
    symptom: async () => {
      expect(row['Folder']).toBe(formula);
    },
    fixed: async () => {
      expect(row['Folder']).toBe(`'${formula}`);
    },
  });
});
