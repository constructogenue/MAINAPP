import { createHash } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type Response } from '@playwright/test';
import { api, expectStatus, type ApiResponse } from '../support/api';
import { db, type Row } from '../support/db';
import { COOKIE, DEAD_ORIGIN, ORIGIN, RUN, type AppName } from '../support/env';
import { gstin, pan } from '../support/ids';
import { THROTTLED_TEXT, expectNotThrottled } from '../support/throttle';
import { PROVISION_WAIT_MS, inviteStaff, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-AUTH: the four sign-in forms, their cookies, and
 * invitation redemption.
 *
 * Two budgets shape everything here:
 *
 * - **Sign-in failures.** The API counts a failed resolution against the
 *   caller's address, 50 per 15 minutes, and peeks that bucket on EVERY
 *   credentialed request. Every browser on this machine reaches the web app
 *   from one address (Docker's gateway), which is also the address the
 *   suite's own API calls come from. So a web test that submits a credential
 *   the server rejects runs in a context carrying its own `X-Forwarded-For`
 *   (`failureContext`): the web app forwards that address with its server key
 *   (`apps/web/lib/api.ts` `browserHeaders`) and the failure lands in a bucket
 *   nobody else uses. This relies on the recorded limitation in
 *   `docs/ARCHITECTURE.md` §12 row 45 — with nothing in front of the web app
 *   that overwrites `X-Forwarded-For`, a browser chooses its own address. Behind
 *   a proxy that overwrites the header (Vercel does), every one of these tests
 *   would share ONE bucket again, and the web failures here would have to be
 *   counted against the 50.
 * - **A spent bucket is a named failure, never a misleading one.** Every app forwards
 *   the browser's address, and a context with none of its own is the host's: once 50
 *   failures are counted against an address in a window — T-AUTH-083 does exactly that,
 *   on purpose, in `stack-last` — new sign-ins from it are refused until the window ends,
 *   reading like a wrong credential. So
 *   a credential that should sign in and is refused, a landing that draws the
 *   rate-limit refusal, and a refusal a test is about to read as its expected
 *   outcome all go through `expectNotThrottled` (`support/throttle.ts`), which
 *   fails saying a sign-in bucket is spent and when its window ends.
 * - **Invitations.** 50 created and 30 accepted per tenant per hour. Every row
 *   that mints or accepts one runs in `inviteTenant()` (per slot, per run); the
 *   vendor and client logins the other tests sign in with are found or made
 *   ONCE per parallel slot on the pool and reused (`poolVendor`, `poolClient`).
 */

export const WHOAMI = '/api/v1/purchase-orders/whoami';
export const ENTITLEMENTS = '/api/v1/identity/me/entitlements';
export const INVITES = '/api/v1/identity/invites';
export const ACCEPT = '/invite/v1/accept';
export const VENDOR_ORDERS = '/api/v1/portal/vendor/orders';
export const CLIENT_PROJECTS = '/api/v1/portal/client/projects';
export const PLATFORM_TENANTS = '/platform/v1/tenants';

export const OPERATOR = 'ops@construct-o-genie.example';

/** The staff app's refusal, byte for byte (`apps/web/app/actions/session.ts`). */
export const WEB_REFUSED = 'That credential does not resolve to an account here.';
/** The portals' and the console's refusal (`apps/*\/app/actions/session.ts`). */
export const PORTAL_REFUSED = 'That credential does not open this portal.';
export const EMPTY = 'Enter your credential.';
export const UNREACHABLE = 'The API is not reachable. Nothing was signed in.';

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

export const HEADINGS: Record<AppName, { h1: string; sub: string }> = {
  web: { h1: 'Construct-O-Genie', sub: 'Sign in to your organisation.' },
  'vendor-portal': { h1: 'Vendor portal', sub: 'Sign in to see the orders issued to you.' },
  'client-portal': { h1: 'Client portal', sub: 'Sign in to see your project.' },
  admin: { h1: 'Platform administration', sub: 'Sign in with a platform account.' },
};

/*
 * A heading alone never proves a page drew. Each portal's loading skeleton
 * carries the same h1 as its page — `apps/vendor-portal/app/(signed-in)/loading.tsx`
 * "Your orders", `apps/admin/app/(signed-in)/loading.tsx` "Organisations",
 * `apps/client-portal/app/(signed-in)/loading.tsx` "Your projects". What was
 * observed: in one full run (2026-10-01, T-AUTH-048 and T-AUTH-020) Playwright
 * found TWO `<h1 class="pt">Your projects</h1>` on the client portal at once;
 * fifteen sign-ins sampled afterwards (five per portal, every 50 ms for a
 * second after landing) each showed exactly one visible h1. Why two were
 * present that once was not established. So headings are read by role and
 * `.first()`, and every landing (`expectVendorHome`, `expectClientHome`,
 * `expectOrganisations`) also asserts something only the page draws.
 */
export const GREETING = /^Good (morning|afternoon|evening)/;

// ------------------------------------------------------------ contexts --

const opened: BrowserContext[] = [];

/**
 * A context with no cookie at all, on one app (or its dead-API copy). The
 * suite's `asUser` always sets a cookie, so anonymous tests open their own.
 * Closed by `closeContexts` after each test.
 */
export async function anonContext(
  browser: Browser,
  app: AppName = 'web',
  options: { dead?: boolean; forwardedFor?: string } = {},
): Promise<{ context: BrowserContext; page: Page; origin: string }> {
  const origin = options.dead === true ? DEAD_ORIGIN[app] : ORIGIN[app];
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
    ...(options.forwardedFor === undefined ? {} : { extraHTTPHeaders: { 'X-Forwarded-For': options.forwardedFor } }),
  });
  opened.push(context);
  const page = await context.newPage();
  return { context, page, origin };
}

