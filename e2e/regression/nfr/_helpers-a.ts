import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectStatus, saveOverRead } from '../support/api';
import { db, companyVersion } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { pageHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { POOL_ROLES, PROVISION_WAIT_MS, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { approve, asApi, makeVendor as makeOrderVendor, raise, readPo, submit, testAddress, userOf, type PoRef, type VendorRef, type WireLine } from '../orders/_helpers';
import { line, makeVendor, sendForApproval, type OrderRef, type VendorRef as ShellVendor } from '../shell/_helpers';
import { fxBill, makeOrder, seedProject, setTdsProfile, tanOf, type BillSpec, type OrderRef as MoneyOrder, type VendorRef as MoneyVendor, type World } from '../money/_helpers';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';

/**
 * Module-local helpers for T-NFR, part a: T-NFR-001 to -081, devices at 375x812 and 768x1024, browser behaviour
 * (refresh, Back, two tabs, a session that ends, a deep link) and network failure.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenant.** The plan's "seeded Bhitarang (read-only)" is not used: the demo tenants are shared with other suites, and a
 *   screen read at 375 px needs the record the step opens, which a test builds under a name of its own (`uniqueName`), so it
 *   finds exactly its own rows. Most tests run in the module's pooled tenant (`tenantFor`, the `tenant` fixture, with a money
 *   world built once per worker by `worldOf`). Two kinds do not: the tests that open a lead run in a tenant of the
 *   worker's own (`leadTenant`: the lead page finds its lead inside `listLeads?limit=200`, a window a pool every run adds
 *   to would outgrow), and Retention runs in a money world of its own (`ownWorld`: the list has no search and pages at 25).
 * - **Portal logins.** The platform accepts 30 invitations an hour per tenant, which the pool shares with the other parts, so
 *   the vendor and client logins are invited once per worker and re-pointed at each test's vendor or project (`desk`).
 * - **Rate-limit address.** Direct API calls go through `asApi`, which files them under the running test's own browser
 *   address and server key (`orders/_helpers.ts`). The builders in `support/tenants.ts` (`portalLogin`, `inviteStaff`)
 *   and in other modules' helpers that call `api(...)` themselves carry no address and cannot be changed from here.
 * - **Widths.** A phone is 375x812 and a tablet 768x1024, set on the page with `setViewportSize` (the fixture's context
 *   is created without the project's `use` options). "No page-level sideways scroll" is
 *   `documentElement.scrollWidth - clientWidth <= 0`; a table that scrolls inside its own card does not count.
 * - **CF-RG-35.** A row control in a priority-3 column is not drawn between 520 and 1100 px, which includes 768. No row of
 *   this part needed one: the controls it taps are in priority-1 and priority-2 columns, so CF-RG-35 is not asserted anywhere.
 * - **Roles.** A row that is not about a role refusal runs as `admin` (every module) or `director` (every module, and
 *   `approve_payment` for the money rows), not as the plan's limited role, so an access-control fix cannot break it. No
 *   row of this part is about a role refusal. Three things keep another login because the screen needs an action or a
 *   stage that the all-module roles do not hold:
 *   - Raise an order needs `create_po`, which `director` lacks (`admin` holds it only since N-05): it runs as `manager` (T-NFR-023, 024), who
 *     also holds the `projects` module the Orders list reads (`proc` does not).
 *   - The upload rows need `upload_document` (T-NFR-077, 078 as `site`).
 *   - Deciding an order is the approval chain's: the role its first stage names decides (`deciderOf`). On a default chain
 *     that is `finance`, which holds the `purchase_orders` module and `approve_po` since CF-RG-101's fix (the standing
 *     decision). The role is read from the chain and its grants from the roles route, so it decides wherever every check
 *     still open is satisfied. The deciding rows (T-NFR-007, 008, 025, 026, 060) decide as
 *     that role while it can; otherwise they assert what every fix of RPT-B-1 and N-01 shares (`expectDeciderRefused`: the
 *     refusal, nothing written; the wording and the screen have not been observed). Their layout halves run as
 *     `director`, which holds every module. Setup that has a role approve (`vendorSide`, and the money builders through
 *     `billOf` and `orderOf`) calls `assertCanApprove`, which fails loudly, naming CF-RG-101, where the approver would be
 *     refused: a setup must not silently stop.
 *   Setup otherwise uses the role that holds the action (`proc` raises orders); `sales` is not used.
 * - **Crash page.** Next's own page for an uncaught server error (no app has an `error.tsx`, RPT-F-2).
 */

export { asApi, testAddress, userOf };

/** A `beforeAll` that provisions a tenant: the platform ceiling's worst case plus a minute. */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

/**
 * A tenant of this spec's own, provisioned once per worker. The lead page finds its lead inside `listLeads?limit=200`, so
 * the tests that open leads (and the ones that need a tenant no other test writes to) cannot use the pooled tenant, which
 * every run of every part of T-NFR adds to.
 */
export function ownTenantOnce(label: string, roles: readonly Role[]): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= provisionTenant(`nfr ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
    return made;
  };
}

/** Next's own page for an uncaught server error. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved. Check your connection and try again — your work on this page is still here.';

export const PHONE = { width: 375, height: 812 } as const;
export const TABLET = { width: 768, height: 1024 } as const;

export type Size = typeof PHONE | typeof TABLET;

/** Go to a path and wait for the staff frame to be interactive. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

/** Set the window, then open a path of the staff app. */
export async function openAt(page: Page, size: Size, path: string): Promise<void> {
  await page.setViewportSize(size);
  await open(page, path);
}

// ----------------------------------------------------------------- layout --

export interface Overflow {
  /** How far the document is wider than the window, in px. */
  readonly by: number;
  /** Up to six elements whose right edge is past the window, outside any table card. */
  readonly wide: readonly string[];
}

export async function overflowOf(page: Page): Promise<Overflow> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const wide = Array.from(document.querySelectorAll('body *'))
      .filter((el) => el.getBoundingClientRect().right > width + 1 && el.closest('.tbl-wrap') === null)
      .slice(0, 6)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0] ?? ''}:${String(Math.round(el.getBoundingClientRect().right))}`);
    return { by: document.documentElement.scrollWidth - width, wide };
  });
}

