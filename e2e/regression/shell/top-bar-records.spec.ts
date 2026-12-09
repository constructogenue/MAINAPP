import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION, extraUser, makeProject, makeVendor, moveProject, open, ownTenantOnce, principalId, raiseOrder, readMenu, searchBox, searchLabels, searchResults, switcherButton, switcherDialog, topBar, typeSearch, userOf, type ProjectRef } from './_helpers';
import { pageHydrated } from '../support/hydration';
import { PROVISION as MONEY_PROVISION, RS, buildWorld, extraStaff, fxBill, payOk, raiseInvoiceApi } from '../money/_helpers';
import { todayIST } from '../support/ids';

/**
 * The top bar over a tenant's records: the project switcher, the history
 * popover and the search's record hits.
 *
 * Plan deviation (fixture): the plan runs these on the pool. The switcher and
 * the search read `listProjects?limit=200`, and the counts, the "Finished · n"
 * fold, "PO-0001" and "the first Records option" are tenant-wide facts — so
 * (review rule 5) they run in a tenant of their own, seeded once with five
 * projects, one of them handed over, and the manager on two teams.
 */

test.describe.configure({ mode: 'default' });

interface Seeded {
  readonly wfd: ProjectRef;
  readonly krm: ProjectRef;
  readonly itp: ProjectRef;
  readonly mlw: ProjectRef;
  readonly ylh: ProjectRef;
}

const records = ownTenantOnce<Seeded>('records', ['admin', 'manager', 'proc', 'designer', 'director'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  const wfd = await makeProject(admin, { code: 'WFD-01', name: 'Whitefield Dental Clinic fit-out', clientName: 'Prestige Estates Projects Limited' });
  const krm = await makeProject(admin, { code: 'KRM-02', name: 'Koramangala co-working floor', clientName: 'Embassy Office Parks REIT' });
  const itp = await makeProject(admin, { code: 'ITP-03', name: 'ITPL tower 3 cafeteria', clientName: 'Bagmane Developers Private Limited' });
  const mlw = await makeProject(admin, { code: 'MLW-04', name: 'Malleswaram boutique showroom', clientName: 'Salarpuria Sattva Group' });
  const ylh = await makeProject(admin, { code: 'YLH-05', name: 'Yelahanka villa interiors', clientName: 'Total Environment Building Systems' });
  // T-SHELL-054's builder: one project moved to handed over, through the API
  await moveProject(admin, ylh.id, ['won', 'in_progress', 'handed_over']);
  const manager = await principalId(tenant, userOf(tenant, 'manager'));
  // the director sees every project and is on two: the switcher's Mine and All active (T-SHELL-047). The manager
  // reaches only the projects whose team it is on (ADR-0018), which the helper's project puts it on
  const director = await principalId(tenant, userOf(tenant, 'director'));
  for (const p of [wfd, krm]) {
    expectStatus(await admin.post(`/api/v1/projects/${p.id}/team`, { principalId: director, designation: 'Director' }), 201, `put the director on ${p.code}`);
    expectStatus(await admin.post(`/api/v1/projects/${p.id}/team`, { principalId: manager, designation: 'Project manager' }), 201, `put the manager on ${p.code}`);
  }
  return { wfd, krm, itp, mlw, ylh };
});

/** Open a record's page and wait for the note that it was opened: the page's own server action, a fetch POST to its URL. */
async function openNoted(page: Page, path: string): Promise<void> {
  const noted = page.waitForResponse((r) => {
    const request = r.request();
    return request.method() === 'POST' && request.headers()['next-action'] !== undefined && new URL(r.url()).pathname === path;
  });
  await open(page, path);
  expect((await noted).status()).toBe(200);
}

async function openSwitcher(page: Page): Promise<void> {
  await switcherButton(page).click();
  await expect(switcherDialog(page)).toBeVisible();
}

/** The listbox's option ids (`all` or a project id), in order. */
async function optionIds(page: Page): Promise<string[]> {
  const ids = await switcherDialog(page).getByRole('option').evaluateAll((els) => els.map((e) => e.id));
  return ids.map((id) => id.slice(id.lastIndexOf('-o-') + 3));
}

async function activeId(page: Page): Promise<string> {
  const v = (await switcherDialog(page).getByRole('combobox', { name: 'Find a project' }).getAttribute('aria-activedescendant')) ?? '';
  return v.slice(v.lastIndexOf('-o-') + 3);
}

