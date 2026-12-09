import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { COOKIE, ORIGIN } from '../support/env';
import { PROVISION_WAIT_MS } from '../support/tenants';
import {
  BHITARANG,
  OPERATOR,
  PLATFORM_REFUSAL,
  SHALINI,
  UNREACHABLE,
  bracket,
  consoleDay,
  ensureOrganisations,
  eventCount,
  eventLines,
  eventsSection,
  field,
  findOrgRow,
  newOrgSection,
  nextLink,
  operatorPrincipalId,
  orgSection,
  orgRow,
  organisationCount,
  pagerCount,
  planForm,
  prevLink,
  rowCells,
} from './_helpers';

/**
 * T-ADM: the console `/` (SCR-001) — the Organisations table and its pager,
 * the Provisioning events list and pager, the standing notices, and the page
 * for a credential that is not an operator's. Nothing here writes.
 *
 * Both lists are deployment-wide and other modules provision tenants while
 * this runs, so every count is checked against the database's count before
 * and after the page rendered (`bracket`), and rows are matched by slug, never
 * by position.
 */

/** Parse a cursor pager's line: "Showing a–b of n <unit>" or "All n <unit>". */
function parsePager(text: string): { from: number; to: number; of: number; unit: string } {
  const windowed = /^Showing (\d+)–(\d+) of (\d+) (\w+)$/.exec(text.trim());
  if (windowed !== null) return { from: Number(windowed[1]), to: Number(windowed[2]), of: Number(windowed[3]), unit: String(windowed[4]) };
  const all = /^All (\d+) (\w+)$/.exec(text.trim());
  if (all !== null) return { from: 1, to: Number(all[1]), of: Number(all[1]), unit: String(all[2]) };
  throw new Error(`not a pager line: "${text}"`);
}

async function pager(scope: Locator): Promise<{ from: number; to: number; of: number; unit: string }> {
  return parsePager(await pagerCount(scope).innerText());
}

interface DirectoryText {
  legalName: string;
  sub: string;
  plan: string;
  tally: string;
  lastActive: string;
}

/**
 * Every organisation as the console should print it, from `tenancy.list_tenants`.
 * Its dates go through `consoleDay` (CF-RG-03: the UTC day while that is open, India's once fixed).
 */
async function directoryAsPrinted(): Promise<Map<string, DirectoryText>> {
  const rows = await db.many(
    `SELECT slug, legal_name, app_origin, plan,
            ${consoleDay('connector_last_seen_at')} AS seen,
            ${consoleDay('last_posted_at')} AS posted,
            ${consoleDay('last_active_at')} AS active
       FROM tenancy.list_tenants($1)`,
    [await operatorPrincipalId()],
  );
  const out = new Map<string, DirectoryText>();
  for (const r of rows) {
    const slug = String(r['slug']);
    out.set(slug, {
      legalName: String(r['legal_name']),
      sub: `${slug} · ${r['app_origin'] === null ? 'no app origin yet' : String(r['app_origin'])}`,
      plan: r['plan'] === null ? '—' : String(r['plan']),
      tally: r['posted'] !== null ? `Posted ${String(r['posted'])}` : r['seen'] !== null ? `Connected ${String(r['seen'])}, nothing posted` : 'Never connected',
      lastActive: r['active'] === null ? 'Not yet' : String(r['active']),
    });
  }
  return out;
}

/**
 * The paging rows (012, 026, 048, 049) need a second window of organisations
 * and of events. A fresh `cog_regress` may hold fewer than 51 of either when
 * this file starts, so it pads once per worker. Every organisation is
 * provisioned through the platform, so it is an event too. The filler goes
 * through the support `provisionTenant`, which is not paced: each one may wait
 * up to PROVISION_WAIT_MS on a throttle, so the ceiling is that per missing
 * organisation (one more for the events), plus its module switches.
 */
test.beforeAll(async () => {
  const missing = Math.max(0, 51 - (await organisationCount())) + 1;
  test.setTimeout(60_000 + missing * (PROVISION_WAIT_MS + 2_000));
  await ensureOrganisations(51);
  for (let i = 0; (await eventCount()) < 51 && i < 30; i += 1) await ensureOrganisations((await organisationCount()) + 1);
  expect(await eventCount()).toBeGreaterThan(50);
});

async function openConsole(asUser: (c: string, a?: 'admin') => Promise<Page>): Promise<Page> {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  return page;
}

