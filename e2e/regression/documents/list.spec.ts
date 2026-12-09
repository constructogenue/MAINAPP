import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { sqlFixture } from '../support/db';
import { inviteStaff } from '../support/tenants';
import { teamUp } from '../support/team';
import { L2, makeVendor, raise } from '../orders/_helpers';
import {
  AGREEMENT,
  GFC,
  PROVISION,
  literalProject,
  expectDetails,
  RCP,
  VAULT,
  WF,
  asApi,
  bugOnPage,
  chip,
  chooseFilter,
  detailOf,
  docById,
  docCount,
  docTenant,
  docsNamed,
  expectNotThrottled,
  goesTo,
  istDay,
  listedNames,
  open,
  pagerLine,
  pdf,
  principalId,
  rowOf,
  rows,
  saveCurrentAsView,
  openViewsMenu,
  savedViewsOf,
  searchFor,
  uploadDoc,
  userOf,
  utcDay,
  viewsMenu,
} from './_helpers';

/**
 * T-DOC-038…045, 047…049: the vault list's search, filters, paging, dates, saved views and sizes.
 *
 * Plan deviations written once:
 * - **FX-DOC here** is KOR-01 with the three plan files uploaded by a site login named Meenakshi Iyer (so T-DOC-039 can
 *   search her first name), plus `GFC-A-102 rev 1.pdf` by the ordinary site login, `Whitefield lab photo.pdf` on KOR-02 and
 *   `PO quote.pdf` on a real draft order: six files, five in the Projects folder and one in Orders. The second GFC file keeps
 *   T-DOC-043's intersection at two rows, because a single row prints "Total 1 documents" (CF-RG-31's plural), which is not
 *   what that test is about.
 * - **T-DOC-040 has a tenant of its own** holding only project files: the `_` search is a literal match in the fixed branch,
 *   and `purchase_order` (the folder an order's file hangs off) contains an underscore, so FX-DOC's order file would match it.
 * - **T-DOC-044** builds 55 files through the API and reads them in order; it runs in a tenant of its own.
 * - **T-DOC-045** plants what the API cannot make: a row created at 20:00 UTC yesterday (01:30 IST today), by `sqlFixture` (the
 *   app role can insert into the vault, and cannot update it). **T-DOC-049** uploads its 20,971,529-byte file through the API.
 * - **Single-hit pagers** (T-DOC-038, -041) are pinned through CF-RG-31, whose fixed text ("Total 1 document filtered from 6")
 *   is inferred from its Expected.
 */

test.describe.configure({ mode: 'default' });

interface World {
  kor1: { id: string; code: string };
  kor2: { id: string; code: string };
  orderId: string;
}
const worlds = new Map<string, World>();