test('T-SHELL-047 · The scope switcher opens', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const res = await api(userOf(tenant, 'director')).get<{ count: number; items: unknown[] }>('/api/v1/projects?limit=200');
  expect(res.status).toBe(200);
  expect(res.body.count).toBe(5);
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/');
  await topBar(page).getByRole('button', { name: 'Working across all projects. Choose a project' }).click();
  const dialog = switcherDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: 'Find a project' })).toBeFocused();
  await expect(dialog.getByRole('option').first()).toHaveText(`All projects${String(res.body.count)} projects you can see`);
  await expect(dialog.locator('.og')).toHaveText(['Mine', 'All active']);
  // a login that reaches only its own projects has them all under Mine: there is no other project for it (ADR-0018)
  const own = await asUser(userOf(tenant, 'manager'));
  await open(own, '/');
  await topBar(own).getByRole('button', { name: 'Working across all projects. Choose a project' }).click();
  await expect(switcherDialog(own).locator('.og')).toHaveText(['Mine']);
});

test('T-SHELL-048 · Switcher: choosing a project changes the sidebar', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/');
  await openSwitcher(page);
  await switcherDialog(page).getByRole('option').filter({ hasText: data.wfd.code }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${data.wfd.id}$`));
  const button = switcherButton(page);
  await expect(button.locator('.sc')).toHaveText(data.wfd.code);
  await expect(button.locator('.sn')).toHaveText(`· ${data.wfd.name}`);
  await expect(button).toHaveAttribute('aria-label', `Working in ${data.wfd.code}, ${data.wfd.name}. Change project`);
  expect((await readMenu(page))[0]).toBe('◂ All projects');
  await page.reload();
  await expect(switcherButton(page)).toHaveAttribute('aria-label', `Working in ${data.wfd.code}, ${data.wfd.name}. Change project`);
});

test('T-SHELL-049 · Switcher: keyboard navigation', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/');
  await openSwitcher(page);
  const listed = await optionIds(page);
  expect(listed[0]).toBe('all');
  const second = listed[2];
  if (second === undefined) throw new Error(`fewer than two projects listed: ${listed.join(',')}`);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  expect(await activeId(page)).toBe(second);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/projects/${second}$`));
  await pageHydrated(page);
  await openSwitcher(page);
  const again = await optionIds(page);
  await page.keyboard.press('End');
  expect(await activeId(page)).toBe(again[again.length - 1]);
  await page.keyboard.press('Home');
  expect(await activeId(page)).toBe(again[0]);
});

test('T-SHELL-050 · Switcher: Escape returns focus and does not navigate', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/documents');
  const before = page.url();
  await openSwitcher(page);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(switcherDialog(page)).toHaveCount(0);
  await expect(switcherButton(page)).toBeFocused();
  expect(page.url()).toBe(before);
});

test('T-SHELL-051 · Switcher: the filter matches code, name and client, in any case', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/');
  await openSwitcher(page);
  const find = switcherDialog(page).getByRole('combobox', { name: 'Find a project' });
  for (const [typed, marked] of [
    ['prestige', 'Prestige'],
    ['WFD', 'WFD'],
    ['dental', 'Dental'],
  ] as const) {
    await find.fill(typed);
    const row = switcherDialog(page).getByRole('option').filter({ hasText: data.wfd.code });
    await expect(row, typed).toHaveCount(1);
    await expect(row.locator('mark'), typed).toHaveText(marked);
  }
  // "prestige" matches only the client of WFD-01
  await find.fill('prestige');
  expect(await optionIds(page)).toEqual([data.wfd.id]);
});

test('T-SHELL-052 · Switcher: no match', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/');
  await openSwitcher(page);
  await switcherDialog(page).getByRole('combobox', { name: 'Find a project' }).fill('zzqx');
  const status = switcherDialog(page).getByRole('status');
  await expect(status).toHaveText('No project matches “zzqx”.Codes, project names and clients are searched. A project you cannot open is not listed.');
  await expect(switcherDialog(page).getByRole('option')).toHaveCount(0);
});