test('T-ADM-007 · A tenant credential planted as the admin cookie reads nothing', async ({ asUser }) => {
  const page = await asUser(SHALINI, 'admin');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  await expect(page.locator('header.pgh p.ps')).toHaveText('the back office');
  const refusal = orgSection(page).getByRole('alert');
  await expect(refusal.locator('strong.t')).toHaveText('Refused');
  await expect(refusal.locator('p').first()).toHaveText(PLATFORM_REFUSAL);
  await expect(page.locator('table')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save plan' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create organisation' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'New organisation' })).toHaveCount(0);
});

test('T-ADM-008 · A shared-key credential in the console\'s cookie reaches no screen', async ({ browser }) => {
  // The cookie holds a session or it is nothing, and a shared-key deployment has no console (T-ADM-057). So a shared-key
  // credential in this cookie reaches no screen to print it on.
  const context = await browser.newContext({ baseURL: ORIGIN.admin });
  try {
    await context.addCookies([
      { name: COOKIE.admin, value: 'k3y-must-not-print:ops@construct-o-genie.example', domain: new URL(ORIGIN.admin).hostname, path: '/', httpOnly: true, secure: true, sameSite: 'Strict' },
    ]);
    const page = await context.newPage();
    await page.goto('/');
    await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
    await expect(page.locator('summary.me')).toHaveCount(0);
    expect(await page.content()).not.toContain('k3y-must-not-print');
  } finally {
    await context.close();
  }
});

test('T-ADM-011 · Organisations renders every column from the directory', async ({ asUser }) => {
  const before = await organisationCount();
  const dirBefore = await directoryAsPrinted();
  const page = await openConsole(asUser);
  const dirAfter = await directoryAsPrinted();
  const after = await organisationCount();

  const sub = await page.locator('header.pgh p.ps').innerText();
  const n = Number(/^(\d+) on this deployment$/.exec(sub)?.[1]);
  // deployment-wide count, and other modules provision meanwhile: the page's figure must be one the database held while it rendered
  expect(bracket(before, after)).toContain(n);
  await expect(page.locator('header.pgh').getByRole('link', { name: 'New organisation' })).toBeVisible();
  await expect(orgSection(page).locator('thead th')).toHaveText(['Organisation', 'Plan', 'Tally', 'Last active']);

  // every row on this window, against the function's output read either side of the render
  const rows = orgSection(page).locator('tbody tr');
  const count = await rows.count();
  expect(count).toBe(Math.min(50, n));
  for (let i = 0; i < count; i += 1) {
    const cells = await rowCells(rows.nth(i));
    const slug = cells.sub.split(' · ')[0] ?? '';
    const printed = { legalName: cells.legalName, sub: cells.sub, plan: cells.plan, tally: cells.tally, lastActive: cells.lastActive };
    const candidates = [dirBefore.get(slug), dirAfter.get(slug)].filter((d) => d !== undefined);
    expect(candidates, `row ${slug} is in the directory`).not.toEqual([]);
    expect(candidates, `row ${slug} matches the directory`).toContainEqual(printed);
    if (cells.plan === '—') expect(cells.planTitle).toBe('No plan has been recorded for this organisation.');
  }

  // the demo tenant is among the oldest, so it is on a later page
  const bhitarang = await findOrgRow(page, BHITARANG.slug);
  const cells = await rowCells(bhitarang);
  expect(cells.legalName).toBe('Bhitarang Interiors Private Limited');
  expect(cells.sub).toBe('bhitarang-interiors · http://localhost:3000');
  const expected = (await directoryAsPrinted()).get(BHITARANG.slug);
  expect({ legalName: cells.legalName, sub: cells.sub, plan: cells.plan, tally: cells.tally, lastActive: cells.lastActive }).toEqual(expected);
  if (cells.plan === '—') expect(cells.planTitle).toBe('No plan has been recorded for this organisation.');

  const notices = page.locator('.notice strong.t');
  await expect(notices.filter({ hasText: 'Impersonation is not built' })).toHaveCount(1);
  await expect(notices.filter({ hasText: 'Connector keys are issued by each organisation, not by a GRANT' })).toHaveCount(1);
  await expect(notices.filter({ hasText: 'Connector keys are minted here' })).toHaveCount(0);
  // and what the notice says: the organisation issues them, in its own Settings, and the database's functions are the way in
  const keysNotice = page.locator('.notice').filter({ has: page.locator('strong.t', { hasText: 'Connector keys are issued by each organisation, not by a GRANT' }) });
  await expect(keysNotice).toContainText(
    'An organisation’s administrator issues and revokes its Tally connector keys in Settings › Tally (RPT-A-3), and only someone holding the settings permission can. ' +
      'app_runtime still has no grant on the keys: issuing, listing and revoking go through the database’s own functions, a key reaches only its organisation’s vouchers, ' +
      'it is shown once and stored as its hash, and every issue and revocation is recorded in the organisation’s audit trail.',
  );
});