/** The page does not scroll sideways, naming what is wider than the window when it does. */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const o = await overflowOf(page);
  expect(o.by, `no horizontal page scroll (wider than the window: ${o.wide.join(', ')})`).toBeLessThanOrEqual(0);
}

/** A control is drawn, and its box lies inside the window's width (not off to the side of a scroller). */
export async function expectInsideWidth(page: Page, el: Locator, what: string): Promise<void> {
  await expect(el, `${what} is drawn`).toBeVisible();
  const box = await el.boundingBox();
  const width = await page.evaluate(() => document.documentElement.clientWidth);
  if (box === null) throw new Error(`${what} has no box`);
  expect(box.x, `${what}: left edge`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what}: right edge`).toBeLessThanOrEqual(width + 1);
}

/** A control can be brought into the window by scrolling the page, and is then inside it. */
export async function expectReachable(page: Page, el: Locator, what: string): Promise<void> {
  await el.first().scrollIntoViewIfNeeded();
  await expect(el.first(), `${what} is in the window`).toBeInViewport();
  await expectInsideWidth(page, el.first(), what);
}

/**
 * The words of a cell's text that the browser has broken across lines: a word whose range is drawn in more than one line
 * box has been split inside the word (`overflow-wrap: anywhere` or a narrow cell), not between words. Measured from the
 * layout, so it never depends on the text with or without its line breaks. A line may break at a hyphen ("6-module"):
 * that is between words, so a word is a run without a space or a hyphen.
 */
export async function brokenWords(el: Locator): Promise<string[]> {
  return el.evaluate((root) => {
    const broken: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (const m of text.matchAll(/[^\s\-–]+/g)) {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const lines = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top)));
        if (lines.size > 1) broken.push(m[0]);
      }
    }
    return broken;
  });
}

// ------------------------------------------------------------------- data --

export interface Decider {
  /** The role the tenant's active purchase-order chain names at its first stage. */
  readonly role: Role;
  /** It can decide: every check still open (RPT-B-1: the action, N-01: the module) is satisfied by its grants. */
  readonly mayDecide: boolean;
}

/** A role's grants, as the roles route gives them to the administrator; a retired role, or none, grants nothing. */
async function grantsOfRole(tenant: Tenant, key: string): Promise<{ modules: readonly string[]; actions: readonly string[] }> {
  const roles = expectStatus(
    await asApi(userOf(tenant, 'admin')).get<{ items: Array<{ key: string; modules: string[]; actions: string[]; retired: boolean }> }>('/api/v1/identity/roles'),
    200,
    'read the roles',
  ).items;
  const role = roles.find((r) => r.key === key && !r.retired);
  return { modules: role?.modules ?? [], actions: role?.actions ?? [] };
}

/**
 * Who decides an order in this tenant, and whether they can (CF-RG-101). While CF-RG-101 is open the default chain names
 * `finance`, which holds neither `purchase_orders` nor `approve_po`, so it can decide only while no route checks an action
 * (RPT-B-1) or a module (N-01). Once CF-RG-101 is fixed the role is whichever the chain names and its grants are read: it can
 * decide where each check still open is satisfied.
 */
export async function deciderOf(tenant: Tenant): Promise<Decider> {
  const stages = await db.many(
    `SELECT s.approver_role FROM workflow.approval_stages s
       JOIN workflow.approval_chains c ON c.tenant_id = s.tenant_id AND c.id = s.chain_id
      WHERE c.tenant_id = $1 AND c.entity_type = 'purchase_order' AND c.is_active ORDER BY s.sequence`,
    [tenant.id],
  );
  const first = stages[0] === undefined ? undefined : String(stages[0]['approver_role']);
  if (isOpen('CF-RG-101')) {
    expect(first, 'the default purchase-order chain names finance while CF-RG-101 is open').toBe('finance');
    return { role: 'finance', mayDecide: isOpen('RPT-B-1') && isOpen('N-01') };
  }
  const role = POOL_ROLES.find((r) => r === first);
  if (role === undefined) throw new Error(`the purchase-order chain's first stage names "${String(first)}", which has no login in this tenant`);
  const grants = await grantsOfRole(tenant, role);
  const mayDecide = (isOpen('N-01') || grants.modules.includes('purchase_orders')) && (isOpen('RPT-B-1') || grants.actions.includes('approve_po'));
  return { role, mayDecide };
}

