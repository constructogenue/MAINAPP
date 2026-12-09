import { test, expect } from '../support/fixtures';
import { isOpen } from '../support/known-bugs';
import { makeVendor } from '../orders/_helpers';
import {
  AGREEMENT,
  GFC,
  PROVISION,
  RCP,
  VAULT,
  WF,
  asApi,
  bugOnPage,
  bulkBar,
  bulkDelete,
  deleterOf,
  docById,
  docCount,
  docTenant,
  docsNamed,
  docsOf,
  expectNotThrottled,
  listedNames,
  makeProject,
  open,
  pdf,
  rowOf,
  rows,
  storage,
  tick,
  tile,
  uploadDoc,
  userOf,
} from './_helpers';

/**
 * T-DOC-031…036: ticking rows, the bulk bar, and deleting.
 *
 * Plan deviations written once:
 * - **Who deletes** is written once in `_helpers.ts`: a login holding a custom role with `delete_document` (`deleterOf`), in
 *   T-DOC-031, -033, -034 and -035, because the bulk bar and its Delete are CF-MNY-04's Actual for any other role. T-DOC-032 is
 *   proc's, as the plan has it, and T-DOC-036 only looks, as admin, at rows that carry no control.
 * - **"The object stays"** is claimed by CF-MNY-04 (its Expected is that the stored object is removed too) and by RPT-E-6.
 *   It is asserted only while both are open; once either is fixed the object is gone from storage.
 * - **Each test makes its own files**, named by test ID, in a project of its own: the tenant is shared by the file's tests
 *   and run in order, so no test depends on what another left.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = docTenant('delete', ['admin', 'site', 'proc', 'accountant']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** Three files named by the test, and a second folder so the folder tiles are drawn. */
async function three(testId: string): Promise<{ names: string[]; ids: string[]; projectId: string }> {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  // a second folder, so the folder tiles are drawn: a file on a real vendor (CF-MNY-09: a raw id registers against nothing)
  const vendor = await makeVendor(t, testId, 'Kaveri Buildcon Pvt Ltd');
  const made = [];
  for (const base of [AGREEMENT, GFC, RCP]) {
    made.push(await uploadDoc(site, { fileName: `${testId} ${base}`, bytes: pdf(30_000, `${testId}:${base}`), entityType: 'project', entityId: prj.id }));
  }
  // on no project: filed by a login that sees every project (a scoped login is refused it, ADR-0018)
  await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: `${testId} vendor note.pdf`, bytes: pdf(20_000, `${testId}:vendor`), entityType: 'vendor', entityId: vendor.id });
  return { names: made.map((d) => d.fileName), ids: made.map((d) => d.id), projectId: prj.id };
}