/**
 * A context whose web sign-in failures are charged to an address of its own:
 * possible only because the browser's `X-Forwarded-For` is believed when no
 * proxy overwrites it (`docs/ARCHITECTURE.md` §12 row 45). Behind such a proxy
 * these contexts would all share one bucket.
 */
export async function failureContext(browser: Browser, testId: string, n = 0, app: AppName = 'web'): Promise<{ context: BrowserContext; page: Page; origin: string; address: string }> {
  const address = addressFor(testId, n);
  return { ...(await anonContext(browser, app, { forwardedFor: address })), address };
}

export async function closeContexts(): Promise<void> {
  for (const c of opened.splice(0)) await c.close().catch(() => undefined);
}

/**
 * An address from the benchmarking block (RFC 2544, 198.18.0.0/15: 131,072
 * addresses routed nowhere), drawn per call, so a rerun inside the same
 * 15-minute window starts an empty bucket and two tests never share one.
 */
export function addressFor(testId: string, n = 0): string {
  const h = createHash('sha256').update(`${testId}:${String(n)}:${RUN}:${String(Date.now())}:${String(Math.random())}`).digest();
  return `198.${String(18 + (h.readUInt8(0) % 2))}.${String(h.readUInt8(1))}.${String(1 + (h.readUInt8(2) % 254))}`;
}

/** The bucket the API charges an address's failed sign-ins to (`services/host/src/rate-limit.ts` `hashed`). */
export function addressBucket(address: string): string {
  return `sign-in:address:${createHash('sha256').update(address, 'utf8').digest('hex').slice(0, 32)}`;
}

/** The bucket the API charges one credential's failed sign-ins to (`services/host/src/principal-resolver.ts`). */
export function identifierBucket(credential: string): string {
  return `sign-in:identifier:${createHash('sha256').update(credential, 'utf8').digest('hex').slice(0, 32)}`;
}

/** Failures counted against a bucket in the window `now()` falls in. */
export async function bucketHits(bucket: string, windowSeconds = 900): Promise<number> {
  return Number(
    await db.value(
      `SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows
        WHERE bucket = $1 AND window_start = to_timestamp(floor(extract(epoch FROM clock_timestamp()) / $2) * $2)`,
      [bucket, windowSeconds],
    ),
  );
}

// ------------------------------------------------------------ the form --

export function credentialField(page: Page): Locator {
  return page.locator('#credential');
}

export function signInButton(page: Page): Locator {
  return page.locator('form button[type="submit"]');
}

