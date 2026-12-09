import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { rerouteActionsToDead } from '../support/dead-api';
import { db, sqlFixture } from '../support/db';
import { DEAD_ORIGIN, ORIGIN } from '../support/env';
import { freshTenant } from '../support/tenants';
import { uniqueCode, uniqueName } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { API_DOWN, STANDARD_TYPED, drawer, fillLead, openNewLead, refusal as leadRefusal, field as leadField } from '../crm/_helpers-a';
import { choose, isStorage, openUpload, pdf, pressUpload, projectVault, uploadForm } from '../documents/_helpers';
import { refusalOf } from '../stock/_helpers';
import { makeVendor as shellVendor, searchResults, typeSearch, searchBox, topBar } from '../shell/_helpers';
import { OPERATOR } from '../admin/_helpers';
import { registerForm } from '../vendors/_helpers';
import { makeProject } from '../orders/_helpers';
import {
  ERROR_PAGE,
  PROVISION,
  UNREACHABLE,
  UNREACHABLE_BODY,
  asApi,
  clientDesk,
  leadTenant,
  open,
  userOf,
  vendorSide,
} from './_helpers-a';

/**
 * T-NFR-071 to -081: the network failing under the apps. The apps call the API from their servers, so "the API is down" is
 * the dead-API copy of the app (plan §6), a form's own action is replayed to that copy (`rerouteActionsToDead`), and
 * what the browser itself fetches (the storage upload, `/api/search`) is failed with `page.route`. No container is stopped.
 */

// the hook may provision a tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the invites)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await leadTenant();
});

// ------------------------------------------------------------------- 071 --

async function expectUnreachablePage(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator('main .empty .es-h')).toHaveText(UNREACHABLE);
  await expect(page.locator('main .empty p').first()).toHaveText(UNREACHABLE_BODY);
  expect(await page.getByText(ERROR_PAGE).count(), `${path} is not the error page`).toBe(0);
}

test('T-NFR-071 · web on a dead API: Today and a list render "The API is not reachable"', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  for (const path of ['/', '/purchase-orders']) {
    await expectUnreachablePage(page, path);
    // the shell survives: the top bar and the sidebar are drawn around the message
    await expect(topBar(page)).toBeVisible();
    await expect(page.locator('aside.side')).toBeVisible();
  }
  await expectNotThrottled(page);
});

// ------------------------------------------------------------------- 072 --

test('T-NFR-072 · web on a dead API: submitting New lead says not reachable and keeps the typed text', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await leadTenant();
  const page = await asUser(userOf(t, 'admin'));
  await open(page, '/crm');
  const d = await openNewLead(page);
  const client = uniqueName('Tarangini Biotech Private Limited', 'T-NFR-072');
  await fillLead(d, { ...STANDARD_TYPED, clientName: client });
  // the action is answered by the dead-API copy of the staff app (`rerouteActionsToDead`)
  await rerouteActionsToDead(page, 'web');
  await d.getByRole('button', { name: 'Add to pipeline' }).click();
  await expect(leadRefusal(d).locator('strong.t')).toHaveText(API_DOWN);
  await expect(leadRefusal(d).locator('p')).toHaveText('Nothing was saved.');
  // the drawer and the page survive, and nothing was written
  await expect(drawer(page)).toBeVisible();
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [t.id, client]))).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      await expect(leadField(d, 'clientName')).toHaveValue('');
      await expect(leadField(d, 'contactName')).toHaveValue('');
    },
    fixed: async () => {
      await expect(leadField(d, 'clientName')).toHaveValue(client);
      await expect(leadField(d, 'contactName')).toHaveValue(STANDARD_TYPED.contactName);
      await expect(leadField(d, 'city')).toHaveValue(STANDARD_TYPED.city);
    },
  });
});

// ------------------------------------------------------------------- 073 --

test('T-NFR-073 · web on a dead API: an export answers 503 in plain words', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  const res = await page.request.get(`${DEAD_ORIGIN.web}/export/bills`);
  expect(res.status()).toBe(503);
  expect(res.headers()['content-type']).toMatch(/^text\/plain/);
  expect(await res.text()).toBe('The API is not reachable, so nothing was exported.\n');
  // and the live app answers the same address with a file, so the 503 is the dead API's and not a missing route
  const live = await (await asUser(userOf(tenant, 'admin'))).request.get(`${ORIGIN.web}/export/bills`);
  expect(live.status()).toBe(200);
});

// ---------------------------------------------------------- 074, 075, 076 --

