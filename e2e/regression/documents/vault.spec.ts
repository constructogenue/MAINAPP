import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { isOpen } from '../support/known-bugs';
import {
  AGREEMENT,
  GFC,
  PROVISION,
  RCP,
  VAULT,
  WF,
  asApi,
  bugOnPage,
  detailOf,
  expectDetails,
  expectPageRefused,
  type DetailSpec,
  docCount,
  docTenant,
  docsOf,
  expectNotThrottled,
  expectUnreachable,
  h1,
  istDay,
  listedNames,
  makeProject,
  open,
  pagerLine,
  prefixOf,
  projectVault,
  rowOf,
  rows,
  seedFixture,
  storage,
  subLine,
  userOf,
  utcDay,
} from './_helpers';

/**
 * T-DOC-001…005, 037, 046, 050, 051: the vault's pages and who may reach them.
 *
 * Plan deviations written once:
 * - T-DOC-001 reads the seeded Samarachana vault (read only). The rows' date is the UTC day while O-14 is open and the IST day
 *   once it is fixed; the size part of each detail line is pinned through O-12 (`expectDetails`, whose fixed format is inferred).
 * - T-DOC-037 uses a tenant of its own that nothing writes to (FX-EMPTY).
 */

test.describe.configure({ mode: 'default' });

const fixtureTenant = docTenant('vault', ['admin', 'site', 'accountant', 'finance', 'proc', 'sales', 'zero'], async (t) => {
  const prj = await makeProject(t, 'T-DOC-vault');
  await seedFixture(t, prj.id, 'vault');
});
const emptyTenant = docTenant('vault-empty', ['admin', 'accountant', 'site']);

test.beforeAll(async () => {
  // two tenants are provisioned in this hook, each of which may wait out the platform's provisioning ceiling
  test.setTimeout(PROVISION * 2);
  await fixtureTenant();
  await emptyTenant();
});