/** A setup in which a role approves an order must not run where that role would be refused: fail, naming CF-RG-101. */
export async function assertCanApprove(tenant: Tenant, role?: Role): Promise<Decider> {
  const decider = await deciderOf(tenant);
  if (!decider.mayDecide || (role !== undefined && decider.role !== role)) {
    throw new Error(
      `CF-RG-101: this setup has ${role ?? decider.role} approve an order, but the chain names ${decider.role} and it ${decider.mayDecide ? 'is not that role' : 'would be refused'} ` +
        '(RPT-B-1 or N-01 is fixed, and the default roles do not let the approver decide). It cannot run until the default roles and chain agree.',
    );
  }
  return decider;
}

/** `fxBill`, which has finance approve the bill's order and acknowledge the bill: asserted first. */
export async function billOf(w: World, testId: string, spec: BillSpec): ReturnType<typeof fxBill> {
  await assertCanApprove(w.tenant, 'finance');
  return fxBill(w, testId, spec);
}

/** `makeOrder`, which has finance approve the order: asserted first. */
export async function orderOf(w: World, vendor: MoneyVendor, o: Parameters<typeof makeOrder>[2] = {}): Promise<MoneyOrder> {
  await assertCanApprove(w.tenant, 'finance');
  return makeOrder(w, vendor, o);
}

/**
 * A vendor of the test's own and an order of it sent for approval (raised by `proc`, so `finance` may decide it). The
 * queue on `/approvals` is the whole tenant's and the pooled tenant is written by every worker, so a test finds its own
 * row by the order's number; the order stays in the queue unless the test decides it.
 */