export function refusal(page: Page): Locator {
  return page.locator('.notice.refused');
}

/** Is this the sign-in form's server-action POST? */
export function isSignInPost(url: string, method: string): boolean {
  return method === 'POST' && new URL(url).pathname === '/sign-in';
}

/**
 * Type a credential and press Sign in, answering with the action's response
 * once the request has finished.
 *
 * `null` when the browser aborted the response: after a few refusals on one
 * page Chromium reports the action POST as `net::ERR_ABORTED` although the
 * server answered it (the refusal is drawn and the failure is counted —
 * checked against `identity.rate_windows` while writing T-AUTH-081). A
 * `waitForResponse` never resolves for those, so the REQUEST is waited on.
 * The page is expected to be on `/sign-in` already.
 */
export async function submitCredential(page: Page, credential: string): Promise<Response | null> {
  await credentialField(page).fill(credential);
  const [request] = await Promise.all([page.waitForRequest((r) => isSignInPost(r.url(), r.method())), signInButton(page).click()]);
  return request.response();
}

/** Open an origin's sign-in page (optionally with `next`) and sign in through the form. */
export async function signInVia(page: Page, origin: string, credential: string, next?: string): Promise<Response | null> {
  await page.goto(`${origin}/sign-in${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`);
  return submitCredential(page, credential);
}

/** A refused attempt: the notice with exactly this text, the form still on screen. */
export async function expectRefused(page: Page, text: string): Promise<void> {
  await expect(refusal(page)).toHaveText(text);
  await expect(page).toHaveURL(/\/sign-in/);
  await expect(credentialField(page)).toBeVisible();
}

/**
 * Hold every server-action POST to `/sign-in` for `ms`, and count them: the
 * pending state (E7) and the double submit both need to see it.
 */
export async function holdSignIn(page: Page, ms: number): Promise<{ posts: () => number }> {
  let count = 0;
  await page.route(
    (url) => url.pathname === '/sign-in',
    async (route) => {
      if (route.request().method() === 'POST') {
        count += 1;
        await new Promise((r) => setTimeout(r, ms));
      }
      await route.continue();
    },
  );
  return { posts: () => count };
}

/** Every `Set-Cookie` naming `name` on the responses this page sees. */
export function watchSetCookies(page: Page, name: string): () => number {
  let n = 0;
  page.on('response', (r) => {
    void r
      .headersArray()
      .then((hs) => {
        for (const h of hs) if (h.name.toLowerCase() === 'set-cookie' && h.value.startsWith(`${name}=`)) n += 1;
      })
      .catch(() => undefined);
  });
  return () => n;
}

/** What a control that hands sign-in to an identity provider is called, in any of the usual words. */
const IDP_NAME = /\bsingle sign-on\b|\bSSO\b|\bidentity provider\b|^sign in with\b/i;

/**
 * A control on a sign-in page that leaves for the identity provider: a link
 * or a button named for it. What the fixed branches of RPT-A-1/E-2/C-9/C-10
 * look for, alongside the sign-in heading.
 */
export function identityProviderControl(page: Page): Locator {
  return page.getByRole('link', { name: IDP_NAME }).or(page.getByRole('button', { name: IDP_NAME }));
}

/** A second step after the address: a one-time or verification code field, or the identity provider's control. */
export function secondStep(page: Page): Locator {
  return page.getByLabel(/one-time|verification code|authenticator|security key/i).or(identityProviderControl(page));
}

// ------------------------------------------------------------ cookies --

export async function cookieOf(context: BrowserContext, app: AppName, url?: string) {
  const all = await context.cookies(url ?? ORIGIN[app]);
  return all.find((c) => c.name === COOKIE[app]);
}

/**
 * Whose session a cookie holds: the external id the API keeps against the hash of
 * its token, which under local auth is the credential that opened it. Undefined
 * when there is no cookie; null when the cookie holds no live session.
 */
export async function cookieCredential(context: BrowserContext, app: AppName, url?: string): Promise<string | null | undefined> {
  const c = await cookieOf(context, app, url);
  if (c === undefined) return undefined;
  const hash = createHash('sha256').update(decodeURIComponent(c.value), 'utf8').digest();
  const row = await db.maybe(`SELECT external_id FROM identity.sessions WHERE token_hash = $1 AND expires_at > now()`, [hash]);
  return row === null || row === undefined ? null : String(row['external_id']);
}