const listTenant = docTenant('list', ['admin', 'site', 'proc', 'finance', 'accountant'], async (t) => {
  const kor1 = await literalProject(t, 'KOR-01', 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
  const kor2 = await literalProject(t, 'KOR-02', 'Whitefield lab fit-out', 'Sahyadri Labs Pvt Ltd');
  const admin = asApi(userOf(t, 'admin'));
  const meenakshi = await inviteStaff(admin, `meenakshi.${t.slug}@regress.example`, ['site'], 'Meenakshi Iyer');
  const her = asApi(meenakshi);
  // she joined after the projects were made: on their teams too (ADR-0018)
  await teamUp(kor1.id);
  await teamUp(kor2.id);
  const site = asApi(userOf(t, 'site'));
  const vendor = await makeVendor(t, 'T-DOC-list', 'Kaveri Buildcon Pvt Ltd');
  const order = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, projectId: kor1.id, lines: [L2] });
  await uploadDoc(her, { fileName: AGREEMENT, bytes: pdf(40_000, 'list:agreement'), entityType: 'project', entityId: kor1.id });
  await uploadDoc(her, { fileName: GFC, bytes: pdf(120_000, 'list:gfc'), entityType: 'project', entityId: kor1.id });
  await uploadDoc(her, { fileName: RCP, bytes: pdf(80_000, 'list:rcp'), entityType: 'project', entityId: kor1.id });
  await uploadDoc(site, { fileName: 'GFC-A-102 rev 1.pdf', bytes: pdf(50_000, 'list:gfc2'), entityType: 'project', entityId: kor1.id });
  await uploadDoc(site, { fileName: 'Whitefield lab photo.pdf', bytes: pdf(30_000, 'list:photo'), entityType: 'project', entityId: kor2.id });
  // on no project: filed by a login that sees every project (a scoped login is refused it, ADR-0018)
  await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: 'PO quote.pdf', bytes: pdf(30_000, 'list:quote'), entityType: 'purchase_order', entityId: order.id });
  worlds.set(t.id, { kor1, kor2, orderId: order.id });
});
const literalTenant = docTenant('literal', ['admin', 'site'], async (t) => {
  const prj = await literalProject(t, 'KOR-01', 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
  const site = asApi(userOf(t, 'site'));
  for (const [name, seed] of [[AGREEMENT, 'a'], [GFC, 'g'], [RCP, 'r']] as const) {
    await uploadDoc(site, { fileName: name, bytes: pdf(30_000, `literal:${seed}`), entityType: 'project', entityId: prj.id });
  }
});
const pageTenant = docTenant('page', ['admin', 'site'], async (t) => {
  const prj = await literalProject(t, 'KOR-01', 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
  const site = asApi(userOf(t, 'site'));
  for (let n = 1; n <= 55; n += 1) {
    const label = String(n).padStart(2, '0');
    await uploadDoc(site, { fileName: `Drawing ${label}.pdf`, bytes: pdf(2_000, `page:${label}`), entityType: 'project', entityId: prj.id });
  }
});
const miscTenant = docTenant('misc', ['admin', 'site', 'accountant']);

test.beforeAll(async () => {
  // four tenants are provisioned in this hook, each of which may wait out the platform's provisioning ceiling, and the page
  // tenant's seed uploads 55 files (three requests each)
  test.setTimeout(PROVISION * 4);
  await listTenant();
  await literalTenant();
  await pageTenant();
  await miscTenant();
});

async function world(): Promise<{ t: Awaited<ReturnType<typeof listTenant>>; w: World }> {
  const t = await listTenant();
  const w = worlds.get(t.id);
  if (w === undefined) throw new Error('the list tenant was seeded in another process');
  return { t, w };
}

/** What the API counts for a query, as the screen's own search sends it. */
async function apiCount(who: ReturnType<typeof asApi>, query: string): Promise<number> {
  return expectStatus(await who.get<{ count: number }>(`${WF}/documents?${query}`), 200, `list ${query}`).count;
}

/** A pager over exactly one match: "Total 1 documents" today (CF-RG-31), "Total 1 document" once fixed (its Expected). */
async function expectOneHit(page: Page, filteredFrom: number): Promise<void> {
  await bugOnPage(page, 'CF-RG-31', {
    symptom: async () => {
      expect(await pagerLine(page)).toBe(`Total 1 documents filtered from ${String(filteredFrom)} · 50 per page · 1–1`);
    },
    fixed: async () => {
      expect(await pagerLine(page)).toBe(`Total 1 document filtered from ${String(filteredFrom)} · 50 per page · 1–1`);
    },
  });
}

test('T-DOC-038 · Documents L2: name, partial, case and a miss', async ({ asUser }) => {
  const { t } = await world();
  const admin = asApi(userOf(t, 'admin'));
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  const cases: Array<[string, string[]]> = [
    ['GFC', ['GFC-A-101 rev 2.pdf', 'GFC-A-102 rev 1.pdf']],
    ['rcp', ['RCP ceiling.pdf']],
    ['AGREEMENT', ['Agreement signed.pdf']],
  ];
  for (const [text, expected] of cases) {
    await searchFor(page, text);
    expect((await listedNames(page)).sort(), text).toEqual(expected);
    expect(expected.length, text).toBe(await apiCount(admin, `q=${encodeURIComponent(text)}`));
    if (expected.length === 2) expect(await pagerLine(page)).toBe('Total 2 documents filtered from 6 · 50 per page · 1–2');
    else await expectOneHit(page, 6);
  }
  await searchFor(page, 'zzz');
  await expect(page.locator('main .empty')).toContainText('No document matches this filter');
  expect(await apiCount(admin, 'q=zzz')).toBe(0);
  await expectNotThrottled(page);
});

test('T-DOC-039 · Documents L2: search by who uploaded', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t } = await world();
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  await expect(page.getByPlaceholder('Name, folder or who uploaded')).toBeVisible();
  await searchFor(page, 'Meenakshi');
  await expectNotThrottled(page);
  await bugOnPage(page, 'D-09', {
    symptom: async () => {
      await expect(page.locator('main .empty')).toContainText('No document matches this filter');
    },
    fixed: async () => {
      expect((await listedNames(page)).sort()).toEqual([AGREEMENT, GFC, RCP].sort());
    },
  });
});