export async function waitingOrder(tenant: Tenant, testId: string, rate = '145000'): Promise<{ vendor: ShellVendor; order: OrderRef }> {
  const proc = asApi(userOf(tenant, 'proc'));
  const vendor = await makeVendor(proc, uniqueName('Sri Venkateshwara Plywood Traders', testId), testId);
  const order = await sendForApproval(proc, { vendorId: vendor.id, lines: [line(`Commercial plywood, 18 mm — ${testId}`, 25, rate)] });
  return { vendor, order };
}

/** The worker's own tenant for every test that opens a lead (as `admin`), provisioned once per worker. */
export const leadTenant = ownTenantOnce('leads', ['admin']);

const worlds = new Map<string, Promise<World>>();

/**
 * A company vendor with a short name, so a list narrowed to it by `vendor=` draws a filter chip that fits a phone's
 * width (CF-RG-61: a chip never wraps, and `money/_helpers.ts`'s vendors carry the test id and the run in their names).
 */
export async function shortVendor(w: World, seed: string): Promise<MoneyVendor> {
  const name = `Kaveri ${uniqueCode('K', seed, 8).slice(2)}`;
  const code = uniqueCode('VEN', seed, 40);
  const vendorPan = pan(`${seed}:${name}`, 'C');
  const made = expectStatus(
    await asApi(userOf(w.tenant, 'proc')).post<{ id: string }>('/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(`${seed}:${name}`, '29', 'C'), pan: vendorPan }),
    201,
    `create vendor ${name}`,
  );
  await setTdsProfile(w, made.id, { section: '194C', constitution: 'company' });
  return { id: made.id, name, code, kind: 'C', pan: vendorPan };
}

/**
 * The money world of the pooled tenant, built once per worker: the company profile (a GSTIN of state 27, a PAN, a
 * synthetic TAN), the provisional statutory catalogue, and two projects of this worker's own. `money/_helpers.ts`
 * builds the same world in a tenant of its own (`buildWorld`); this one reuses the pooled tenant, so no provisioning
 * ceiling is spent. Loading the catalogue adds only the values the tenant does not have, so a second worker or a
 * second run changes nothing.
 */
export function worldOf(tenant: Tenant): Promise<World> {
  let made = worlds.get(tenant.id);
  if (made === undefined) {
    made = (async () => {
      const admin = asApi(userOf(tenant, 'admin'));
      const company = { gstin: gstin(`co:${tenant.slug}`, '27'), pan: pan(`co:${tenant.slug}`, 'C'), tan: tanOf(tenant.slug) };
      expectStatus(await saveOverRead(() => companyVersion(tenant.id), (expectedVersion) => admin.put('/api/v1/settings/company', { ...company, expectedVersion })), [200, 204], 'set the company profile');
      expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
      const worker = `w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`;
      const project = await seedProject(admin, uniqueCode('NFR', `${worker}:${String(process.pid)}:1`, 32), 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
      const project2 = await seedProject(admin, uniqueCode('NFR', `${worker}:${String(process.pid)}:2`, 32), 'Whitefield lab fit-out', 'Sahyadri Labs Pvt Ltd');
      const world: World = { tenant, project, project2, company, login: null, loginMade: null };
      // one vendor login of this worker's own: the shared tenant's other workers would otherwise each try to invite
      // the same address (`vendorLoginFor` names it after the tenant), and the second invitation is refused
      const seed = await shortVendor(world, `login ${worker} ${String(process.pid)}`);
      const login = await portalLogin(tenant, 'vendor', seed.id, `NFR vendor ${worker} ${String(process.pid)}`);
      world.login = login;
      world.loginMade = Promise.resolve(login);
      return world;
    })();
    worlds.set(tenant.id, made);
  }
  return made;
}

export type { Tenant };

// ------------------------------------------------------------ record panes --

/**
 * The record a tap on a list row opens: today the pane (`aside.pane`); N-20's fix may draw a sheet or a drawer instead
 * ("opens where the user is looking (a sheet or drawer), or the page scrolls to it"), so a dialog counts too.
 */
export const recordView = (page: Page): Locator => page.locator('main aside.pane').or(page.getByRole('dialog')).first();

/**
 * A tap on a list row, as N-20 logged it: the page reloads at the top, the record is drawn below the fold, and Escape does
 * not close it. Returns what the page did, so the caller can pin it to the bug's symptom or to its fix.
 */
export interface PaneTap {
  readonly scrollY: number;
  /** Any part of the record lies inside the window. */
  readonly paneInViewport: boolean;
  /** Where the record's top edge is, from the window's top, and how tall the window is. */
  readonly paneTop: number;
  readonly windowHeight: number;
}

export async function tapRow(page: Page, row: Locator, param: string, id: string): Promise<PaneTap> {
  const record = recordView(page);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await expect(page).toHaveURL(new RegExp(`[?&]${param}=${id}`));
  await expect(record).toBeVisible();
  const box = await record.boundingBox();
  const windowHeight = await page.evaluate(() => window.innerHeight);
  if (box === null) throw new Error('the record has no box');
  return {
    scrollY: await page.evaluate(() => window.scrollY),
    paneInViewport: box.y < windowHeight && box.y + box.height > 0,
    paneTop: Math.round(box.y),
    windowHeight,
  };
}

/**
 * Press Escape and say whether the record went away, waiting up to `wait` ms for it to: two seconds where the point is that
 * nothing happens (N-20's symptom).
 */
export async function escapeClosesPane(page: Page, wait = 2_000): Promise<boolean> {
  await page.keyboard.press('Escape');
  try {
    await recordView(page).waitFor({ state: 'detached', timeout: wait });
    return true;
  } catch {
    return false;
  }
}

/** N-20 as logged on a phone: the record is drawn below the fold, the page stays at its top, and Escape leaves it open. */
export async function expectBelowTheFold(page: Page, tap: PaneTap): Promise<void> {
  expect(tap.scrollY, 'the page stays at its top').toBe(0);
  expect(tap.paneInViewport, `the record's top is at ${String(tap.paneTop)} px in a window ${String(tap.windowHeight)} px tall`).toBe(false);
  expect(await escapeClosesPane(page), 'Escape closes the record').toBe(false);
}

/**
 * N-20 at a tablet: what holds on every list is that Escape does not close the record. Whether it lands in view depends on how
 * tall the page above it is, so only the part every list shares is pinned.
 */
export async function expectNoEscape(page: Page): Promise<void> {
  expect(await escapeClosesPane(page), 'Escape closes the record').toBe(false);
}

/** N-20 fixed: the record is where the person looks, and Escape closes it and clears it from the address. */
export async function expectInView(page: Page, param: string): Promise<void> {
  await expect(recordView(page)).toBeInViewport();
  // Closing is a navigation the server answers (the kit's rule for a list's links): the list page is rendered again before
  // the pane goes, as the record's own page was to open it, 2.1 s under the suite's three workers in T-NFR-033's trace
  // (2026-11-17). So the fixed branch waits as long as the suite waits for anything to show, not the symptom's two seconds.
  expect(await escapeClosesPane(page, 15_000), 'Escape closes the record').toBe(true);
  // the Close navigates in place, so the address changes with the render, not before it
  await expect.poll(() => new URL(page.url()).searchParams.get(param), { message: 'the address no longer names the record' }).toBeNull();
}

// ----------------------------------------------------------------- portals --

export const PORTAL_VENDOR = '/api/v1/portal/vendor';

/** Two works-contract lines at 18%, for a vendor's order: taxable ₹1,82,000.00, GST ₹32,760.00, gross ₹2,14,760.00. */
export const PORTAL_LINES: readonly WireLine[] = [
  { description: 'Electrical first fix, level 2: conduiting and DB dressing', hsnSac: '9954', quantityWhole: 1, quantityMillionths: 0, unitRate: '10000000', gstRate: 1800 },
  { description: 'Supply and fix modular switches and sockets', hsnSac: '8536', quantityWhole: 1, quantityMillionths: 0, unitRate: '8200000', gstRate: 1800 },
];

export interface Desk {
  readonly email: string;
  readonly principalId: string;
}

/** The worker's own index: stable when a worker restarts after a failure, so its logins are found again. */
function workerIndex(): string {
  return process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '0';
}

/**
 * A portal login of this worker's, pointed at one subject and at nothing else. The platform accepts 30 invitations an hour
 * per tenant and the module's tenant is shared with the other parts of T-NFR, so a login is invited once per worker and
 * slot, and every later test unlinks what the last one linked and links its own subject (as `vendor-portal/_helpers.ts` does
 * for its desks).
 */
async function desk(tenant: Tenant, kind: 'vendor' | 'client', subjectId: string, slot: string): Promise<Desk> {
  const label = `NFR ${kind} ${slot} w${workerIndex()}`;
  const email = `${kind}.${label.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${tenant.slug}@regress.example`;
  const admin = asApi(userOf(tenant, 'admin'));
  const existing = await db.maybe(`SELECT id::text AS id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]);
  if (existing === undefined) {
    const made = await portalLogin(tenant, kind, subjectId, label);
    return { email: made.email, principalId: made.principalId };
  }
  const principalId = String(existing['id']);
  const links = await db.many(`SELECT subject_id::text AS subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, principalId]);
  const base = kind === 'vendor' ? `/api/v1/settings/vendor-accounts/${principalId}/vendors` : `/api/v1/settings/client-accounts/${principalId}/projects`;
  for (const l of links) {
    if (String(l['subject_id']) === subjectId) continue;
    expectStatus(await admin.del(`${base}/${String(l['subject_id'])}`), [200, 204], `unlink ${String(l['subject_id'])}`);
  }
  if (!links.some((l) => String(l['subject_id']) === subjectId)) {
    expectStatus(await admin.post(base, kind === 'vendor' ? { vendorId: subjectId } : { projectId: subjectId }), [200, 201, 204], `link ${subjectId}`);
  }
  return { email, principalId };
}

/** A portal login of this worker's, linked to `vendor` alone. */
export async function vendorDesk(tenant: Tenant, vendor: { id: string }): Promise<Desk> {
  return desk(tenant, 'vendor', vendor.id, 'desk');
}

export interface VendorSide {
  readonly vendor: VendorRef;
  readonly email: string;
  /** The order issued to the vendor: raised and submitted by proc, approved by the role the chain names (see `assertCanApprove`). */
  readonly order: PoRef;
}

/** A vendor of the test's own (state 29), an order issued to it, and a portal login linked to that vendor alone. */
export async function vendorSide(tenant: Tenant, testId: string, o: { accepted?: boolean; lines?: readonly WireLine[] } = {}): Promise<VendorSide> {
  const vendor = await makeOrderVendor(tenant, testId, 'Prakashdeep Electricals LLP', { state: '29' });
  const decider = await assertCanApprove(tenant);
  const proc = asApi(userOf(tenant, 'proc'));
  const submitted = await submit(proc, await raise(proc, { vendorId: vendor.id, lines: o.lines ?? PORTAL_LINES }));
  await approve(asApi(userOf(tenant, decider.role)), submitted.id);
  const order = await readPo(proc, submitted.id);
  const login = await vendorDesk(tenant, vendor);
  if (o.accepted === true) {
    expectStatus(await asApi(login.email).post(`${PORTAL_VENDOR}/orders/${order.id}/acceptance`, { decision: 'accepted' }), 201, `accept ${order.number}`);
  }
  return { vendor, email: login.email, order };
}

/** A client-portal login of this worker's, linked to one project alone. */
export async function clientDesk(tenant: Tenant, projectId: string): Promise<Desk> {
  return desk(tenant, 'client', projectId, 'desk');
}

// ---------------------------------------------------- the vendor portal --

/** A portal page opened, and not the sign-in throttle. */
export async function openPortal(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expectNotThrottled(page);
  await expect(page.locator('main, .p-body').first()).toBeVisible();
}

export const portalCards = (page: Page): Locator => page.locator('.p-body ul.card-list > li.card');

/** The card whose bold number is exactly `number`. */
export const portalCard = (page: Page, number: string): Locator => portalCards(page).filter({ has: page.locator('.top b').getByText(number, { exact: true }) });

export const billForm = (page: Page): Locator => page.locator('#send-a-bill form');

export interface BillFill {
  readonly order?: string;
  readonly number?: string;
  readonly amount?: string;
  readonly narrative?: string;
}

/** Fill the Send a bill form (the order by its number; a field left out is left alone). */
export async function fillBill(form: Locator, f: BillFill): Promise<void> {
  if (f.order !== undefined) await form.getByLabel('For order', { exact: true }).selectOption({ label: f.order });
  if (f.number !== undefined) await form.getByLabel('Your bill number', { exact: true }).fill(f.number);
  if (f.amount !== undefined) await form.getByLabel('Amount', { exact: true }).fill(f.amount);
  if (f.narrative !== undefined) await form.getByLabel('What this bill covers', { exact: true }).fill(f.narrative);
}

/** The form is React's: its submit button is drawn and its idempotency key is filled. */
export async function billFormReady(page: Page): Promise<Locator> {
  const form = billForm(page);
  await expect(form.getByRole('button', { name: 'Send bill', exact: true })).toBeVisible();
  await expect(form.locator('input[name="idempotencyKey"]')).toHaveValue(/^[0-9a-f-]{36}$/);
  return form;
}

export interface VendorBill {
  readonly billNumber: string;
  readonly amountClaimed: string;
  readonly state: string;
}

/** The bills a vendor has sent against an order, oldest first. */
export async function billsOfOrder(tenant: Tenant, orderId: string): Promise<VendorBill[]> {
  const rows = await db.many(
    `SELECT bill_number, amount_claimed::text AS amount_claimed, state FROM procurement.vendor_bills
      WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY submitted_at, id`,
    [tenant.id, orderId],
  );
  return rows.map((r) => ({ billNumber: String(r['bill_number']), amountClaimed: String(r['amount_claimed']), state: String(r['state']) }));
}


// ------------------------------------------------------- refresh and Back --

export interface Navigation {
  /** The POSTs the page sent while the navigation ran: a reload or a Back must send none. */
  readonly posts: readonly string[];
  /** The dialogs it raised (a "confirm form resubmission" prompt would be one), dismissed. */
  readonly dialogs: readonly string[];
}

/**
 * Run a navigation (a reload, a Back) and report what the browser sent and asked. Only a NAVIGATION POST is recorded: it is
 * how a browser re-sends a native form post when the page is reloaded or stepped back to, which is the resubmission these
 * rows look for. A server action's fetch POST is never re-sent by a reload, and a record page posts one of its own on every
 * load (the Recent note, CF-RG-10), so counting every POST read that note as a resubmission. A bare GET shows up in neither.
 */
export async function watchNavigation(page: Page, navigate: () => Promise<unknown>, o: { staff?: boolean } = {}): Promise<Navigation> {
  const posts: string[] = [];
  const dialogs: string[] = [];
  const onRequest = (r: { method: () => string; url: () => string; isNavigationRequest: () => boolean }): void => {
    if (r.method() === 'POST' && r.isNavigationRequest()) posts.push(r.url());
  };
  const onDialog = (d: { message: () => string; dismiss: () => Promise<void> }): void => {
    dialogs.push(d.message());
    void d.dismiss();
  };
  page.on('request', onRequest);
  page.on('dialog', onDialog);
  try {
    await navigate();
    await page.waitForLoadState('load');
    // anything a resubmission would send is on the wire by now: the staff frame is interactive
    if (o.staff !== false) await pageHydrated(page);
  } finally {
    page.off('request', onRequest);
    page.off('dialog', onDialog);
  }
  return { posts, dialogs };
}

// ---------------------------------------------------- deciding an order --

/**
 * What every fix of RPT-B-1 and N-01 shares when the decider cannot decide (`mayDecide` is false): the decision is refused and
 * nothing is written. RPT-B-1's fix (an action checked) answers 403 FORBIDDEN; N-01's fix (a module checked) answers NOT FOUND
 * for a module the role lacks (`services/host/src/api/modules.ts:47-60`, `apps/web/lib/routes.ts:25-26`), so where N-01 is
 * closed 403 or 404 is accepted, and 403 FORBIDDEN is pinned only where RPT-B-1 is the one closed. The body carries
 * `expectedVersion` (what the order showed when it was sent), which today's contract ignores and RPT-D-3's fix requires,
 * so the answer is the access refusal and not a validation one. When a page is given, the decider's own Approvals page is
 * opened too and must not be Next's error page (what it draws instead has not been observed).
 */
export async function expectDeciderRefused(tenant: Tenant, decider: Decider, order: { id: string; version: number }, page?: Page): Promise<void> {
  const res = await asApi(userOf(tenant, decider.role)).post<{ code: string }>(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: order.version });
  if (isOpen('N-01')) expect([res.status, res.body.code]).toEqual([403, 'FORBIDDEN']);
  else expect([403, 404]).toContain(res.status);
  expect(await orderStateOf(tenant.id, order.id)).toBe('pending_approval');
  expect(await decisionsOf(tenant.id, order.id)).toEqual([]);
  if (page !== undefined) {
    await page.goto(`/approvals?order=${order.id}`);
    await expect(page.locator('main, body').first()).toBeVisible();
    expect(await page.getByText(ERROR_PAGE).count(), "Approvals is not Next's error page").toBe(0);
  }
}