export async function expectNoCookie(context: BrowserContext, app: AppName): Promise<void> {
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).not.toContain(COOKIE[app]);
}

// ------------------------------------------------------------ the shell --

/** The staff app's account button (`top-bar.tsx`). */
export function accountButton(page: Page): Locator {
  return page.locator('header button.me');
}

/** A portal's (or the console's) account menu summary (`packages/design-system/src/portal.tsx`). */
export function portalAccount(page: Page): Locator {
  return page.locator('summary.me');
}

export async function webSignOut(page: Page): Promise<void> {
  await accountButton(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
}

export async function portalSignOut(page: Page): Promise<void> {
  await portalAccount(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
}

export function mainNav(page: Page): Locator {
  return page.locator('nav[aria-label="Main"]');
}

/** Click a sidebar page inside a section, opening the section first when it is folded. */
export async function clickNav(page: Page, section: string, label: string): Promise<void> {
  const nav = mainNav(page);
  const head = nav.locator('button.nav-h').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${section}$`) }) });
  // Cause for the retry: the section toggles in React state, so a click that
  // lands before the sidebar has hydrated is dropped (seen once in a full run).
  // Click again until the section says it is open; the ceiling is 10 s.
  await expect(async () => {
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    await expect(head).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await nav.locator('ul.nav-pages a').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label}$`) }) }).click();
}

/** Every page link drawn in the sidebar, folded sections included, in order. */
export async function navLabels(page: Page): Promise<string[]> {
  return mainNav(page).locator('a .nav-t').evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()));
}

export async function sectionLabels(page: Page): Promise<string[]> {
  return mainNav(page).locator('button.nav-h .nav-t').evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()));
}

// ------------------------------------------------------------ landings --

/**
 * After a credential that should work was submitted: fail plainly if it was
 * refused, and name the throttle when that is why (`support/throttle.ts`).
 * A no-op on a page that is not `/sign-in` (a reload, a cookie sign-in).
 *
 * Cause for the poll: a submitted sign-in ends one of two ways — the browser
 * leaves `/sign-in`, or a refusal is drawn — and this waits for whichever
 * comes first (15 s ceiling).
 */
export async function expectLanded(page: Page): Promise<void> {
  const onSignIn = () => new URL(page.url()).pathname.startsWith('/sign-in');
  await expect.poll(async () => !onSignIn() || (await refusal(page).count()) > 0, { timeout: 15_000 }).toBe(true);
  if (onSignIn()) {
    const text = (await refusal(page).textContent()) ?? '';
    await expectNotThrottled(page);
    throw new Error(`a credential that should sign in was refused: "${text}" (and no sign-in address bucket is spent)`);
  }
}

/**
 * Wait for something only the PAGE draws (never its loading skeleton), or the
 * throttle's refusal — and if it is the throttle, fail naming it.
 */
async function pageOrThrottle(page: Page, pageOnly: Locator): Promise<void> {
  await expect(pageOnly.or(page.getByText(THROTTLED_TEXT)).first()).toBeVisible();
  if ((await page.getByText(THROTTLED_TEXT).count()) > 0) await expectNotThrottled(page);
}

/**
 * The vendor portal's Orders, drawn by the page: its count line (the loading
 * skeleton has the same "Your orders" heading and no count) and, for a login
 * with no orders — every login these tests make — the empty state.
 */