test('T-ADM-012 · L5: the tenants pager keeps the events window, and the other way round', async ({ asUser }) => {
  // 51 organisations and events are the file's `beforeAll`'s to provide; this test provisions nothing
  const page = await openConsole(asUser);
  const orgs = orgSection(page);
  const events = eventsSection(page);

  const beforeNext = await organisationCount();
  await Promise.all([page.waitForURL(/tcursor=/), nextLink(orgs).click()]);
  const afterNext = await organisationCount();
  const url1 = new URL(page.url());
  expect(url1.searchParams.get('tfrom')).toBe('51');
  const tcursor = url1.searchParams.get('tcursor');
  expect(tcursor).not.toBeNull();
  const p1 = await pager(orgs);
  expect([p1.from, p1.unit]).toEqual([51, 'organisations']);
  expect(p1.to).toBe(50 + (await orgs.locator('tbody tr').count()));
  // deployment-wide count, and other modules provision meanwhile: the page's figure must be one the database held while it rendered
  expect(bracket(beforeNext, afterNext)).toContain(p1.of);

  await Promise.all([page.waitForURL(/ecursor=/), nextLink(events).click()]);
  const url2 = new URL(page.url());
  expect(url2.searchParams.get('efrom')).toBe('51');
  expect(url2.searchParams.get('ecursor')).not.toBeNull();
  expect(url2.searchParams.get('tcursor')).toBe(tcursor);
  expect(url2.searchParams.get('tfrom')).toBe('51');
  const e1 = await pager(events);
  expect([e1.from, e1.unit]).toEqual([51, 'attempts']);

  await Promise.all([page.waitForURL(/tdir=before/), prevLink(orgs).click()]);
  const url3 = new URL(page.url());
  expect(url3.searchParams.get('ecursor')).toBe(url2.searchParams.get('ecursor'));
  expect(url3.searchParams.get('efrom')).toBe('51');
  const p2 = await pager(orgs);
  expect([p2.from, p2.to, p2.unit]).toEqual([1, 50, 'organisations']);
  const e2 = await pager(events);
  expect([e2.from, e2.to]).toEqual([e1.from, e1.to]);

  const tab = await page.context().newPage();
  await tab.goto(page.url());
  const t1 = await pager(orgSection(tab));
  const t2 = await pager(eventsSection(tab));
  expect([t1.from, t1.to]).toEqual([1, 50]);
  expect([t2.from, t2.to]).toEqual([e1.from, e1.to]);
});

test('T-ADM-014 · L7: a refused tenants page is not "No organisations yet"', async ({ asUser }) => {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/?tcursor=garbage');
  const refusal = orgSection(page).getByRole('alert');
  await expect(refusal.locator('strong.t')).toHaveText('The request was not accepted');
  await expect(refusal.locator('p').first()).toHaveText('cursor is not one this list issued');
  await expect(refusal.locator('code')).toContainText('VALIDATION_FAILED');
  await expect(page.getByText('No organisations yet')).toHaveCount(0);

  const res = await api(OPERATOR).get<{ code: string }>('/platform/v1/tenants?cursor=garbage');
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
});

test('T-ADM-015 · L7: the console with the API unreachable', async ({ asUser }) => {
  const page = await asUser(OPERATOR, 'admin', { dead: true });
  await page.goto('/');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('The API is not reachable. Nothing was saved.', { exact: false })).toBeVisible();
  await expect(page.locator('table')).toHaveCount(0);
  // the bar's account menu keeps its Sign out form; the page itself has none
  await expect(page.locator('main form')).toHaveCount(0);
});

test('T-ADM-026 · The plan picker offers only the organisations on the current table page', { tag: ['@bug'] }, async ({ asUser }) => {
  // 51 organisations are the file's `beforeAll`'s to provide; this test provisions nothing
  // The 51st organisation, newest first (the table's order), read BEFORE the page:
  // a tenant created meanwhile only pushes it further down, never onto page 1.
  const second = await db.one(
    `SELECT id, slug FROM tenancy.list_tenants($1) ORDER BY created_at DESC, id DESC OFFSET 50 LIMIT 1`,
    [await operatorPrincipalId()],
  );
  const pageTwo = { id: String(second['id']), slug: String(second['slug']) };
  const before = await organisationCount();
  const page = await openConsole(asUser);
  const after = await organisationCount();
  await expect(orgRow(page, pageTwo.slug)).toHaveCount(0);
  const options = field(planForm(page), 'tenantId').locator('option:not([value=""])');
  const offered = await options.evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));

  await bug('CF-PTL-14', {
    symptom: async () => {
      expect(offered.length).toBe(50);
      expect(offered).not.toContain(pageTwo.id);
    },
    fixed: async () => {
      // deployment-wide count, and other modules provision meanwhile: the bracket is the count while the page rendered
      expect(bracket(before, after)).toContain(offered.length);
      expect(offered).toContain(pageTwo.id);
    },
  });
});