test('T-SHELL-053 · Switcher: Enter right after typing does nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'manager'));
  // plainly: ArrowDown then Enter opens the first match
  await open(page, '/');
  await openSwitcher(page);
  const find = switcherDialog(page).getByRole('combobox', { name: 'Find a project' });
  await find.fill('W');
  const firstMatch = (await optionIds(page))[0];
  if (firstMatch === undefined) throw new Error('"W" matched no project');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/projects/${firstMatch}$`));

  await open(page, '/');
  await openSwitcher(page);
  await switcherDialog(page).getByRole('combobox', { name: 'Find a project' }).fill('W');
  const before = page.url();
  await page.keyboard.press('Enter');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-19', {
    symptom: async () => {
      // proving that nothing happened: give a navigation the time it would take
      await page.waitForTimeout(1_000);
      expect(page.url()).toBe(before);
      await expect(switcherDialog(page)).toBeVisible();
    },
    fixed: async () => {
      await expect(page).toHaveURL(new RegExp(`/projects/${firstMatch}$`));
    },
  });
});

test('T-SHELL-054 · Switcher: finished projects are folded away', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  await openSwitcher(page);
  const more = switcherDialog(page).getByRole('button', { name: 'Finished · 1' });
  await expect(more).toBeVisible();
  expect(await optionIds(page)).not.toContain(data.ylh.id);
  await more.click();
  const finished = switcherDialog(page).getByRole('group', { name: 'Finished' });
  await expect(finished).toBeVisible();
  const row = finished.getByRole('option').filter({ hasText: data.ylh.code });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.pill')).toHaveText('Handed over');
});

test('T-SHELL-055 · Switcher footer: All projects and New project', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  await openSwitcher(page);
  await switcherDialog(page).getByRole('link', { name: 'All projects' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await pageHydrated(page);
  await openSwitcher(page);
  await switcherDialog(page).getByRole('link', { name: 'New project' }).click();
  await expect(page).toHaveURL(/\/projects\?new=1$/);
  const form = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^New project$/ }) });
  await expect(form.locator('#new-project form')).toHaveCount(1);
});

test('T-SHELL-056 · Switcher: the "All projects" option returns to the firm', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${data.krm.id}`);
  expect((await readMenu(page))[0]).toBe('◂ All projects');
  await openSwitcher(page);
  await switcherDialog(page).getByRole('option').filter({ hasText: 'projects you can see' }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  const menu = await readMenu(page);
  expect(menu[0]).toBe('Today');
  expect(menu).toContain('Projects (All projects, Documents)');
});

test('T-SHELL-057 · Switcher: an address that names no visible project', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/projects/00000000-0000-4000-8000-000000000000');
  const button = switcherButton(page);
  await expect(button).toHaveText('Project not found');
  await expect(page.locator('header.topbar .scope')).toHaveClass(/\bheld\b/);
  await expect(button).toHaveAttribute('aria-label', /^Project not found\./);
});

test('T-SHELL-058 · History lists what was opened, newest first', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const testId = 'T-SHELL-058';
  // a procurement login of this row's own: the tenant's `proc` opens records in other
  // rows (T-SHELL-063), and once history is recorded those would land in its trail
  const login = await extraUser(tenant, 'proc', 'history');
  const proc = api(login);
  const lead = expectStatus(
    await proc.post<{ id: string }>('/api/v1/projects/leads', { clientName: 'Manyata Tech Park cafeteria', stage: 'lead', estimatedValue: '1850000000', probabilityPct: 10 }),
    201,
    'create lead',
  );
  const vendor = await makeVendor(proc, 'Kalyani Aluminium Systems', testId);
  const order = await raiseOrder(proc, { vendorId: vendor.id });
  const page = await asUser(login);
  // a record page notes that it was opened by a server action of its own, posted once the page is on the screen (CF-RG-10):
  // each open waits for that POST's answer, or the next open can leave the page before the note has landed
  await openNoted(page, `/crm/${lead.id}`);
  await openNoted(page, `/purchase-orders/${order.id}`);
  // the bar's history is read by the layout: reload so it reads after both opens
  await page.reload();
  await pageHydrated(page);
  await topBar(page).getByRole('button', { name: 'Recent history' }).click();
  const pop = topBar(page).getByRole('dialog', { name: 'Recent history' });
  await expect(pop.locator('.menu-t')).toHaveText('Recently opened');
  const entries = pop.getByRole('menuitem');
  const rows = async () =>
    (
      await db.many(
        `SELECT h.record_id::text AS id FROM workflow.recent_history h JOIN identity.principals p ON p.id = h.principal_id
          WHERE h.tenant_id = $1 AND p.email = $2 ORDER BY h.opened_at DESC`,
        [tenant.id, login],
      )
    ).map((r) => r['id']);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-10', {
    // nothing in apps/web calls POST /api/v1/shell/history, so nothing is ever recorded
    symptom: async () => {
      await expect(pop.locator('.menu-none')).toHaveText('Nothing opened yet. The records you open appear here, newest first.');
      await expect(entries).toHaveCount(0);
      expect(await rows()).toEqual([]);
    },
    fixed: async () => {
      await expect(entries).toHaveCount(2);
      await expect(entries.nth(0)).toHaveAttribute('href', `/purchase-orders/${order.id}`);
      await expect(entries.nth(1)).toHaveAttribute('href', `/crm/${lead.id}`);
      expect(await rows()).toEqual([order.id, lead.id]);
    },
  });
});

