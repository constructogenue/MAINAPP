import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { captureDownload } from '../support/files';
import { isOpen } from '../support/known-bugs';
import {
  GFC,
  PROVISION,
  asApi,
  bugOnPage,
  docTenant,
  drawingsOf,
  expectNotThrottled,
  makeProject,
  open,
  seedFixture,
  userOf,
  wide,
} from './_helpers';

/**
 * T-DOC-052, -053: the Drawings File column (T-DB owns the Issue-a-revision form).
 *
 * Plan deviations written once:
 * - **Drawings are issued through the API, as engineer** (the plan's role), with the vault object chosen the way the form's
 *   "Vault object" select would send it: `documentId`. The Drawings page lists the first 200 documents of the whole tenant
 *   for that select, so the test's tenant is its own and holds far fewer.
 * - **Wide window.** The File column is priority 3 and is hidden between 520 and 1100 px (CF-RG-35).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = docTenant('drawings', ['admin', 'site', 'engineer']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function issue(engineerCredential: string, projectId: string, no: string, documentId: string | null): Promise<string> {
  const made = expectStatus(
    await asApi(engineerCredential).post<{ id: string }>(`/api/v1/projects/${projectId}/drawings`, {
      projectId,
      drawingNo: no,
      title: 'Ground floor plan, reflected ceiling',
      category: 'interior',
      revision: 'Rev 2',
      ...(documentId === null ? {} : { documentId }),
    }),
    201,
    `issue drawing ${no}`,
  );
  return made.id;
}

const fileCell = (page: import('@playwright/test').Page, no: string): import('@playwright/test').Locator =>
  page.locator('main table.tbl tbody tr').filter({ has: page.locator('td[data-p="1"]', { hasText: new RegExp(`^${no}$`) }) }).locator('td[data-label="File"]');

test('T-DOC-052 · Drawings: a drawing\'s file opens from its row', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const files = await seedFixture(t, prj.id, testId);
  const gfc = files[GFC];
  if (gfc === undefined) throw new Error('the fixture holds no GFC file');
  const no = `A-101-${testId.slice(-3)}`;
  const id = await issue(userOf(t, 'engineer'), prj.id, no, gfc.id);
  const stored = await db.one(`SELECT document_id::text AS document_id, status FROM projects.gfc_drawings WHERE tenant_id = $1 AND id = $2`, [t.id, id]);
  expect(stored).toMatchObject({ document_id: gfc.id, status: 'active' });
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  await open(page, drawingsOf(prj.id));
  await expectNotThrottled(page);
  await expect(page.locator('main h1')).toContainText('Drawings');
  const cell = fileCell(page, no);
  await expect(cell).toHaveCount(1);
  const opens = async (): Promise<void> => {
    const file = await captureDownload(page, () => cell.getByRole('link').click());
    expect(file.suggestedName).toBe(GFC);
    expect(file.sha256).toBe(gfc.checksum);
  };
  await bugOnPage(page, ['O-09', 'CF-TST-02'], {
    symptom: async () => {
      // CF-TST-02 also holds two causes that are not this column's (the project tab, the hosted storage): only O-09 decides it
      if (isOpen('O-09')) {
        await expect(cell).toHaveText('in the vault');
        await expect(cell.getByRole('link')).toHaveCount(0);
      } else await opens();
    },
    fixed: opens,
  });
});

test('T-DOC-053 · Drawings: a drawing issued without a file says so', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const no = `A-102-${testId.slice(-3)}`;
  const id = await issue(userOf(t, 'engineer'), prj.id, no, null);
  const stored = await db.one(`SELECT document_id FROM projects.gfc_drawings WHERE tenant_id = $1 AND id = $2`, [t.id, id]);
  expect(stored['document_id']).toBeNull();
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  await open(page, drawingsOf(prj.id));
  await expectNotThrottled(page);
  await expect(page.locator('main h1')).toContainText('Drawings');
  await expect(fileCell(page, no)).toHaveText('not attached');
});