test('T-NFR-074 · vendor portal on a dead API', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  const page = await asUser(side.email, 'vendor-portal', { dead: true });
  for (const path of ['/', '/bills', '/payments']) {
    await page.goto(path);
    await expect(page.locator('.empty .es-h'), path).toHaveText(UNREACHABLE);
    await expect(page.locator('.empty p').first(), path).toHaveText(UNREACHABLE_BODY);
    expect(await page.getByText(ERROR_PAGE).count(), `${path} is not the error page`).toBe(0);
    // the portal's own lists are not drawn as empty
    await expect(page.getByText(/^No orders yet$|^Nothing submitted yet$|^Nothing paid yet$/)).toHaveCount(0);
  }
  await expectNotThrottled(page);
});

test('T-NFR-075 · client portal on a dead API', async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const login = await clientDesk(tenant, p.id);
  const page = await asUser(login.email, 'client-portal', { dead: true });
  for (const path of ['/', `/projects/${p.id}`]) {
    await page.goto(path);
    await expect(page.getByText(UNREACHABLE), path).toBeVisible();
    await expect(page.getByText(UNREACHABLE_BODY), path).toBeVisible();
    expect(await page.getByText(ERROR_PAGE).count(), `${path} is not the error page`).toBe(0);
    await expect(page.getByText('No project is linked to this account')).toHaveCount(0);
  }
  await expectNotThrottled(page);
});

test('T-NFR-076 · admin on a dead API: the provisioning log says it could not be read', { tag: ['@bug'] }, async ({ asUser }) => {
  // Plan deviation: on the dead-API copy the console reads the organisations first and, with the whole API away, draws only the
  // page-level unreachable state (`apps/admin/app/(signed-in)/page.tsx:42`), so its "Provisioning events" section is not drawn at
  // all there. What RPT-F-3 is about (the events read failing alone, where the page says "Nothing recorded yet") is reached on the
  // live console instead: a garbage events cursor makes that one read refused while the organisations read succeeds
  // (`/?ecursor=garbage`, as T-ADM-048). `altApi` (`security/_helpers-c.ts`) cannot reach it: it starts a one-off API
  // container, and no API setting fails the events list alone; the admin app's own API address is fixed in its container.
  const dead = await asUser(OPERATOR, 'admin', { dead: true });
  await dead.goto('/');
  await expect(dead.getByText(UNREACHABLE)).toBeVisible();
  await expect(dead.getByText(UNREACHABLE_BODY)).toBeVisible();
  await expect(dead.getByText('Nothing recorded yet')).toHaveCount(0);
  await expect(dead.getByRole('heading', { name: /Provisioning events/ })).toHaveCount(0);
  await expect(dead.locator('table')).toHaveCount(0);
  expect(await dead.getByText(ERROR_PAGE).count()).toBe(0);
  await expectNotThrottled(dead);

  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/?ecursor=garbage');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  const events = page.locator('section').filter({ has: page.getByRole('heading', { name: /^Provisioning events/ }) }).last();
  await expect(events).toBeVisible();
  await expectNotThrottled(page);
  // RPT-F-3 is the admin half alone; CF-PTL-11 also holds the vendor half (Send a bill), which can stay open after the admin
  // half is fixed. So the symptom holds only while RPT-F-3 is open, and CF-PTL-11 closing means both halves are fixed: the
  // empty claim has to go as soon as either closes. The wording of what a fix says ("could not be read") is the fix's.
  if (isOpen('RPT-F-3') && isOpen('CF-PTL-11')) {
    await expect(events.locator('.empty .es-h')).toHaveText('Nothing recorded yet');
  } else {
    await expect(events.getByText('Nothing recorded yet')).toHaveCount(0);
  }
  test.info().annotations.push({ type: 'bug', description: `RPT-F-3 (${isOpen('RPT-F-3') ? 'open' : 'closed'}), CF-PTL-11 (${isOpen('CF-PTL-11') ? 'open' : 'closed'})` });
});

// ---------------------------------------------------------------- 077, 078 --

const named = async (tenantId: string, name: string): Promise<number> =>
  Number(await db.value(`SELECT count(*)::int FROM workflow.documents WHERE tenant_id = $1 AND file_name = $2`, [tenantId, name]));