test('T-SHELL-191 · History lists a vendor, a bill, a tax invoice and a payment voucher opened in their panes, each with its href', async ({ asUser, testId }) => {
  // a money tenant of its own (MONEY_PROVISION), then a bill entered and paid through its chain, an invoice raised, a login
  // invited, and four panes opened one after another, each waited on until the shell's Recent has noted it
  test.setTimeout(MONEY_PROVISION + 240_000);
  const w = await buildWorld('recent', ['admin', 'proc', 'finance', 'director']);
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const voucher = await payOk(w, bill.id, todayIST());
  const invoice = await raiseInvoiceApi(w, { taxable: RS(1_00_000) });
  // a person of this row's own, so no other row's opens are in the trail
  const login = await extraStaff(w, 'director', 'recent panes');
  const page = await asUser(login);
  // each is the page opened the way a person opens it, and its href is the one the page notes (CF-RG-10)
  await openNoted(page, `/vendors/${bill.vendor.id}`);
  const billPane = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined && new URL(r.url()).pathname === '/money/bills');
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(bill.billNumber)}&bill=${bill.id}`);
  expect((await billPane).status()).toBe(200);
  const invoicePane = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined && new URL(r.url()).pathname === '/money/client-billing');
  await open(page, `/money/client-billing?q=${encodeURIComponent(invoice.number)}&invoice=${invoice.id}`);
  expect((await invoicePane).status()).toBe(200);
  const voucherPane = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined && new URL(r.url()).pathname === '/money/payments');
  await open(page, `/money/payments?payment=${voucher.id}`);
  expect((await voucherPane).status()).toBe(200);
  // the bar's history is read by the layout: reload so it reads after every open
  await page.reload();
  await pageHydrated(page);
  await topBar(page).getByRole('button', { name: 'Recent history' }).click();
  const pop = topBar(page).getByRole('dialog', { name: 'Recent history' });
  const entries = pop.getByRole('menuitem');
  await expectNotThrottled(page);
  // newest first; the plain list at /money/bills was no record, so it is not here
  await expect(entries).toHaveCount(4);
  await expect(entries.nth(0)).toHaveAttribute('href', `/money/payments?payment=${voucher.id}`);
  await expect(entries.nth(1)).toHaveAttribute('href', `/projects/${w.project.id}/client-billing?invoice=${invoice.id}`);
  await expect(entries.nth(2)).toHaveAttribute('href', `/money/bills?bill=${bill.id}`);
  await expect(entries.nth(3)).toHaveAttribute('href', `/vendors/${bill.vendor.id}`);
  const stored = await db.many(
    `SELECT h.record_id::text AS id FROM workflow.recent_history h JOIN identity.principals p ON p.id = h.principal_id
      WHERE h.tenant_id = $1 AND p.email = $2 ORDER BY h.opened_at DESC`,
    [w.tenant.id, login],
  );
  expect(stored.map((r) => r['id'])).toEqual([voucher.id, invoice.id, bill.id, bill.vendor.id]);
});

test('T-SHELL-059 · History is empty for a fresh login', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, '/');
  await topBar(page).getByRole('button', { name: 'Recent history' }).click();
  const pop = topBar(page).getByRole('dialog', { name: 'Recent history' });
  await expect(pop.locator('.menu-none')).toHaveText('Nothing opened yet. The records you open appear here, newest first.');
  // While CF-RG-10 is open nothing records history for anyone, so this row passes
  // whether or not "fresh" is honoured; it starts to mean something once the fix
  // lands (the designer of this tenant opens no record in any test).
  if (isOpen('CF-RG-10')) test.info().annotations.push({ type: 'vacuous', description: 'passes only because CF-RG-10 records no history at all' });
});

test('T-SHELL-063 · Search: a record is found by its number, on its list', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const testId = 'T-SHELL-063';
  const proc = api(userOf(tenant, 'proc'));
  // Builder: an order. Plan deviation (typed text): the plan types "po-0001", the
  // tenant's first number; T-SHELL-058 also raises an order in this tenant, so the
  // row types its own order's number, in lower case, whatever the series gave it.
  const vendor = await makeVendor(proc, 'Deccan Glass & Glazing', testId);
  const order = await raiseOrder(proc, { vendorId: vendor.id });
  expect(order.number).toMatch(/^PO-\d{4}$/);
  const typed = order.number.toLowerCase();
  const page = await asUser(userOf(tenant, 'proc'));
  await open(page, '/purchase-orders');
  await expect(searchBox(page)).toHaveAttribute('placeholder', 'Search in Orders ( / )');
  const answered = page.waitForResponse((r) => r.url().includes('/api/search?') && r.url().includes(`q=${typed}`));
  await typeSearch(page, typed);
  const response = await answered;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).searchParams.get('scope')).toBe('orders');
  const body = (await response.json()) as { items: Array<{ title: string; href: string }> };
  expect(body.items).toHaveLength(1);
  expect(body.items[0]?.href).toBe(`/purchase-orders/${order.id}`);
  const first = searchResults(page).getByRole('option').first();
  await expect(first.locator('span')).toHaveText(body.items[0]?.title ?? '');
  await first.dispatchEvent('mousedown');
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${order.id}$`));
});