test('T-ADM-029 · "New organisation" jumps to the form', async ({ asUser }) => {
  const page = await openConsole(asUser);
  await page.locator('header.pgh').getByRole('link', { name: 'New organisation' }).click();
  await expect(page).toHaveURL(`${ORIGIN.admin}/#new-organisation`);
  await expect(page.getByLabel('Slug')).toBeInViewport();
});

test('T-ADM-030 · The New organisation form renders its fields and hints', async ({ asUser }) => {
  const page = await openConsole(asUser);
  const s = newOrgSection(page);
  await s.scrollIntoViewIfNeeded();
  await expect(s.locator('h2.ct')).toHaveText('New organisationone transaction: the organisation and its first administrator');
  await expect(s.locator('h2.ct .sub')).toHaveText('one transaction: the organisation and its first administrator');
  const fieldOf = (name: string): Locator => s.locator('.field').filter({ has: page.locator(`[name="${name}"]`) });
  await expect(fieldOf('slug').locator('label')).toHaveText('Slug');
  await expect(fieldOf('slug').locator('.hint')).toHaveText('Lower case letters, digits and hyphens. Permanent.');
  await expect(fieldOf('legalName').locator('label')).toHaveText('Legal name');
  await expect(fieldOf('appOrigin').locator('label')).toHaveText('App origin');
  await expect(fieldOf('appOrigin').locator('.hint')).toHaveText(
    "Where this organisation's invitation links point. Per-tenant, so no invite URL is ever a constant.",
  );
  await expect(fieldOf('adminEmail').locator('label')).toHaveText("First administrator's email");
  await expect(fieldOf('adminEmail').locator('input')).toHaveAttribute('type', 'email');
  await expect(fieldOf('adminExternalId').locator('label')).toHaveText('Their identity-provider id');
  await expect(s.getByRole('button', { name: 'Create organisation' })).toBeVisible();
});

/**
 * What the events list prints for an event with no detail (the console's `displayDate(occurredAt)`): India's day as
 * "18 Nov", with the year added outside the current financial year (1 Apr to 31 Mar). Built here from the row's day, not by
 * importing the page's own function. Fix: the raw timestamp was printed before (T-ADM-047).
 */
function shortDay(day: string): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const fyStartYear = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= 4 ? 0 : 1);
  const inYear = day >= `${String(fyStartYear)}-04-01` && day < `${String(fyStartYear + 1)}-04-01`;
  const short = `${String(Number(day.slice(8, 10)))} ${months[Number(day.slice(5, 7)) - 1] ?? '?'}`;
  return inYear ? short : `${short} ${day.slice(0, 4)}`;
}

test('T-ADM-047 · Provisioning events list every attempt', async ({ asUser }) => {
  const readEvents = async (): Promise<Set<string>> => {
    const rows = await db.many(
      // the line's date goes through `consoleDay` (CF-RG-03: the UTC day while that is open)
      `SELECT slug, outcome, detail, ${consoleDay('occurred_at')} AS day FROM tenancy.list_provisioning_events($1)`,
      [await operatorPrincipalId()],
    );
    return new Set(rows.map((r) => `${String(r['slug'])} — ${String(r['outcome'])}|${String(r['detail']) === '' ? shortDay(String(r['day'])) : String(r['detail'])}|${String(r['day'])}`));
  };
  const before = await eventCount();
  const page = await openConsole(asUser);
  const after = await eventCount();
  const known = await readEvents();

  const s = eventsSection(page);
  await expect(s.locator('h2.ct .sub')).toHaveText('every attempt is recorded');
  const lines = await eventLines(page);
  const m = (await pager(s)).of;
  // deployment-wide count, and other modules provision meanwhile: the page's figure must be one the database held while it rendered
  expect(bracket(before, after)).toContain(m);
  await expect(pagerCount(s)).toHaveText(m > 50 ? `Showing 1–50 of ${String(m)} attempts` : `All ${String(m)} attempts`);
  expect(lines.length).toBe(Math.min(50, m));
  for (const line of lines) {
    expect(line.head, 'each line is "<slug> — created" or "— refused"').toMatch(/^[a-z][a-z0-9-]* — (created|refused)$/);
    expect(known, `the line "${line.head}" matches an event row`).toContain(`${line.head}|${line.small}|${line.date}`);
  }
});