test('T-DOC-040 · Documents L2: % and _ match literally', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await literalTenant();
  const total = await docCount(t);
  expect(total).toBe(3);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  await expect(page.locator('main ul.docs > li')).toHaveCount(3);
  for (const text of ['%', '_']) {
    await searchFor(page, text);
    await expectNotThrottled(page);
    await bugOnPage(page, 'D-10', {
      symptom: async () => {
        // every file matches, as if the wildcard were the search
        await expect(rows(page)).toHaveCount(3);
        expect(await pagerLine(page)).toBe('Total 3 documents filtered from 3 · 50 per page · 1–3');
      },
      fixed: async () => {
        await expect(page.locator('main .empty')).toContainText('No document matches this filter');
      },
    });
  }
});

test('T-DOC-041 · Documents L3: the Folder filter, in the firm\'s words', async ({ asUser }) => {
  const { t } = await world();
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  // the page has rendered its rows before the options are read
  expect((await listedNames(page)).length).toBe(6);
  const options = await page.locator('main #f-folder option').allTextContents();
  expect(options).toEqual(['All', 'Projects', 'Orders']);
  await chooseFilter(page, 'Folder', { label: 'Orders' });
  expect(await listedNames(page)).toEqual(['PO quote.pdf']);
  await expect(chip(page, 'Folder').locator('b')).toHaveText('Orders');
  await expectOneHit(page, 6);
  await chooseFilter(page, 'Folder', { label: 'Projects' });
  expect((await listedNames(page)).sort()).toEqual([AGREEMENT, GFC, 'GFC-A-102 rev 1.pdf', RCP, 'Whitefield lab photo.pdf'].sort());
  await expect(chip(page, 'Folder').locator('b')).toHaveText('Projects');
  await expectNotThrottled(page);
});

test('T-DOC-042 · Documents L3: the Project filter at the firm level', async ({ asUser }) => {
  const { t } = await world();
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  expect((await listedNames(page)).length).toBe(6);
  const options = await page.locator('main #f-project option').allTextContents();
  expect(options[0]).toBe('All');
  expect(options.slice(1).sort()).toEqual(['KOR-01', 'KOR-02']);
  await chooseFilter(page, 'Project', { label: 'KOR-02' });
  expect(await listedNames(page)).toEqual(['Whitefield lab photo.pdf']);
  await expect(chip(page, 'Project').locator('b')).toHaveText('KOR-02');
  await chooseFilter(page, 'Project', { label: 'KOR-01' });
  // the order's quote is KOR-01's too since its project is stamped from the order it is filed on (O-08, as 0105 meant)
  expect((await listedNames(page)).sort()).toEqual([AGREEMENT, GFC, 'GFC-A-102 rev 1.pdf', RCP, 'PO quote.pdf'].sort());
  await expectNotThrottled(page);
});

test('T-DOC-043 · Documents L3: combined, with "filtered from"', async ({ asUser }) => {
  const { t, w } = await world();
  const admin = asApi(userOf(t, 'admin'));
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  await chooseFilter(page, 'Folder', { label: 'Projects' });
  await chooseFilter(page, 'Project', { label: 'KOR-01' });
  await searchFor(page, 'GFC');
  expect((await listedNames(page)).sort()).toEqual([GFC, 'GFC-A-102 rev 1.pdf']);
  const shown = await pagerLine(page);
  expect(shown).toBe('Total 2 documents filtered from 6 · 50 per page · 1–2');
  expect(await apiCount(admin, `folder=project&projectId=${w.kor1.id}&q=GFC`)).toBe(2);
  await expect(page.locator('main .chips .tag')).toHaveCount(3);
  await expectNotThrottled(page);
});