test('T-NFR-077 · Upload: the browser\'s presigned POST to storage fails', async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const name = `Storage down ${testId}.pdf`;
  const page = await asUser(userOf(tenant, 'site'));
  let hits = 0;
  await openUpload(page, projectVault(p.id));
  await page.route(
    (url) => isStorage(url),
    async (route) => {
      hits += 1;
      await route.abort();
    },
  );
  await choose(page, name, pdf(20_000, testId));
  await pressUpload(page);
  await expect(refusalOf(uploadForm(page))).toHaveText('File storage could not be reached, so nothing was uploaded.');
  expect(hits).toBe(1);
  // nothing is listed, and nothing is registered
  await expect(page.locator('main ul.docs > li').filter({ has: page.getByRole('link', { name, exact: true }) })).toHaveCount(0);
  expect(await named(tenant.id, name)).toBe(0);
  await page.reload();
  // the vault page is drawn again (its heading), so an absent row is the upload that never happened and not a page that failed
  await expect(page.locator('main header.pgh h1.pt')).toBeVisible();
  await expect(page.locator('main ul.docs > li').filter({ has: page.getByRole('link', { name, exact: true }) })).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-NFR-078 · Upload: storage answers 403 (expired form)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const name = `Expired form ${testId}.pdf`;
  const page = await asUser(userOf(tenant, 'site'));
  await openUpload(page, projectVault(p.id));
  let hits = 0;
  await page.route(
    (url) => isStorage(url),
    async (route) => {
      hits += 1;
      await route.fulfill({
        status: 403,
        contentType: 'application/xml',
        body: '<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>',
        headers: { 'access-control-allow-origin': '*' },
      });
    },
  );
  await choose(page, name, pdf(20_000, testId));
  await pressUpload(page);
  const form = uploadForm(page);
  await expect(refusalOf(form)).toBeVisible();
  await expectNotThrottled(page);
  // the plan: an expired form says to try again. Today every 403 is read as a file problem, and the answer names size and type
  await bug('CF-RG-100', {
    symptom: async () => {
      await expect(refusalOf(form)).toHaveText('File storage refused the file: it may be larger or a different type than it said.');
    },
    fixed: async () => {
      await expect(refusalOf(form)).toContainText(/try again/i);
    },
  });
  expect(hits).toBe(1);
  expect(await named(tenant.id, name)).toBe(0);
  await page.reload();
  await expect(page.locator('main header.pgh h1.pt')).toBeVisible();
  await expect(page.locator('main ul.docs > li').filter({ has: page.getByRole('link', { name, exact: true }) })).toHaveCount(0);
});

// ---------------------------------------------------------------- 079, 080 --

test('T-NFR-079 · Search: /api/search fails', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const token = uniqueCode('Quillfeather', testId, 24).replace('-', '');
  const vendor = await shellVendor(asApi(userOf(tenant, 'proc')), `${token} Interiors`, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  // with the read working, the vendor is found (so an absence below is the failure's)
  await typeSearch(page, token.toLowerCase());
  await expect(searchResults(page).getByRole('option', { name: new RegExp(vendor.name) })).toHaveCount(1);
  await searchBox(page).fill('');
  await page.route('**/api/search**', (route) => route.abort());
  const failed = page.waitForEvent('requestfailed', (r) => r.url().includes('/api/search?'));
  await typeSearch(page, token.toLowerCase());
  await failed;
  await expectNotThrottled(page);
  // CF-RG-13 has a server half too (the app's own `/api/search` route answered 200 `{items: []}` when its read of the API
  // failed; since the fix it answers 502 or 503 with `unsearchable`, T-SHELL-189 on the dead copy); this row fails the
  // browser's own fetch, which is the half a browser can reach
  await bug('CF-RG-13', {
    symptom: async () => {
      await expect(searchResults(page).getByRole('option')).toHaveText([`Nothing matches “${token.toLowerCase()}” — try a screen, a project code or a setting.`]);
    },
    // a fix words its own error; what every fix shares is that the empty claim goes
    fixed: async () => {
      await expect(searchResults(page)).not.toContainText('Nothing matches');
    },
  });
});

test('T-NFR-080 · Search: /api/search slow (3 s)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  // The slow answer is held by the test until the checks are done, so nothing depends on a 3 s clock. Query A's answer lands
  // and its records show; query B is typed and its answer held. CF-RG-104: the search draws no loading state and keeps A's
  // records listed under B while B is pending. Then B's answer arrives, and only B's records are shown.
  const token = uniqueCode('Quillfeather', testId, 24).replace('-', '').toLowerCase();
  const staff = asApi(userOf(tenant, 'proc'));
  const alpha = await shellVendor(staff, `${token} Alpha Traders`, `${testId}a`);
  const beta = await shellVendor(staff, `${token} Beta Traders`, `${testId}b`);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const queryA = token;
  const queryB = `${token} beta`;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route('**/api/search**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') === queryB) {
      held = true;
      await gate;
    }
    await route.continue();
  });
  const option = (name: string) => searchResults(page).getByRole('option', { name: new RegExp(name) });
  await typeSearch(page, queryA);
  await expect(option(alpha.name)).toHaveCount(1);
  await expect(option(beta.name)).toHaveCount(1);
  // B is typed and its answer is held
  const bAnswered = page.waitForResponse((r) => r.url().includes('/api/search?') && new URL(r.url()).searchParams.get('q') === queryB);
  await searchBox(page).fill(queryB);
  await expect.poll(() => held).toBe(true);
  // a loading state is a live region (`role=status`) or a busy list (`aria-busy`): its wording is the fix's, so none is looked for
  const loading = searchResults(page).locator('[role="status"], [aria-busy="true"]').or(page.locator('.search [aria-busy="true"]'));
  await bug('CF-RG-104', {
    symptom: async () => {
      // A's records are still listed under B's text, first, and nothing says an answer is pending
      await expect(searchResults(page).getByRole('option').first()).toContainText(alpha.name);
      await expect(loading).toHaveCount(0);
    },
    // what every fix shares is that A's records are gone while B is pending
    fixed: async () => {
      await expect(option(alpha.name)).toHaveCount(0);
    },
  });
  // B's answer arrives: once the request has settled, only B's records are shown
  release();
  await bAnswered;
  await expect(option(beta.name)).toHaveCount(1);
  await expect(option(alpha.name)).toHaveCount(0);
  await expectNotThrottled(page);
});