export async function expectVendorHome(page: Page, organisation?: string): Promise<void> {
  await expectLanded(page);
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/`);
  const count = page.locator('div.pgh p.ps');
  await pageOrThrottle(page, count);
  await expect(page.getByRole('heading', { level: 1, name: 'Your orders' }).first()).toBeVisible();
  await expect(count).toHaveText('0 orders');
  await expect(page.getByText('No orders yet', { exact: true })).toBeVisible();
  await expect(page.locator('nav.p-nav').getByRole('link', { name: 'Orders', exact: true })).toBeVisible();
  if (organisation !== undefined) await expect(page.locator('header.p-head b')).toHaveText(organisation);
}

/**
 * The client portal's project list, drawn by the page: its count line and the
 * project's own link (the skeleton has the heading and neither), or — for a
 * login linked to nothing — the page's empty state.
 */
export async function expectClientHome(page: Page, project?: { readonly id: string; readonly name: string }): Promise<void> {
  await expectLanded(page);
  await expect(page).toHaveURL(`${ORIGIN['client-portal']}/`);
  const count = page.locator('div.pgh p.ps');
  await pageOrThrottle(page, count);
  await expect(page.getByRole('heading', { level: 1, name: 'Your projects' }).first()).toBeVisible();
  if (project === undefined) {
    await expect(count).toHaveText('0 projects');
    await expect(page.getByText('No project is linked to this account', { exact: true })).toBeVisible();
    return;
  }
  await expect(count).toHaveText('1 project');
  const link = page.locator(`a[href="/projects/${project.id}"]`);
  await expect(link).toHaveCount(1);
  await expect(link.locator('b')).toHaveText(project.name);
}

/**
 * The operator console's Organisations, drawn by the page: "New
 * organisation" and a first row whose organisation is a tenant in the
 * database (the skeleton has the heading, the column labels and no rows).
 */
export async function expectOrganisations(page: Page): Promise<void> {
  await expectLanded(page);
  await expect(page).toHaveURL(`${ORIGIN.admin}/`);
  const create = page.getByRole('link', { name: 'New organisation' });
  await pageOrThrottle(page, create);
  await expect(page.getByRole('heading', { name: 'Organisations', level: 1 }).first()).toBeVisible();
  const firstCell = page.locator('table.tbl tbody tr').first().locator('td').first();
  const text = await firstCell.innerText();
  const tenant = await db.maybe(
    `SELECT legal_name FROM tenancy.tenants WHERE strpos($1, legal_name) = 1 ORDER BY length(legal_name) DESC LIMIT 1`,
    [text],
  );
  expect(tenant, `the first row names no tenant in the database: "${text.slice(0, 120)}"`).toBeDefined();
}

// ------------------------------------------------------------ people --

export function userOf(tenant: Tenant, role: Role): string {
  const e = tenant.users[role];
  if (e === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return e;
}

export async function principalByEmail(tenantId: string, email: string): Promise<Row | undefined> {
  return db.maybe(`SELECT id, kind, roles, email, display_name, disabled_at FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email]);
}

/** Principals carrying an address, in any tenant (redemption is not tenant-bound until it succeeds). */
export async function principalsWithEmail(email: string): Promise<Row[]> {
  return db.many(`SELECT tenant_id, id, kind, roles FROM identity.principals WHERE email = $1`, [email]);
}

/** What the account menu names someone: their display name, else their address (`(shell)/layout.tsx`). */
export async function shownName(tenant: Tenant, email: string): Promise<string> {
  const row = await principalByEmail(tenant.id, email);
  if (row === undefined) throw new Error(`no principal ${email} in ${tenant.slug}`);
  return String(row['display_name'] ?? row['email']);
}

export async function whoami(credential: string): Promise<ApiResponse<{ principalId: string; tenantId: string }>> {
  return api(credential).get<{ principalId: string; tenantId: string }>(WHOAMI);
}

// ------------------------------------------------------------ invitations --

export interface Minted {
  readonly email: string;
  readonly kind: string;
  readonly url: string;
  readonly expiresAt: string;
}

export function tokenOf(url: string): string {
  const t = new URL(url).searchParams.get('invite');
  if (t === null) throw new Error(`invite URL carries no token: ${url}`);
  return t;
}

export async function mintInvite(inviter: string, body: { email: string; kind?: string; roles?: string[]; displayName?: string }): Promise<Minted> {
  return expectStatus(await api(inviter).post<Minted>(INVITES, body), 201, `invite ${body.email}`);
}