async function projectOf(tenantId: string): Promise<{ id: string; code: string }> {
  const r = await db.one(`SELECT id::text AS id, code FROM projects.projects WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantId]);
  return { id: String(r['id']), code: String(r['code']) };
}

test('T-DOC-001 · The vault renders the firm\'s documents', { tag: ['@bug'] }, async ({ asUser }) => {
  const demo = DEMO_TENANTS.find((t) => t.slug === 'samarachana-fitouts');
  if (demo === undefined) throw new Error('the seeded Samarachana tenant is not in demo-principals');
  const tenantId = String(await db.value(`SELECT id::text FROM tenancy.tenants WHERE slug = $1`, [demo.slug]));
  const page = await asUser(demo.admin.email);
  await open(page, VAULT);
  await expectNotThrottled(page);
  const n = await docCount({ id: tenantId });
  await expect(h1(page)).toContainText('All documents');
  await expect(subLine(page)).toHaveText(`${String(n)} ${n === 1 ? 'file' : 'files'} in the vault · searchable from every screen`);
  // the folder tiles: the four busiest folders, each the COUNT by entity_type
  const folders = (
    await db.many(`SELECT entity_type, count(*)::int AS n FROM workflow.documents WHERE tenant_id = $1 GROUP BY entity_type ORDER BY count(*) DESC, entity_type`, [tenantId])
  ).map((r) => [String(r['entity_type']), Number(r['n'])] as const);
  const WORD: Record<string, string> = { project: 'Projects', purchase_order: 'Orders', vendor: 'Vendors', change_order: 'Variations', boq_item: 'BOQ lines', lead: 'Leads', site_report: 'Daily reports' };
  const shown = await page.locator('main .stat').evaluateAll((els) => els.map((e) => [(e.querySelector('.l')?.textContent ?? '').trim(), (e.querySelector('.v')?.textContent ?? '').trim()]));
  // a folder tile is drawn only when there are two or more folders; four at most
  expect(shown.length).toBe(folders.length < 2 ? 0 : Math.min(4, folders.length));
  // the counts, busiest first (two folders may tie and come in either order, so the order is read from the counts)
  expect(shown.map(([, v]) => Number(v))).toEqual(folders.slice(0, shown.length).map(([, c]) => c));
  for (const [label, value] of shown) {
    const match = folders.find(([type]) => (WORD[type ?? ''] ?? type) === label);
    expect(match, `a folder named ${String(label)}`).toBeDefined();
    expect(value).toBe(String(match?.[1]));
  }
  // every listed row: its name links to the download, and the detail line is the row's own
  const listed = await db.many(
    `SELECT d.id::text AS id, d.file_name, d.content_type, d.size_bytes::text AS size, d.entity_type, d.entity_id, p.code
       FROM workflow.documents d LEFT JOIN projects.projects p ON p.id = d.project_id AND p.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 ORDER BY d.created_at DESC, d.id DESC LIMIT 50`,
    [tenantId],
  );
  await expect(rows(page)).toHaveCount(listed.length);
  const specs: DetailSpec[] = [];
  for (const [i, r] of listed.entries()) {
    const row = rows(page).nth(i);
    await expect(row.locator('b a')).toHaveAttribute('href', `/documents/${String(r['id'])}/download`);
    await expect(row.locator('b a')).toHaveText(String(r['file_name']));
    const code = r['code'] === null ? '' : ` · ${String(r['code'])}`;
    // a file on a project names the project by its code alone (J-15 e); any other record by its kind and id, then its project's code
    const tail =
      r['entity_type'] === 'project' && r['code'] !== null ? String(r['code']) : `${String(r['entity_type'])} ${String(r['entity_id']).slice(0, 8)}${code}`;
    specs.push({ detail: detailOf(row), type: String(r['content_type']), bytes: Number(r['size']), tail });
    // the date: the UTC day while O-14 is open, the IST day once it is fixed
    const day = isOpen('O-14') ? await utcDay({ id: tenantId }, String(r['id'])) : await istDay({ id: tenantId }, String(r['id']));
    await expect(row.locator('> span').last(), `the date printed for ${String(r['file_name'])}`).toHaveText(day);
  }
  // the size part is O-12's: `<n> bytes` today, a human size once fixed
  await expectDetails(page, specs);
});

test('T-DOC-002 · Upload is offered to a role that holds upload_document', async ({ asUser }) => {
  const t = await fixtureTenant();
  for (const role of ['site', 'accountant'] as const) {
    const me = await asApi(userOf(t, role)).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
    expect(me.body.actions).toContain('upload_document');
    const page = await asUser(userOf(t, role));
    await open(page, VAULT);
    await expect(h1(page)).toContainText('All documents');
    const upload = page.locator('main header.pgh').getByRole('link', { name: 'Upload', exact: true });
    let vault = VAULT;
    if (role === 'site') {
      // a login that reaches only its own projects files inside one of them: the firm's vault offers it no Upload, and
      // a project's does (ADR-0018)
      await expect(upload).toHaveCount(0);
      const mine = await asApi(userOf(t, 'site')).get<{ items: Array<{ id: string }> }>('/api/v1/projects?limit=1');
      vault = projectVault(mine.body.items[0]?.id ?? '');
      await open(page, vault);
    }
    await expect(upload).toBeVisible();
    await upload.click();
    expect(new URL(page.url()).pathname, role).toBe(vault);
    await expect(page).toHaveURL(/\?new=1#register$/);
    await expect(page.locator('main section').filter({ has: page.locator('h2', { hasText: 'Upload a file' }) })).toBeVisible();
    await expect(page.locator('#register form')).toBeVisible();
    await expectNotThrottled(page);
  }
});

test('T-DOC-003 · Upload E4: hidden, and refused, without upload_document', async ({ asUser }) => {
  const t = await fixtureTenant();
  const before = await docCount(t);
  const objects = await storage.list(prefixOf(t));
  // roles in Documents without `upload_document`; sales no longer reaches Documents (N-06, migration 0124), so the
  // three of this tenant's that do
  for (const role of ['admin', 'finance', 'proc'] as const) {
    const me = await asApi(userOf(t, role)).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
    expect(me.body.actions, role).not.toContain('upload_document');
    const page = await asUser(userOf(t, role));
    for (const path of [VAULT, `${VAULT}?new=1`]) {
      await open(page, path);
      await expect(h1(page), `${role} ${path}`).toContainText('All documents');
      await expect(rows(page).first(), `${role} sees the vault`).toBeVisible();
      await expect(page.locator('main header.pgh').getByRole('link', { name: 'Upload', exact: true }), role).toHaveCount(0);
      await expect(page.locator('#register'), `${role} ${path}`).toHaveCount(0);
    }
    const res = await asApi(userOf(t, role)).post(`${WF}/documents/uploads`, { fileName: 'x.pdf', contentType: 'application/pdf', sizeBytes: 1000 });
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot upload documents.' });
    await expectNotThrottled(page);
  }
  expect(await docCount(t)).toBe(before);
  expect(await storage.list(prefixOf(t))).toEqual(objects);
});

test('T-DOC-004 · Upload E4: zero-role', async () => {
  const t = await fixtureTenant();
  const before = await docCount(t);
  const objects = await storage.list(prefixOf(t));
  const zero = asApi(userOf(t, 'zero'));
  const start = await zero.post(`${WF}/documents/uploads`, { fileName: 'x.pdf', contentType: 'application/pdf', sizeBytes: 1000 });
  expect(start.status).toBe(403);
  expect(start.body).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot upload documents.' });
  // the registration names a real project, so only the missing grant can refuse it
  const prj = await projectOf(t.id);
  const register = await zero.post(`${WF}/documents`, { objectKey: `tenants/${t.id}/documents/00000000-0000-4000-8000-000000000000`, entityType: 'project', entityId: prj.id, fileName: 'x.pdf' });
  expect(register.status).toBe(403);
  expect(register.body).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot upload documents.' });
  expect(await docCount(t)).toBe(before);
  expect(await storage.list(prefixOf(t))).toEqual(objects);
});

test('T-DOC-005 · Documents is closed to a login with no role', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await fixtureTenant();
  const total = await docCount(t);
  const names = (await docsOf(t)).map((d) => d.fileName);
  const zero = asApi(userOf(t, 'zero'));
  const read = await zero.get<{ count?: number; items?: unknown }>(`${WF}/documents`);
  const page = await asUser(userOf(t, 'zero'));
  await open(page, VAULT);
  await expectNotThrottled(page);
  // N-01 (a module's grants enforced only by the sidebar) and RPT-B-1 (no route checks a role) both bear on this answer. While
  // BOTH are open the answer is today's: 200 and the whole list. As soon as either is closed only what every fix shares is
  // asserted: 403 FORBIDDEN on the API, a refused page (the not-found state or a refusal, exactly one), and no file listed. The
  // wording is left to the fix.
  const refused = async (): Promise<void> => {
    expect(read.status).toBe(403);
    expect(read.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(read.body.items).toBeUndefined();
    await expectPageRefused(page, 'zero-role on /documents', names);
    await expect(rows(page)).toHaveCount(0);
  };
  await bugOnPage(page, ['N-01', 'RPT-B-1'], {
    symptom: async () => {
      if (isOpen('N-01') && isOpen('RPT-B-1')) {
        expect(read.status).toBe(200);
        expect(read.body.count).toBe(total);
        await expect(h1(page)).toContainText('All documents');
        expect(await listedNames(page)).toEqual(expect.arrayContaining(names));
      } else await refused();
    },
    fixed: refused,
  });
});

test('T-DOC-037 · Documents L1: an empty vault', async ({ asUser }) => {
  const t = await emptyTenant();
  expect(await docCount(t)).toBe(0);
  // the accountant: holds `upload_document` and sees every project, so the firm's vault offers it Upload (ADR-0018)
  for (const role of ['accountant', 'admin'] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, VAULT);
    await expect(h1(page)).toContainText('All documents');
    const empty = page.locator('main .empty');
    await expect(empty).toContainText('Nothing in the vault yet');
    await expect(empty).toContainText('Every file registered against a project, an order or a vendor lands here.');
    await expect(subLine(page)).toHaveText('0 files in the vault · searchable from every screen');
    // the Upload action: the header's and the empty state's, for the role that may upload only
    const uploads = page.locator('main').getByRole('link', { name: 'Upload', exact: true });
    await expect(uploads).toHaveCount(role === 'accountant' ? 2 : 0);
    await expectNotThrottled(page);
  }
  // a login that reaches only its own projects reads what is true of them, and the firm's vault offers it no Upload (ADR-0018)
  const site = await asUser(userOf(t, 'site'));
  await open(site, VAULT);
  const own = site.locator('main .empty');
  await expect(own.locator('b.es-h')).toHaveText('Nothing on your projects yet');
  await expect(own).toContainText('Your role reaches only the projects you are on: a file on one of them lands here.');
  await expect(site.locator('main').getByRole('link', { name: 'Upload', exact: true })).toHaveCount(0);
  await expectNotThrottled(site);
});

test('T-DOC-046 · Documents L7: a read failure', async ({ asUser }) => {
  const t = await fixtureTenant();
  const dead = await asUser(userOf(t, 'admin'), 'web', { dead: true });
  await dead.goto(VAULT);
  await expectUnreachable(dead);
  await expect(dead.getByText('Nothing in the vault yet')).toHaveCount(0);
  await expect(dead.getByText('All documents')).toHaveCount(0);
});

test('T-DOC-050 · Project › Documents lists every file registered against the project', { tag: ['@bug'] }, async ({ asUser }) => {
  const demo = DEMO_TENANTS.find((t) => t.slug === 'samarachana-fitouts');
  if (demo === undefined) throw new Error('the seeded Samarachana tenant is not in demo-principals');
  const tenantId = String(await db.value(`SELECT id::text FROM tenancy.tenants WHERE slug = $1`, [demo.slug]));
  const suk = await db.one(`SELECT id::text AS id FROM projects.projects WHERE tenant_id = $1 AND code = 'SUK-01'`, [tenantId]);
  const projectId = String(suk['id']);
  const held = await db.many(
    `SELECT file_name, entity_type, project_id::text AS project_id FROM workflow.documents WHERE tenant_id = $1 AND entity_id = $2 ORDER BY file_name`,
    [tenantId, projectId],
  );
  // the plan's premise: six rows hang off SUK-01 by entity_id
  expect(held.length).toBe(6);
  const page = await asUser(demo.admin.email);
  await open(page, projectVault(projectId));
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh')).toContainText('SUK-01');
  // the project's files: the six filed against it, and the one filed on a record of its own, the seed's signed approval of
  // a variation (RPT-C-28), which the tab listed already
  const onItsRecords = await db.many(
    `SELECT file_name FROM workflow.documents WHERE tenant_id = $1 AND project_id = $2::uuid AND entity_id <> $3 ORDER BY file_name`,
    [tenantId, projectId, projectId],
  );
  const lists = async (): Promise<void> => {
    expect(onItsRecords.map((r) => String(r['file_name'])), 'the one file on a record of the project').toHaveLength(1);
    expect(String(onItsRecords[0]?.['file_name'])).toMatch(/ client signed approval\.pdf$/);
    const wanted = [...held, ...onItsRecords].map((r) => String(r['file_name'])).sort();
    await expect(subLine(page)).toHaveText('7 files in the vault · searchable from every screen');
    expect((await listedNames(page)).sort()).toEqual(wanted);
  };
  await bugOnPage(page, ['O-08', 'CF-TST-02'], {
    symptom: async () => {
      // CF-TST-02 also holds two causes that are not this tab's (the Drawings column, the hosted storage): only O-08 decides it
      if (isOpen('O-08')) {
        // O-08's Evidence: none of the six carries project_id, which is why the project's tab cannot find them. The tab
        // lists only files stamped with the project (the seed's signed approval of a variation is, RPT-C-28), so the
        // symptom is that none of the six is among them, whatever else the tab holds
        expect(held.map((r) => r['project_id'])).toEqual([null, null, null, null, null, null]);
        const stamped = Number(await db.value(`SELECT count(*)::int FROM workflow.documents WHERE tenant_id = $1 AND project_id = $2`, [tenantId, projectId]));
        await expect(subLine(page)).toHaveText(`${String(stamped)} ${stamped === 1 ? 'file' : 'files'} in the vault · searchable from every screen`);
        const listed = await listedNames(page);
        for (const r of held) expect(listed, String(r['file_name'])).not.toContain(String(r['file_name']));
      } else await lists();
    },
    fixed: lists,
  });
});

test('T-DOC-051 · Project › Documents: the tab\'s own upload is listed', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await fixtureTenant();
  const prj = await projectOf(t.id);
  const page = await asUser(userOf(t, 'site'));
  await open(page, projectVault(prj.id));
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh nav.pgh-c')).toContainText(prj.code);
  await expect(page.locator('main header.pgh')).toContainText('Design');
  await expect(h1(page)).toContainText('All documents');
  expect((await listedNames(page)).sort()).toEqual([AGREEMENT, GFC, RCP].sort());
  // inside a project the Project column goes: the detail line ends at the folder and its id
  const stored = await docsOf(t);
  await expectDetails(
    page,
    [AGREEMENT, GFC, RCP].map((name) => ({
      detail: detailOf(rowOf(page, name)),
      type: 'application/pdf',
      bytes: stored.find((d) => d.fileName === name)?.sizeBytes ?? -1,
      // the project, by its code alone (J-15 e)
      tail: prj.code,
    })),
  );
  // the project tab draws no Project filter
  await expect(page.locator('main #f-project')).toHaveCount(0);
  await expect(page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Project:/ }) })).toHaveCount(0);
  expect(await pagerLine(page)).toBe('Total 3 documents · 50 per page · 1–3');
});