test('T-SHELL-071 · L3 search: the project scope narrows the screens', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${data.wfd.id}`);
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in ${data.wfd.code} ( / )`);
  await typeSearch(page, 'BOQ');
  const items = searchResults(page).locator('li');
  const texts = await items.evaluateAll((els) => els.map((e) => (e.getAttribute('role') === 'option' ? `opt:${e.querySelector('span')?.textContent ?? ''}` : `sep:${e.textContent ?? ''}`)));
  // Plan deviation (exact list): by design (`search.tsx`, "what the scope holds first,
  // then the rest of everything under Elsewhere") the other project's BOQ is not
  // absent — it is listed only after the "Elsewhere:" separator. The scope's own part
  // holds WFD-01's BOQ and never KRM-02's.
  const sep = texts.findIndex((t) => t.startsWith('sep:'));
  const scoped = sep === -1 ? texts : texts.slice(0, sep);
  expect(scoped).toContain(`opt:${data.wfd.code} · BOQ`);
  expect(scoped).not.toContain(`opt:${data.krm.code} · BOQ`);
  expect(texts[sep]).toBe('sep:Elsewhere:');
  // cycle the scope to everything: KRM-02's BOQ is an ordinary match, no separator
  await searchBox(page).press('Escape');
  await topBar(page).getByRole('button', { name: /^Choose where to search/ }).click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', 'Search everything ( / )');
  await typeSearch(page, 'BOQ');
  await expect(searchResults(page).locator('li.none')).toHaveCount(0);
  expect(await searchLabels(page)).toContain(`${data.krm.code} · BOQ`);
});

test('T-SHELL-073 · L5 search: at most 12 results', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  await typeSearch(page, 'a');
  await expect(searchResults(page).getByRole('option')).toHaveCount(12);
});

test('T-SHELL-074 · L6 search: a new record is found', async ({ asUser, testId }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await records();
  const proc = api(userOf(tenant, 'proc'));
  const vendor = await makeVendor(proc, `Sthapatya Glass & Aluminium · ${testId}`, testId);
  const page = await asUser(userOf(tenant, 'proc'));
  await open(page, '/vendors');
  const answered = page.waitForResponse((r) => r.url().includes('/api/search?') && r.url().includes('q=sthapatya'));
  await typeSearch(page, 'sthapatya');
  const response = await answered;
  const body = (await response.json()) as { items: Array<{ title: string; href: string }> };
  expect(body.items).toHaveLength(1);
  expect(body.items[0]?.href).toBe(`/vendors/${vendor.id}`);
  await expect(searchResults(page).getByRole('option').first().locator('span')).toHaveText(vendor.name);
});