export async function orderStateOf(tenantId: string, orderId: string): Promise<string> {
  return String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenantId, orderId]));
}

/** The decisions recorded for an order, oldest first. */
export async function decisionsOf(tenantId: string, orderId: string): Promise<string[]> {
  const rows = await db.many(
    `SELECT decision FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = 'purchase_order' AND entity_id = $2 ORDER BY occurred_at, id`,
    [tenantId, orderId],
  );
  return rows.map((r) => String(r['decision']));
}

// -------------------------------------------------------------- N-05 --

/**
 * Today's and a project Overview's "Raise an order" link was drawn for every login (N-05), and `admin` lacked `create_po`.
 * N-05's own entry says the grant is the defect, so a fix is either the link gone for a login without `create_po`, or
 * `admin` granted it and the link going where an order is raised: the fixed branch reads admin's grants and asserts
 * whichever the tenant has. Each link is judged by its own destination: Today's opens the Raise form, with a vendor made
 * here first so the form has one to raise to (as T-SHELL-147 does; a targeted run can find the pool tenant with none);
 * the Overview's opens the project's BOQ, where an order is raised from its lines.
 */
export async function expectRaiseOffered(page: Page, tenant: Tenant, raise: Locator): Promise<void> {
  await bug('N-05', {
    symptom: async () => {
      await expectReachable(page, raise, 'Raise an order');
    },
    fixed: async () => {
      const grants = await grantsOfRole(tenant, 'admin');
      if (!grants.actions.includes('create_po')) {
        await expect(raise).toHaveCount(0);
        return;
      }
      await expectReachable(page, raise, 'Raise an order');
      const href = (await raise.getAttribute('href')) ?? '';
      const fromBoq = /^\/projects\/[^/]+\/boq$/.test(href);
      if (!fromBoq) expect(href, 'the link opens the Raise form').toMatch(/new=1/);
      const opened = await page.context().newPage();
      try {
        await opened.goto(`${new URL(page.url()).origin}${href}`);
        if (fromBoq) await expect(opened.locator('main header.pgh h1.pt')).toHaveText(/BOQ/i);
        else {
          // one per test: a vendor code is unique in the tenant, and every Today row runs this
          await makeVendor(asApi(userOf(tenant, 'proc')), 'Sri Venkateshwara Plywood Traders', `nfr-raise-${test.info().testId}`);
          await opened.reload();
          await expect(opened.locator('#raise-order form')).toBeVisible();
        }
      } finally {
        await opened.close();
      }
    },
  });
}