test('T-DOC-044 · Documents L5: paging over 55 files', async ({ asUser }) => {
  const t = await pageTenant();
  const admin = asApi(userOf(t, 'admin'));
  expect(await docCount(t)).toBe(55);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  const name = (n: number): string => `Drawing ${String(n).padStart(2, '0')}.pdf`;
  // a disabled arrow has no href, so it is not a link by role
  const next = (p: Page) => p.locator('main nav[aria-label="Pages"] a[aria-label="Next page"]');
  const prev = (p: Page) => p.locator('main nav[aria-label="Pages"] a[aria-label="Previous page"]');
  const seen: string[] = [];
  // 50 a page: newest first, so Drawing 55 leads
  expect(await pagerLine(page)).toBe('Total 55 documents · 50 per page · 1–50');
  let names = await listedNames(page);
  expect(names).toEqual(Array.from({ length: 50 }, (_, i) => name(55 - i)));
  seen.push(...names);
  await expect(prev(page)).toHaveAttribute('aria-disabled', 'true');
  const nextHref = (await next(page).getAttribute('href')) ?? '';
  await goesTo(page, () => next(page).click());
  expect(await pagerLine(page)).toBe('Total 55 documents · 50 per page · 51–55');
  names = await listedNames(page);
  expect(names).toEqual([5, 4, 3, 2, 1].map(name));
  seen.push(...names);
  await expect(next(page)).toHaveAttribute('aria-disabled', 'true');
  expect(new Set(seen).size).toBe(55);
  // Previous returns to the first window
  await goesTo(page, () => prev(page).click());
  expect(await pagerLine(page)).toBe('Total 55 documents · 50 per page · 1–50');
  expect(await listedNames(page)).toEqual(Array.from({ length: 50 }, (_, i) => name(55 - i)));
  // a deep link to the second window
  await page.goto(nextHref);
  expect(await pagerLine(page)).toBe('Total 55 documents · 50 per page · 51–55');
  expect(await listedNames(page)).toEqual([5, 4, 3, 2, 1].map(name));
  // 25 a page: three windows, no file twice
  await page.goto(`${VAULT}?limit=25`);
  const windows: string[][] = [];
  for (const [from, to] of [[1, 25], [26, 50], [51, 55]] as const) {
    expect(await pagerLine(page)).toBe(`Total 55 documents · 25 per page · ${String(from)}–${String(to)}`);
    windows.push(await listedNames(page));
    if (to < 55) await goesTo(page, () => next(page).click());
  }
  expect(windows.map((w) => w.length)).toEqual([25, 25, 5]);
  expect(new Set(windows.flat()).size).toBe(55);
  // and the API's own cursors agree
  const first = expectStatus(await admin.get<{ items: Array<{ fileName: string }>; nextCursor: string | null; count: number }>(`${WF}/documents?limit=50`), 200, 'page 1');
  expect(first.count).toBe(55);
  expect(first.items.map((i) => i.fileName)).toEqual(Array.from({ length: 50 }, (_, i) => name(55 - i)));
  await expectNotThrottled(page);
});

test('T-DOC-045 · Documents L6: a new upload appears first, dated in IST', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await miscTenant();
  const name = `Evening ${testId}.pdf`;
  const site = userOf(t, 'site');
  const vendor = await makeVendor(t, testId, 'Kaveri Buildcon Pvt Ltd');
  const id = randomUUID();
  // 20:00 UTC yesterday is 01:30 IST today: the two calendars name different days
  await sqlFixture(
    'the API cannot back-date a document, and the app role may insert but not update; a row made at 20:00 UTC fixes the UTC/IST disagreement of O-14',
    t.id,
    `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by, created_at)
     VALUES ($1::text::uuid, $2::uuid, 'vendor', $3, $4, 'application/pdf', 1000, $5, 'tenants/' || $1::text || '/documents/' || $2::text, $6::uuid,
             (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '1 day' + interval '20 hours') AT TIME ZONE 'UTC')`,
    [id, vendor.id, name, 'a'.repeat(64), await principalId(t, site)],
  );
  const ist = await istDay(t, id);
  const utc = await utcDay(t, id);
  expect(ist).not.toBe(utc);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, `${VAULT}?q=${encodeURIComponent(testId)}`);
  await expect(rowOf(page, name)).toHaveCount(1);
  const printed = ((await rowOf(page, name).locator('> span').last().textContent()) ?? '').trim();
  await expectNotThrottled(page);
  await bugOnPage(page, 'O-14', {
    symptom: async () => {
      expect(printed).toBe(utc);
    },
    fixed: async () => {
      expect(printed).toBe(ist);
    },
  });
  // a fresh upload leads the list
  // on no project: filed by a login that sees every project (a scoped login is refused it, ADR-0018)
  const fresh = await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: `Fresh ${testId}.pdf`, bytes: pdf(3_000, testId), entityType: 'vendor', entityId: vendor.id });
  await page.goto(VAULT);
  expect((await listedNames(page))[0]).toBe(`Fresh ${testId}.pdf`);
  expect((await docById(t, fresh.id))?.fileName).toBe(`Fresh ${testId}.pdf`);
});