test('T-DOC-031 · Row checkboxes and the bulk bar', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names } = await three(testId);
  const page = await asUser(await deleterOf(t));
  await open(page, `${VAULT}?q=${encodeURIComponent(testId)}`);
  await expect(rowOf(page, names[0] ?? '')).toBeVisible();
  await expect(page.locator('main .bulkbar')).toHaveCount(0);
  await tick(page, names[0] ?? '');
  await tick(page, names[1] ?? '');
  const bar = bulkBar(page, 2);
  await expect(bar).toBeVisible();
  await expect(bar.locator('.n')).toHaveText('2 selected');
  await expect(bar.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  await expect(rowOf(page, names[0] ?? '')).toHaveClass(/picked/);
  await expect(rowOf(page, names[1] ?? '')).toHaveClass(/picked/);
  await expect(rowOf(page, names[2] ?? '')).not.toHaveClass(/picked/);
  await bar.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await expect(page.locator('main .bulkbar')).toHaveCount(0);
  for (const name of names) {
    await expect(page.getByRole('checkbox', { name: `Select ${name}`, exact: true })).not.toBeChecked();
    await expect(rowOf(page, name)).not.toHaveClass(/picked/);
  }
  expect(await docsNamed(t, names[0] ?? '')).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-DOC-032 · Bulk Delete is offered only with "Delete documents", and asks first', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names, ids } = await three(testId);
  const target = names[0] ?? '';
  const stored = await docById(t, ids[0] ?? '');
  const proc = asApi(userOf(t, 'proc'));
  const me = await proc.get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.body.actions).not.toContain('delete_document');
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `${VAULT}?q=${encodeURIComponent(testId)}`);
  await expect(rowOf(page, target)).toBeVisible();
  await expectNotThrottled(page);
  // CF-MNY-04 (the bulk bar and its Delete are drawn for any role) and RPT-B-1 (no route checks a role) both bear on this. Each is
  // asserted for what it alone claims, and the API's refusal only once RPT-B-1 is closed: its status and code (403 FORBIDDEN) are
  // what every fix shares, and the wording waits for the fix.
  const check = async (): Promise<void> => {
    if (isOpen('CF-MNY-04')) {
      // the bulk bar is shown to proc, and Delete asks nothing (CF-MNY-04's Actual)
      const { asked } = await bulkDelete(page, [target]);
      expect(asked).toBe(false);
      if (isOpen('RPT-B-1')) {
        // no route checks a role, so proc's delete succeeds; the object stays only while CF-MNY-04 and RPT-E-6 both claim it
        expect(await docById(t, ids[0] ?? '')).toBeUndefined();
        await expect(rowOf(page, target)).toHaveCount(0);
        const head = await storage.head(stored?.objectKey ?? '');
        if (isOpen('RPT-E-6')) expect(head?.size).toBe(30_000);
        else expect(head).toBeNull();
        return;
      }
      // the API refuses proc: the row remains, and the refusal is drawn only once the discarded result (RPT-F-1) is fixed
      await expect(rowOf(page, target)).toHaveCount(1);
      if (isOpen('RPT-F-1')) await expect(page.locator('main .notice')).toHaveCount(0);
      else await expect(page.locator('main .notice.bad')).toBeVisible();
    } else {
      // a role without the grant may have no checkbox at all; if one is drawn, ticking it must still offer no Delete
      if ((await page.getByRole('checkbox', { name: `Select ${target}`, exact: true }).count()) > 0) await tick(page, target);
      await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
    }
    if (!isOpen('RPT-B-1')) {
      // hiding the button is not enough: the route itself refuses proc, and the row, with its checksum, is untouched
      const res = await proc.del<{ code?: string }>(`${WF}/documents/${ids[0] ?? ''}`);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await docById(t, ids[0] ?? '')).toMatchObject({ checksum: stored?.checksum });
  };
  await bugOnPage(page, ['CF-MNY-04', 'RPT-B-1'], { symptom: check, fixed: check });
});

test('T-DOC-033 · With the grant, Delete confirms and removes the row and the object', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names, ids } = await three(testId);
  const stored = await docById(t, ids[0] ?? '');
  const login = await deleterOf(t);
  const me = await asApi(login).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.body.actions).toContain('delete_document');
  const page = await asUser(login);
  await open(page, `${VAULT}?q=${encodeURIComponent(testId)}`);
  const { asked } = await bulkDelete(page, [names[0] ?? '']);
  await expectNotThrottled(page);
  expect(await docById(t, ids[0] ?? '')).toBeUndefined();
  await expect(rowOf(page, names[0] ?? '')).toHaveCount(0);
  await bugOnPage(page, ['CF-MNY-04', 'RPT-E-6'], {
    symptom: async () => {
      // each half of the symptom holds while its own ID is open
      expect(asked).toBe(!isOpen('CF-MNY-04'));
      // the object stays only while both claims on it are open
      const head = await storage.head(stored?.objectKey ?? '');
      if (isOpen('CF-MNY-04') && isOpen('RPT-E-6')) expect(head?.size).toBe(30_000);
      else expect(head).toBeNull();
    },
    fixed: async () => {
      expect(asked).toBe(true);
      expect(await storage.head(stored?.objectKey ?? '')).toBeNull();
    },
  });
});