export async function inviteRow(tenantId: string, email: string): Promise<Row> {
  return db.one(`SELECT id, kind, roles, accepted_at, expires_at, created_by FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenantId, email]);
}

/** A base64url string of exactly `n` characters. */
export function base64url(n: number, seed: string): string {
  let out = '';
  let i = 0;
  while (out.length < n) {
    out += createHash('sha256').update(`${seed}:${String(i++)}`).digest('base64url');
  }
  return out.slice(0, n);
}

// ------------------------------------------------------------ pool data --

/** The parallel slot (0..workers-1): stable across a worker's restarts, unlike the worker index. */
function slot(): string {
  return `p${process.env['TEST_PARALLEL_INDEX'] ?? '0'}`;
}

export interface PoolProject {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** The three lines of `poolProject(…, 'boq')`, by item number. */
const BOQ_FIXTURE = [
  { section: 'Partitions', itemNo: 1, description: 'Gypsum partition, 12.5 mm both sides', uom: 'sqm', quantityWhole: 10, quantityMillionths: 0, rate: '125000' },
  { section: 'Partitions', itemNo: 2, description: 'Glass partition, 12 mm toughened', uom: 'sqm', quantityWhole: 20, quantityMillionths: 0, rate: '480000' },
  { section: 'Partitions', itemNo: 3, description: 'Acoustic panelling, fabric wrapped', uom: 'sqm', quantityWhole: 60, quantityMillionths: 0, rate: '350000' },
] as const;

/** The descriptions of `poolProject(…, 'boq')`'s three lines. */
export const BOQ_LINES: readonly string[] = BOQ_FIXTURE.map((l) => l.description);

/** A fixture line's stored quantity: whole units and millionths, as integer micros (no float). */
function microsOf(line: (typeof BOQ_FIXTURE)[number]): string {
  return (BigInt(line.quantityWhole) * 1_000_000n + BigInt(line.quantityMillionths)).toString();
}

/**
 * Make the project's BOQ exactly the fixture: each line matched on item
 * number, and then on section, description, unit, rate and quantity. A line
 * that is missing is added, one that differs is replaced (PATCH, with its
 * version), one that is not in the fixture is deleted — so a fixture left
 * half-made or edited by a killed run is repaired, never reused.
 */
async function repairBoq(tenant: Tenant, project: PoolProject, code: string): Promise<void> {
  const admin = api(userOf(tenant, 'admin'));
  const read = () =>
    db.many(
      `SELECT id, section, item_no, description, uom, quantity_micros::text AS micros, rate::text AS rate, version
         FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2`,
      [tenant.id, project.id],
    );
  const rows = await read();
  const byItem = new Map(rows.map((r) => [String(r['item_no']), r]));
  const missing = BOQ_FIXTURE.filter((l) => !byItem.has(String(l.itemNo)));
  if (missing.length > 0) {
    expectStatus(await admin.post(`/api/v1/projects/${project.id}/boq`, { lines: missing }), [200, 201], `BOQ lines for ${code}`);
  }
  for (const line of BOQ_FIXTURE) {
    const row = byItem.get(String(line.itemNo));
    if (row === undefined) continue;
    const same =
      row['section'] === line.section &&
      row['description'] === line.description &&
      row['uom'] === line.uom &&
      row['rate'] === line.rate &&
      row['micros'] === microsOf(line);
    if (!same) {
      expectStatus(
        await admin.patch(`/api/v1/projects/${project.id}/boq/${String(row['id'])}`, { ...line, expectedVersion: Number(row['version']) }),
        200,
        `repair BOQ line ${String(line.itemNo)} of ${code}`,
      );
    }
  }
  const wanted = new Set<string>(BOQ_FIXTURE.map((l) => String(l.itemNo)));
  for (const row of rows) {
    if (!wanted.has(String(row['item_no']))) {
      expectStatus(await admin.del(`/api/v1/projects/${project.id}/boq/${String(row['id'])}`), 204, `remove stray BOQ line of ${code}`);
    }
  }
  const after = await read();
  const shape = (r: Record<string, unknown>) => [String(r['item_no']), r['section'], r['description'], r['uom'], r['rate'], r['micros']];
  const expected = BOQ_FIXTURE.map((l) => [String(l.itemNo), l.section, l.description, l.uom, l.rate, microsOf(l)]);
  const actual = after.map(shape).sort((a, b) => Number(a[0]) - Number(b[0])); // item_no is text; the fixture's numbers are whole, so Number() orders them
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${code}'s BOQ is not the fixture after repair: ${JSON.stringify(actual)}`);
}