test('T-DOC-047 · Documents: saved views', async ({ asUser, testId }) => {
  const { t } = await world();
  const page = await asUser(userOf(t, 'admin'));
  const name = `Project files ${testId}`;
  await open(page, VAULT);
  await chooseFilter(page, 'Folder', { label: 'Projects' });
  await saveCurrentAsView(page, name);
  await expect(page).toHaveURL(/\/documents\?view=/);
  expect((await savedViewsOf(t, 'documents')).filter((v) => v.name === name)).toEqual([{ name, criteria: { folder: 'project' } }]);
  // reopen it from the title menu
  await open(page, VAULT);
  expect((await listedNames(page)).length).toBe(6);
  await openViewsMenu(page);
  await goesTo(page, () => viewsMenu(page).getByRole('option', { name, exact: false }).click());
  await expect(page.locator('main header.pgh h1.pt')).toContainText(name);
  expect((await listedNames(page)).sort()).toEqual([AGREEMENT, GFC, 'GFC-A-102 rev 1.pdf', RCP, 'Whitefield lab photo.pdf'].sort());
  await expect(chip(page, 'Folder').locator('b')).toHaveText('Projects');
  await expectNotThrottled(page);
});

test('T-DOC-048 · Documents: a chip\'s × under a saved view', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t } = await world();
  const page = await asUser(userOf(t, 'admin'));
  await open(page, VAULT);
  await chooseFilter(page, 'Folder', { label: 'Orders' });
  await saveCurrentAsView(page, `Orders only ${testId}`);
  await expect(page).toHaveURL(/\/documents\?view=/);
  expect(await listedNames(page)).toEqual(['PO quote.pdf']);
  // the link may lead back to the same address (that is the bug), so the load is awaited, not a change of URL
  const loaded = page.waitForResponse((r) => r.request().isNavigationRequest() && r.url().includes('/documents'));
  await page.locator('main .chips .tag').getByRole('link', { name: 'Remove the filter Folder: Orders' }).click();
  await loaded;
  await page.waitForLoadState('load');
  await expectNotThrottled(page);
  await bugOnPage(page, 'CF-CRM-11', {
    symptom: async () => {
      await expect(page.locator('main .chips .tag')).toContainText('Orders');
      expect(await listedNames(page)).toEqual(['PO quote.pdf']);
    },
    fixed: async () => {
      await expect(page.locator('main .chips')).toHaveCount(0);
      expect((await listedNames(page)).length).toBe(6);
    },
  });
});

test('T-DOC-049 · Sizes read as a person reads them', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await miscTenant();
  const name = `Large ${testId}.pdf`;
  const bytes = pdf(20_971_529, testId);
  const vendor = await makeVendor(t, testId, 'Kaveri Buildcon Pvt Ltd');
  const doc = await uploadDoc(asApi(userOf(t, 'accountant')), { fileName: name, bytes, entityType: 'vendor', entityId: vendor.id });
  expect(doc.sizeBytes).toBe(20_971_529);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, `${VAULT}?q=${encodeURIComponent(testId)}`);
  const detail = detailOf(rowOf(page, name));
  await expect(detail).toBeVisible();
  await expectNotThrottled(page);
  // today "20971529 bytes"; once fixed "20 MB", the log's own example
  await expectDetails(page, [{ detail, type: 'application/pdf', bytes: 20_971_529, tail: `vendor ${vendor.id.slice(0, 8)}`, pin: '20 MB' }]);
  expect((await docsNamed(t, name)).length).toBe(1);
});