test('T-DOC-034 · A failed delete is not shown as success', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names, ids } = await three(testId);
  const target = names[0] ?? '';
  const login = await deleterOf(t);
  const a = await asUser(login);
  const b = await asUser(login);
  const url = `${VAULT}?q=${encodeURIComponent(testId)}`;
  await open(a, url);
  await open(b, url);
  await expect(rowOf(b, target)).toBeVisible();
  // A deletes F; B's list is stale
  await bulkDelete(a, [target]);
  expect(await docById(t, ids[0] ?? '')).toBeUndefined();
  await expect(rowOf(b, target)).toBeVisible();
  const { asked } = await bulkDelete(b, [target]);
  await expectNotThrottled(b);
  expect(asked).toBe(!isOpen('CF-MNY-04'));
  // CF-MNY-04's Actual and RPT-F-1 both claim the discarded result ("a failed delete looks like success"): today's answer holds
  // only while BOTH are open; once either is fixed, B is told in a bad notice (its wording left to the fix)
  const others = [names[1] ?? '', names[2] ?? '', `${testId} vendor note.pdf`].sort();
  const discarded = async (): Promise<void> => {
    // the action's answer and the list's refresh are two moments: wait for the refreshed list, then look for what is absent
    await expect.poll(async () => (await listedNames(b)).sort()).toEqual(others);
    await expect(b.locator('main .bulkbar')).toHaveCount(0);
    await expect(b.locator('main .notice')).toHaveCount(0);
  };
  const told = async (): Promise<void> => {
    await expect(b.locator('main .notice.bad')).toBeVisible();
    await expect(b.locator('main .bulkbar')).toHaveCount(0);
    await b.reload();
    await expect.poll(async () => (await listedNames(b)).sort()).toEqual(others);
  };
  await bugOnPage(b, ['CF-MNY-04', 'RPT-F-1'], {
    symptom: async () => {
      if (isOpen('CF-MNY-04') && isOpen('RPT-F-1')) await discarded();
      else await told();
    },
    fixed: told,
  });
});

test('T-DOC-035 · Bulk Delete of three removes all three rows', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names, ids } = await three(testId);
  const login = await deleterOf(t);
  const view = await asUser(login);
  await open(view, VAULT);
  const total = await docCount(t);
  const projectDocs = (await docsOf(t)).filter((d) => d.entityType === 'project').length;
  await expect(tile(view, 'Projects').locator('.v')).toHaveText(String(projectDocs));
  await bulkDelete(view, names);
  await expectNotThrottled(view);
  for (const id of ids) expect(await docById(t, id)).toBeUndefined();
  expect(await docCount(t)).toBe(total - 3);
  for (const reloaded of [false, true]) {
    if (reloaded) await view.reload();
    for (const name of names) await expect(rowOf(view, name)).toHaveCount(0);
    await expect(view.locator('main header.pgh p.ps')).toHaveText(`${String(total - 3)} ${total - 3 === 1 ? 'file' : 'files'} in the vault · searchable from every screen`);
    await expect(tile(view, 'Projects').locator('.v')).toHaveText(String(projectDocs - 3));
  }
});

test('T-DOC-036 · No per-row Delete button exists', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { names } = await three(testId);
  const view = await asUser(userOf(t, 'admin'));
  await open(view, `${VAULT}?q=${encodeURIComponent(testId)}`);
  await expect(rows(view)).toHaveCount(4);
  for (const name of names) {
    const row = rowOf(view, name);
    await expect(row).toBeVisible();
    await expect(row.getByRole('button')).toHaveCount(0);
    await expect(row.locator('form')).toHaveCount(0);
  }
  // and nothing named Delete anywhere on the page until a row is ticked
  await expect(view.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
  await expectNotThrottled(view);
});