/**
 * A project in the pooled tenant, found or made once per slot (with three BOQ
 * lines for `boq`). Found is not trusted: a run killed half-way can leave the
 * project without its lines, or with lines that differ, so `repairBoq` makes
 * them the fixture again — a half-made fixture is repaired, never reused.
 */
export async function poolProject(tenant: Tenant, purpose: 'boq' | 'client'): Promise<PoolProject> {
  const code = `AUTH-${purpose.toUpperCase()}-${slot().toUpperCase()}`;
  const admin = api(userOf(tenant, 'admin'));
  let project: PoolProject;
  const found = await db.maybe(`SELECT id, code, name FROM projects.projects WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
  if (found !== undefined) {
    project = { id: String(found['id']), code, name: String(found['name']) };
  } else {
    const name = purpose === 'boq' ? `Indiranagar studio fit-out ${slot()}` : `Whitefield lab interiors ${slot()}`;
    const p = expectStatus(
      await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Anuvanshik Lifesciences Private Limited' }),
      201,
      `create project ${code}`,
    );
    project = { id: p.id, code, name };
  }
  // ADR-0018: the scoped logins work on it as members
  await teamUp(project.id);
  if (purpose === 'boq') await repairBoq(tenant, project, code);
  return project;
}

export interface PortalUser {
  readonly email: string;
  readonly principalId: string;
  /** The vendor's name (vendor) or the project's name (client). */
  readonly subjectName: string;
  readonly subjectId: string;
}

function portalEmail(tenant: Tenant, kind: 'vendor' | 'client', label: string): string {
  return `${kind}.${label.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${tenant.slug}@regress.example`;
}

/**
 * A portal login in the pooled tenant, found or made: the principal (invited
 * and redeemed by `portalLogin`) AND its link to the vendor or project. A run
 * killed between redeeming and linking leaves a principal with no link, which
 * would sign in to an empty portal; so the link is checked and, if missing,
 * made — the fixture is repaired, not reused half-made.
 */
async function poolPortalLogin(tenant: Tenant, kind: 'vendor' | 'client', subjectId: string, label: string): Promise<string> {
  const existing = await principalByEmail(tenant.id, portalEmail(tenant, kind, label));
  if (existing === undefined) return (await portalLogin(tenant, kind, subjectId, label)).principalId;
  const principalId = String(existing['id']);
  const linked = await db.maybe(
    `SELECT id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2 AND subject_kind = $3 AND subject_id = $4`,
    [tenant.id, principalId, kind, subjectId],
  );
  if (linked === undefined) {
    const admin = api(userOf(tenant, 'admin'));
    const path = kind === 'client' ? `/api/v1/settings/client-accounts/${principalId}/projects` : `/api/v1/settings/vendor-accounts/${principalId}/vendors`;
    expectStatus(await admin.post(path, kind === 'client' ? { projectId: subjectId } : { vendorId: subjectId }), [200, 201, 204], `re-link ${kind} ${principalId}`);
  }
  return principalId;
}

/**
 * The pooled tenant's vendor-portal login for this slot.
 *
 * Invitation budget: these two builders are the only ones that invite on the
 * pooled tenant, and only when the login does not exist yet — at most one
 * vendor and one client per parallel slot, EVER per database (found, not
 * re-made, on every later run). With the default 4 workers that is 8 invites
 * and 8 accepts on top of setup's 10 of each: 18 of 30 accepts and 18 of 50
 * invites in the hour a database is first used, and nothing after. Every row
 * that mints or accepts an invitation runs in `inviteTenant()` instead.
 */
export async function poolVendor(tenant: Tenant): Promise<PortalUser> {
  const label = `Prakashvahini ${slot()}`;
  const code = `PVE-${slot().toUpperCase()}`;
  let vendor = await db.maybe(`SELECT id, name FROM procurement.vendors WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
  if (vendor === undefined) {
    const made = expectStatus(
      await api(userOf(tenant, 'admin')).post<{ id: string; name: string }>('/api/v1/purchase-orders/vendors', {
        name: `Prakashvahini Electricals ${slot()}`,
        code,
        gstin: gstin(`${tenant.slug}:${code}`),
        pan: pan(`${tenant.slug}:${code}`),
      }),
      201,
      `create vendor ${code}`,
    );
    vendor = { id: made.id, name: made.name };
  }
  const subjectId = String(vendor['id']);
  const principalId = await poolPortalLogin(tenant, 'vendor', subjectId, label);
  return { email: portalEmail(tenant, 'vendor', label), principalId, subjectId, subjectName: String(vendor['name']) };
}

/** The pooled tenant's client-portal login for this slot, linked to a project of its own (budget: see `poolVendor`). */
export async function poolClient(tenant: Tenant): Promise<PortalUser> {
  const label = `Anuvanshik ${slot()}`;
  const project = await poolProject(tenant, 'client');
  const principalId = await poolPortalLogin(tenant, 'client', project.id, label);
  return { email: portalEmail(tenant, 'client', label), principalId, subjectId: project.id, subjectName: project.name };
}

/**
 * The tenant every invitation row mints and accepts in: one per parallel slot
 * per RUN, provisioned on first use and remembered — found again by its legal
 * name (`<label> Interiors Private Limited · <RUN>`, which `provisionTenant`
 * derives from the label and RUN alone) when a worker restarts in the same
 * slot, with its `proc` login repaired if a killed run left it missing.
 *
 * Why: the ceilings are per tenant per hour — 50 invitations created, 30
 * accepted, and an accept counts every token it finds
 * (`services/host/src/rate-limit.ts:51-52`, `services/host/src/api/invite.ts:95`).
 * On the reused pool every run's rows spent that budget, so about three runs
 * an hour 429'd unrelated rows. Here each RUN gets new tenants. Per slot, a
 * whole run costs at most: provisioning 1 invite + 1 accept (proc); rows 033,
 * 066, 067, 068, 069, 070, 071, 074, 075, 076, 077 one invite each (11); and
 * accepts by 033, 069, 070 (twice), 071, 074, 075, 076, 077 (9). So 12 of 50
 * invites and 10 of 30 accepts per tenant, and none of the pool's.
 *
 * The first caller in a slot may wait out the platform's provisioning ceiling:
 * call `withProvisionTime()` first so that wait never reads as a test timeout.
 */
let inviteTenantMade: Promise<Tenant> | null = null;
export function inviteTenant(): Promise<Tenant> {
  inviteTenantMade ??= (async () => {
    const label = `auth invites ${slot()}`;
    const legalName = `${label} Interiors Private Limited · ${RUN}`;
    const found = await db.maybe(`SELECT id, slug FROM tenancy.tenants WHERE legal_name = $1`, [legalName]);
    if (found === undefined) return provisionTenant(label, ['admin', 'proc']);
    const slug = String(found['slug']);
    const tenant: Tenant = {
      id: String(found['id']),
      slug,
      name: legalName,
      users: { admin: `admin.${slug}@regress.example`, proc: `proc.${slug}@regress.example` },
    };
    if ((await principalByEmail(tenant.id, userOf(tenant, 'proc'))) === undefined) {
      await inviteStaff(api(userOf(tenant, 'admin')), userOf(tenant, 'proc'), ['proc'], `proc ${slug}`);
    }
    return tenant;
  })();
  return inviteTenantMade;
}

/**
 * Give the running test room for one provisioning: the platform allows ten a
 * minute across the whole stack, and `provisionTenant` waits a 409 out for up
 * to PROVISION_WAIT_MS (the same allowance `freshTenant` adds). Cause of the
 * longer timeout; it is only a ceiling.
 */
export function withProvisionTime(): void {
  const info = test.info();
  info.setTimeout(info.timeout + PROVISION_WAIT_MS + 4_000);
}

/** The seeded demo tenant Bhitarang: read, never written. */
export async function bhitarang(): Promise<string> {
  return String(await db.value(`SELECT id FROM tenancy.tenants WHERE slug = 'bhitarang-interiors'`));
}