test('T-ADM-048 · L7: a failed events read says "Nothing recorded yet"', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  const listed = (await eventLines(page)).length;
  await page.goto('/?ecursor=garbage');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  const s = eventsSection(page);

  const res = await api(OPERATOR).get<{ code: string }>('/platform/v1/provisioning-events?cursor=garbage');
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');

  await bug('CF-PTL-11', {
    symptom: async () => {
      expect(listed).toBe(50); // the events exist: `/` lists a full window of them
      await expect(s.locator('.empty .es-h')).toHaveText('Nothing recorded yet');
      await expect(s.locator('.empty p').first()).toHaveText(
        'Every attempt is written by the provisioning function itself, so a refusal cannot go unlogged.',
      );
      await expect(s.getByRole('alert')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(s.getByText('Nothing recorded yet')).toHaveCount(0);
      await expect(s.getByRole('alert').locator('p').first()).toHaveText('cursor is not one this list issued');
    },
  });
});

test('T-ADM-049 · L5: events pager', async ({ asUser }) => {
  expect(await eventCount()).toBeGreaterThan(50); // the precondition: a second window exists
  const page = await openConsole(asUser);
  const s = eventsSection(page);
  const first = await pager(s);
  expect([first.from, first.to, first.unit]).toEqual([1, 50, 'attempts']);

  await Promise.all([page.waitForURL(/ecursor=/), nextLink(s).click()]);
  const second = await pager(s);
  expect(second.from).toBe(51);
  expect(second.to).toBe(50 + (await s.locator('ul.list > li').count()));
  let url = new URL(page.url());
  expect([url.searchParams.get('tcursor'), url.searchParams.get('tfrom'), url.searchParams.get('tdir')]).toEqual([null, null, null]);

  await Promise.all([page.waitForURL(/edir=before/), prevLink(s).click()]);
  const back = await pager(s);
  expect([back.from, back.to]).toEqual([1, 50]);
  url = new URL(page.url());
  expect([url.searchParams.get('tcursor'), url.searchParams.get('tfrom'), url.searchParams.get('tdir')]).toEqual([null, null, null]);
});

test('T-ADM-051 · No tenant detail, no "enter tenant", no export control', async ({ asUser }) => {
  const page = await openConsole(asUser);
  await expect(orgSection(page).locator('tbody a')).toHaveCount(0);
  for (const name of ['Enter', 'Open', 'Impersonate', 'Export', 'Download']) {
    const re = new RegExp(`\\b${name}\\b`, 'i');
    await expect(page.getByRole('button', { name: re }), name).toHaveCount(0);
    await expect(page.getByRole('link', { name: re }), name).toHaveCount(0);
  }
  await expect(page.locator('.notice strong.t').filter({ hasText: 'Impersonation is not built' })).toHaveCount(1);
});

test('T-ADM-060 · Phone width, 375 px', async ({ asUser }) => {
  const page = await asUser(OPERATOR, 'admin');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'no horizontal page scroll').toBe(0);

  const table = orgSection(page).locator('table.tbl');
  await expect(table).toHaveAttribute('data-priority', 'true');
  // at this width the header row is hidden and each row stacks; the Organisation cell stays
  await expect(table.locator('tbody tr').first().locator('td[data-p="1"]')).toBeVisible();
  const box = await table.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 375, 'the table fits the width').toBe(true);

  // each form field is the full width of its form
  for (const form of [planForm(page), page.locator('#new-organisation form')]) {
    const formBox = await form.boundingBox();
    const inputs = form.locator('input:not([type=hidden]), select');
    for (let i = 0; i < (await inputs.count()); i += 1) {
      const b = await inputs.nth(i).boundingBox();
      expect(b !== null && formBox !== null && Math.round(b.width) === Math.round(formBox.width), `field ${String(i)} is full width`).toBe(true);
    }
  }

  // every control is at least 24 px
  const controls = page.locator('button:visible, input:not([type=hidden]):visible, select:visible, summary:visible, a.btn:visible, .pager a:visible');
  const small: string[] = [];
  for (let i = 0; i < (await controls.count()); i += 1) {
    const c = controls.nth(i);
    const b = await c.boundingBox();
    if (b === null) continue;
    if (b.height < 24 || b.width < 24) small.push(`${await c.evaluate((el) => el.outerHTML.slice(0, 80))} ${String(b.width)}×${String(b.height)}`);
  }
  expect(small, 'controls under 24 px').toEqual([]);
});