// ------------------------------------------------------------------- 081 --

test('T-NFR-081 · No error or not-found pages in any app', { tag: ['@bug'] }, async ({ asUser, tenant, testId }, testInfo) => {
  const side = await vendorSide(tenant, testId);
  const p = await makeProject(tenant, testId);
  const client = await clientDesk(tenant, p.id);
  const apps = [
    { app: 'web', page: await asUser(userOf(tenant, 'admin')), origin: ORIGIN.web },
    { app: 'vendor-portal', page: await asUser(side.email, 'vendor-portal'), origin: ORIGIN['vendor-portal'] },
    { app: 'client-portal', page: await asUser(client.email, 'client-portal'), origin: ORIGIN['client-portal'] },
    { app: 'admin', page: await asUser(OPERATOR, 'admin'), origin: ORIGIN.admin },
  ] as const;
  const answers: Array<{ app: string; status: number; text: string; links: number }> = [];
  for (const a of apps) {
    const res = await a.page.goto(`${a.origin}/no-such-page`);
    await expectNotThrottled(a.page);
    answers.push({
      app: a.app,
      status: res?.status() ?? 0,
      text: (await a.page.locator('body').innerText()).replace(/\s+/g, ' ').trim(),
      links: await a.page.locator('a[href]').count(),
    });
  }
  // the web app's error page, from a stored row the contract refuses: a subtitle past its 300 characters, which the database
  // allows. The shell reads the person's trail on every page, so every page throws until the row goes.
  const own = await freshTenant(testInfo, ['admin']);
  const staff = await asUser(userOf(own, 'admin'));
  await sqlFixture(
    'the API refuses a subtitle past the contract, and a stored row past it is what makes a page throw',
    own.id,
    `INSERT INTO workflow.recent_history (tenant_id, principal_id, kind, record_id, title, subtitle, href)
     VALUES ($1::text::uuid, $2::uuid, 'task', 'T-NFR-081', 'Planted', $3, '/tasks')`,
    [String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [own.id, userOf(own, 'admin')])), 's'.repeat(301)],
  );
  await staff.goto(`${ORIGIN.web}/`);
  const crash = staff.getByRole('heading', { level: 1, name: 'Something went wrong on our side' });
  await expect(crash).toBeVisible();
  await expect(staff.getByRole('link', { name: 'Go to Today' })).toHaveAttribute('href', '/');
  await sqlFixture('the row this test planted', own.id, `DELETE FROM workflow.recent_history WHERE tenant_id = $1::text::uuid AND record_id = 'T-NFR-081'`);
  // the row gone, Try again brings the page back from the server
  await staff.getByRole('button', { name: 'Try again' }).click();
  await expect(crash).toHaveCount(0);
  await expect(staff.locator('main h1')).toBeVisible();
  await bug('RPT-F-2', {
    // no app has a `not-found.tsx`, `error.tsx` or `global-error.tsx`: Next's own pages answer, with no way back into the product
    symptom: async () => {
      for (const a of answers) {
        expect(a.status, `${a.app} answers a missing page 404`).toBe(404);
        expect(a.text, `${a.app}'s not-found page is Next's own`).toBe('404 This page could not be found.');
        expect(a.links, `${a.app}'s not-found page offers no link back`).toBe(0);
      }
    },
    // the fix is each app's own pages, with a way back; their wording is the fix's, so only what is common is asserted
    fixed: async () => {
      for (const a of answers) {
        expect(a.status, `${a.app} answers a missing page 404`).toBe(404);
        expect(a.text, `${a.app}'s not-found page is its own`).not.toBe('404 This page could not be found.');
        expect(a.links, `${a.app}'s not-found page offers a way back`).toBeGreaterThan(0);
      }
    },
  });
});
