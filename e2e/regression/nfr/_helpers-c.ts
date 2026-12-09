import { bug, isOpen } from '../support/known-bugs';
import { expect, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { signIn } from '../support/auth';
import { ORIGIN, type AppName } from '../support/env';
import { pageHydrated } from '../support/hydration';
import { addressFor } from '../auth/_helpers';
import { testCtx, type Actor } from '../security/_helpers-b';
import { expectNotThrottled } from '../support/throttle';
import { CREDENTIAL, DEMO } from '../../routes';

export { expectOwnBucket } from '../security/_helpers-b';

/**
 * Module-local helpers for T-NFR, part c: T-NFR-290 to -368, the accessibility smoke, one test per screen.
 *
 * **What "a11y smoke" is here.** The plan defines it in one sentence (70-security-nfr.md, T-NFR (5)): open the screen
 * at 1280 as the role that reaches it; every focusable element (`a[href]`, `button`, `input`, `select`, `textarea`,
 * `[tabindex]`) has a non-empty accessible name; one `h1`; a `main` landmark; Tab reaches the primary action. It names
 * no axe rule, and no axe package is installed (`grep axe package.json e2e/*.ts` finds nothing), so the four checks are
 * written by hand in `auditPage`. Nothing was added to the repo's dependencies.
 *
 * **Each row names the defects it carries.** A spec passes the IDs its plan row lists as `bugs` (`bug:CF-RG-94,CF-RG-96`).
 * For each mechanism the audit finds its elements from the DOM alone, never from the name or the labels, so a fix that
 * only names them cannot make them vanish before `bug()` is reached. A fix that removes the elements themselves (unique
 * ids for CF-RG-93 remove every duplicate-id member) makes the symptom fail, by name, which is the signal to close the ID:
 * - a row that lists the ID calls `bug()`: while open, the mechanism's elements must exist and the unnamed ones must be
 *   exactly the ones with no other source of a name; fixed, none of them is unnamed;
 * - a row that does not list the ID asserts that no element of the mechanism is unnamed, so a new instance fails loudly.
 *
 * **Plan deviations written once, here.**
 *
 * - **Seeded tenants, read-only.** The plan names "seeded tenant (read-only)" and so does this module: every test opens
 *   its screen as the seeded demo principal of that app (`routes.ts` `CREDENTIAL`: Bhitarang's administrator, the
 *   platform operator, the vendor-portal and client-portal logins) and writes nothing. The ids a path needs
 *   (`[projectId]`, `[itemId]`, `[id]`, `[vendorId]`, `[leadId]`, the client's `[projectId]`) are the FIRST record of
 *   each list, read once per worker through the API, as `e2e/design-gates.spec.ts` does. The role column of the plan
 *   ("ops", "client", "vendor", "admin") is these four logins. The two sign-in screens are opened with no cookie,
 *   because signed in they redirect away.
 * - **The administrator is drawn no decision controls on these two screens.** The plan names `admin` for `/approvals`
 *   and `/purchase-orders/[id]`. What the audit saw (2026-11-04, fresh seed): `/approvals` without `?order=` is the queue
 *   alone, with no record pane and so no decide form (its buttons are the filters, Apply and "Approval steps"); the first
 *   order of the seed, which `/purchase-orders/[id]` opens, is Approved, so `order.state === 'pending_approval'` is false
 *   and no `DecisionPane` is drawn (its only button is Rename), and "No approval chain is configured" is not shown. The
 *   decision form is gated by `ownOrder` (the viewer is the requester: `approvals/forms.tsx:29-35`), and where it is
 *   drawn it would be audited like any other control. So the approve and decline controls are not audited by these two
 *   rows because the screens do not draw them for this record, not because of the role.
 * - **The accessible name is the browser's.** It is read from Chromium's accessibility tree over CDP
 *   (`Accessibility.getFullAXTree`), not computed by hand. A focusable the tree does not expose at all (aria-hidden,
 *   presentational) is a finding of its own (`notExposed`).
 * - **Which elements count as focusable.** The plan's selector, kept to the elements the user can reach: rendered
 *   (a box, `visibility: visible`, not inside `[inert]`, not in the closed body of a `<details>`: the bar's person menu
 *   holds Sign out there, which the accessibility tree does not expose and Tab does not reach until it opens), not
 *   `input[type=hidden]`. The one exclusion for `tabindex` is the skip target: a `main` (or `[role=main]`) with a
 *   negative tabindex (`<main id="content" tabindex="-1">` of both app shells). Every other `[tabindex]` element is
 *   counted whatever its value, so a row of a list (`data-row`) is counted although only the active row has
 *   `tabindex=0` (the arrow keys move focus to the others). A disabled control IS counted: a name is not optional
 *   because the control is off today.
 * - **"One h1" and "a main landmark".** Exactly one rendered `h1`, and exactly one rendered `main` (or `[role=main]`):
 *   a second landmark is as wrong as none. The `h1` is also checked not to be Next's own error or not-found page
 *   (its text "This page couldn't load" / "This page could not be found", or a bare three-digit status such as the
 *   "404" of `<h1 class="next-error-h1">`), so an error page can never pass as "a page with one h1". The rows do not
 *   assert each screen's heading text.
 * - **"The primary action".** The plan does not say which control that is. It is the first enabled `.btn.primary`
 *   inside `main` (the design system's primary button), else the first enabled, reachable link, button or field inside
 *   `main`. Where a screen has no `main` (CF-RG-91 open) the same search runs inside its content container
 *   `.p-body`, so Tab is exercised there today. A container with no reachable control has no primary action, and that
 *   is recorded, not failed: vendor documents and payments and client billing hold only read-only content.
 *   Tab is pressed from a document with nothing focused until that element has focus, for at most
 *   as many presses as the page has tab stops (focusables, `summary` elements and scrollable boxes) plus three, so a trap or an
 *   unreachable control fails rather than hangs.
 * - **Rate-limit address.** Each test's browser context carries an `X-Forwarded-For` of its own (`addressFor`), and the
 *   ids are read with `testCtx` (its own `x-cog-browser-address` and the server key). A signed-in page load DOES charge a
 *   bucket: `api:<tenant>` (`principal-resolver.ts:96`, 6000 a minute for the whole tenant, shared by every worker on
 *   the seeded tenant), so `expectNotThrottled` after the load is the guard, and `expectOwnBucket` (the sign-in bucket
 *   of the test's address) is asserted in one test only (T-NFR-303).
 */

/** Next's own page for an uncaught server error, and its not-found page ("404" in `.next-error-h1` is tested separately). */
export const NEXT_ERROR = /This page couldn.t load|This page could not be found|Application error/i;

// ------------------------------------------------------------------ ids --

interface Ids {
  readonly projectId: string;
  readonly itemId: string;
  readonly id: string;
  readonly vendorId: string;
  readonly leadId: string;
  readonly clientProjectId: string;
}

let cached: Promise<Ids> | null = null;

async function first(api: Actor, path: string, what: string): Promise<string> {
  const res = await api.get<{ items: Array<{ id: string }> }>(path);
  if (res.status !== 200) throw new Error(`GET ${path} → ${String(res.status)} ${res.text.slice(0, 200)}`);
  const one = res.body.items[0];
  if (one === undefined) throw new Error(`the seed produced no ${what}, so a screen under it cannot be opened`);
  return one.id;
}

/** The first record of each list in the seeded demo tenants, read once per worker. `address` files the reads. */
export function seededIds(address: string): Promise<Ids> {
  cached ??= (async () => {
    const ctx = testCtx(address);
    const admin = ctx.as(DEMO.admin);
    const projectId = await first(admin, '/api/v1/projects', 'projects');
    return {
      projectId,
      itemId: await first(admin, `/api/v1/projects/${projectId}/boq`, 'BOQ lines'),
      id: await first(admin, '/api/v1/purchase-orders', 'orders'),
      vendorId: await first(admin, '/api/v1/purchase-orders/vendors', 'vendors'),
      leadId: await first(admin, '/api/v1/projects/leads', 'leads'),
      clientProjectId: await first(ctx.as(CREDENTIAL['client-portal']), '/api/v1/portal/client/projects', 'client projects'),
    };
  })().catch((error: unknown) => {
    // a failed read must not be the answer for every later test of this worker
    cached = null;
    throw error;
  });
  return cached;
}

/** A route pattern with its `[params]` filled from the seed. */
export function pathFor(pattern: string, ids: Ids, app: AppName): string {
  if (app === 'client-portal') return pattern.replace('[projectId]', ids.clientProjectId);
  return pattern
    .replace('[projectId]', ids.projectId)
    .replace('[itemId]', ids.itemId)
    .replace('[id]', ids.id)
    .replace('[vendorId]', ids.vendorId)
    .replace('[leadId]', ids.leadId);
}

// --------------------------------------------------------------- the page --

/** A context for one test: 1280x800 (the plan's width), an address of its own, and the app's seeded login unless signed out. */
export async function openScreen(
  browser: Browser,
  testId: string,
  app: AppName,
  pattern: string,
  options: { signedOut?: boolean } = {},
): Promise<{ context: BrowserContext; page: Page; address: string }> {
  const address = addressFor(testId);
  const context = await browser.newContext({
    baseURL: ORIGIN[app],
    viewport: { width: 1280, height: 800 },
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
    extraHTTPHeaders: { 'X-Forwarded-For': address },
  });
  if (options.signedOut !== true) await signIn(context, app, CREDENTIAL[app]);
  const page = await context.newPage();
  const ids = await seededIds(address);
  await page.goto(pathFor(pattern, ids, app), { waitUntil: 'networkidle' });
  // the staff frame is React's once its top bar is; the other apps have no such frame to wait for
  if (app === 'web' && options.signedOut !== true) await pageHydrated(page);
  await expectNotThrottled(page);
  return { context, page, address };
}

// ------------------------------------------------------------------ audit --

/**
 * Why a focusable can have no accessible name, when the cause is a known mechanism. Membership is decided from the DOM
 * alone, never from the name or the labels, so it does not change when a fix gives the element a name.
 *
 * - `duplicate-id`: a field (`input`, `select`, `textarea`) whose `id` is also the id of an EARLIER element. Its
 *   `<label for>` resolves to the first element carrying the id (`id={name}` in `packages/design-system/src/form.tsx:144,202,247`).
 * - `row-selection`: a row that `useRowSelection().rowProps` marked (`data-row`, `packages/design-system/src/row-selection.ts:77-79`):
 *   a `tr` or `li` with no role of its own.
 * - `picker-select`: the `<select>` of a `Picker`, whose `<label for>` points at the search box beside it
 *   (`packages/design-system/src/picker.tsx:101,103,115-116`).
 *
 * `bare` is the subset of a mechanism's members with no other source of a name (no `aria-label`, `aria-labelledby`,
 * `title`, `placeholder` for a field, no label of its own; for a row also no `role`), which is the set the symptom
 * says is unnamed.
 */
export type Kind = 'duplicate-id' | 'row-selection' | 'picker-select';
const KINDS: readonly Kind[] = ['duplicate-id', 'row-selection', 'picker-select'];

type ByKind = Readonly<Record<Kind, readonly string[]>>;

export interface Audit {
  /** The rendered h1s' text. */
  readonly h1: readonly string[];
  /** The first h1: its accessible name (from the accessibility tree), its text, the view switch's own text, and whether it holds a menu or form. */
  readonly h1Name: string | null;
  readonly h1Own: string;
  readonly h1Lead: string;
  readonly h1HasMenu: boolean;
  /** Whether an h1 is Next's not-found or error heading (`.next-error-h1`, or a bare status). */
  readonly h1IsStatus: boolean;
  /** How many rendered `main` landmarks. */
  readonly main: number;
  /** How many focusables were examined. */
  readonly focusables: number;
  /** Every focusable each mechanism describes, named or not. */
  readonly members: ByKind;
  /** Those of them with no other source of a name. */
  readonly bare: ByKind;
  /** Those whose accessible name is empty. */
  readonly unnamedMembers: ByKind;
  /** Unnamed focusables no mechanism describes: `<tag attrs…> in ancestors`. */
  readonly unnamedOther: readonly string[];
  /** Focusables the accessibility tree does not expose, with why. */
  readonly notExposed: readonly string[];
  /** Where the primary action was searched: the `main`, or the `.p-body` content container of a screen with no `main`. */
  readonly scope: 'main' | 'content' | null;
  /** The primary action, as `<tag attrs…>`, or null when the scope holds no reachable control. */
  readonly primary: string | null;
  /** Whether Tab, pressed from nothing focused, put focus on it. */
  readonly primaryReached: boolean;
}

interface Found {
  readonly index: number;
  readonly desc: string;
  readonly kind: Kind | null;
  readonly bare: boolean;
}

interface Marked {
  focusables: Found[];
  tabStops: number;
  h1: string[];
  main: number;
  scope: 'main' | 'content' | null;
  primary: string | null;
  h1Own: string;
  h1Lead: string;
  h1HasMenu: boolean;
  h1IsStatus: boolean;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

/** Mark the focusables (and the primary action and first h1) in the page and describe them. Removed again by `unmark`. */
async function mark(page: Page): Promise<Marked> {
  return page.evaluate((selector) => {
    const rendered = (el: Element): boolean => {
      if (el.getClientRects().length === 0) return false;
      if (getComputedStyle(el).visibility === 'hidden') return false;
      if (el.closest('[inert]') !== null) return false;
      // the content of a closed <details> has a layout box but is neither exposed nor reachable until it opens
      for (let d = el.closest('details'); d !== null; d = d.parentElement?.closest('details') ?? null) {
        if (!d.open && !(d.querySelector(':scope > summary')?.contains(el) ?? false)) return false;
      }
      return true;
    };
    const describe = (el: Element): string => {
      const attrs = Array.from(el.attributes)
        .filter((a) => ['id', 'class', 'type', 'name', 'href', 'role', 'placeholder', 'title', 'tabindex', 'aria-label'].includes(a.name))
        .map((a) => `${a.name}="${a.value.slice(0, 60)}"`)
        .join(' ');
      const where: string[] = [];
      for (let up = el.parentElement; up !== null && where.length < 3; up = up.parentElement) {
        const cls = String(up.getAttribute('class') ?? '').split(' ')[0] ?? '';
        if (up.id !== '' || cls !== '') where.push(`${up.tagName.toLowerCase()}${up.id === '' ? '' : `#${up.id}`}${cls === '' ? '' : `.${cls}`}`);
      }
      return `<${el.tagName.toLowerCase()}${attrs === '' ? '' : ` ${attrs}`}> in ${where.join(' < ')}`;
    };
    const native = (el: Element): boolean => /^(a|button|input|select|textarea)$/i.test(el.tagName);
    const has = (el: Element, attrs: string[]): boolean => attrs.some((a) => (el.getAttribute(a) ?? '') !== '');
    const ownLabel = (el: Element): boolean => ((el as HTMLInputElement).labels?.length ?? 0) > 0;
    const isField = (el: Element): boolean => el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
    const pickerSelect = (el: Element): boolean => {
      if (!(el instanceof HTMLSelectElement)) return false;
      const label = el.closest('.field')?.querySelector('label[for]');
      const target = label === null || label === undefined ? null : document.getElementById(label.getAttribute('for') ?? '');
      return target instanceof HTMLInputElement && target.type === 'search';
    };
    // membership: from the DOM alone
    const kindOf = (el: Element): 'duplicate-id' | 'row-selection' | 'picker-select' | null => {
      if (isField(el) && el.id !== '' && document.getElementById(el.id) !== el) return 'duplicate-id';
      if (el.hasAttribute('data-row') && !native(el)) return 'row-selection';
      if (pickerSelect(el)) return 'picker-select';
      return null;
    };
    // the subset with no other source of a name
    const isBare = (el: Element, kind: string | null): boolean => {
      if (kind === 'duplicate-id') return !has(el, ['aria-label', 'aria-labelledby', 'placeholder', 'title']) && !ownLabel(el);
      if (kind === 'row-selection') return !has(el, ['role', 'aria-label', 'aria-labelledby', 'title']);
      if (kind === 'picker-select') return !has(el, ['aria-label', 'aria-labelledby', 'title']) && !ownLabel(el);
      return false;
    };
    const focusables = Array.from(document.querySelectorAll(selector)).filter((el) => {
      if (el instanceof HTMLInputElement && el.type === 'hidden') return false;
      // the only excluded tabindex: the skip target, a main landmark that script focuses
      if (el.matches('main, [role="main"]') && Number(el.getAttribute('tabindex')) < 0) return false;
      return rendered(el);
    });
    focusables.forEach((el, i) => el.setAttribute('data-a11y-idx', String(i)));

    const main = Array.from(document.querySelectorAll('main, [role="main"]')).filter(rendered);
    const content = main.length === 0 ? Array.from(document.querySelectorAll('.p-body')).filter(rendered) : [];
    const scopeEls = main.length > 0 ? main : content;
    const reachable = (el: Element): boolean => !el.matches(':disabled') && Number(el.getAttribute('tabindex') ?? '0') >= 0;
    const inScope = (el: Element): boolean => scopeEls.some((m) => m.contains(el));
    const primary =
      focusables.find((el) => inScope(el) && el.matches('.btn.primary') && reachable(el)) ??
      focusables.find((el) => inScope(el) && native(el) && reachable(el)) ??
      null;
    primary?.setAttribute('data-a11y-primary', '');

    const h1First = Array.from(document.querySelectorAll('h1')).find(rendered) ?? null;
    h1First?.setAttribute('data-a11y-h1', '');
    // the stops Tab can make: the focusables, every summary, and the boxes the browser lets the keyboard scroll
    const scrollers = Array.from(document.querySelectorAll('body *')).filter((el) => {
      const style = getComputedStyle(el);
      const scrolls = /auto|scroll/.test(`${style.overflowX} ${style.overflowY}`);
      return scrolls && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) && rendered(el);
    }).length;
    const summaries = Array.from(document.querySelectorAll('summary')).filter(rendered).length;
    return {
      focusables: focusables.map((el, i) => {
        const kind = kindOf(el);
        return { index: i, desc: describe(el), kind, bare: isBare(el, kind) };
      }),
      tabStops: focusables.length + summaries + scrollers,
      h1: Array.from(document.querySelectorAll('h1')).filter(rendered).map((el) => (el.textContent ?? '').trim()),
      main: main.length,
      scope: main.length > 0 ? 'main' : content.length > 0 ? 'content' : null,
      primary: primary === null ? null : describe(primary),
      h1Own: (h1First?.textContent ?? '').trim(),
      h1Lead: (h1First?.querySelector('summary.view-switch')?.textContent ?? '').trim(),
      h1HasMenu: h1First?.querySelector('details, form, input, select, textarea, button, [role="listbox"], [role="option"], .views-group') != null,
      h1IsStatus: Array.from(document.querySelectorAll('h1')).some((el) => el.matches('.next-error-h1') || /^\d{3}$/.test((el.textContent ?? '').trim())),
    };
  }, FOCUSABLE);
}

async function unmark(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const attr of ['data-a11y-idx', 'data-a11y-primary', 'data-a11y-h1']) {
      document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
    }
  });
}

/** The accessible name and exposure of every element carrying `attr`, from the browser's accessibility tree. */
async function names(cdp: CDPSession, attr = 'data-a11y-idx'): Promise<Map<number, { name: string; ignored: string | null }>> {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: `[${attr}]` });
  const byBackend = new Map<number, number>();
  for (const nodeId of nodeIds) {
    const { node } = await cdp.send('DOM.describeNode', { nodeId });
    const attrs = node.attributes ?? [];
    const at = attrs.indexOf(attr);
    byBackend.set(node.backendNodeId, attr === 'data-a11y-idx' ? Number(attrs[at + 1]) : 0);
  }
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const out = new Map<number, { name: string; ignored: string | null }>();
  for (const n of nodes) {
    if (n.backendDOMNodeId === undefined) continue;
    const index = byBackend.get(n.backendDOMNodeId);
    if (index === undefined) continue;
    const reasons = (n.ignoredReasons ?? []).map((r) => r.name).join(', ');
    out.set(index, { name: String(n.name?.value ?? '').trim(), ignored: n.ignored === true ? reasons : null });
  }
  return out;
}

/** Press Tab from a document with nothing focused until the primary action has focus. */
async function tabToPrimary(page: Page, stops: number): Promise<boolean> {
  await page.evaluate(() => {
    // Tab starts from the sequential-focus starting point, which `blur()` leaves where an autofocused field put it:
    // focus the body itself, so the first press goes to the first tab stop of the page
    document.body.setAttribute('tabindex', '-1');
    document.body.focus();
    document.body.removeAttribute('tabindex');
    window.scrollTo(0, 0);
  });
  for (let press = 0; press < stops + 3; press += 1) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(() => document.activeElement?.hasAttribute('data-a11y-primary') === true)) return true;
  }
  return false;
}

/** Measure the four checks on the page as it stands. */
export async function auditPage(page: Page): Promise<Audit> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const found = await mark(page);
    const tree = await names(cdp);
    const h1Name = found.h1.length === 0 ? null : ((await names(cdp, 'data-a11y-h1')).get(0)?.name ?? null);
    const empty = (): Record<Kind, string[]> => ({ 'duplicate-id': [], 'row-selection': [], 'picker-select': [] });
    const members = empty();
    const bare = empty();
    const unnamedMembers = empty();
    const unnamedOther: string[] = [];
    const notExposed: string[] = [];
    for (const f of found.focusables) {
      if (f.kind !== null) {
        members[f.kind].push(f.desc);
        if (f.bare) bare[f.kind].push(f.desc);
      }
      const entry = tree.get(f.index);
      if (entry === undefined || entry.ignored !== null) notExposed.push(`${f.desc} (${entry?.ignored ?? 'not in the accessibility tree'})`);
      else if (entry.name === '') (f.kind === null ? unnamedOther : unnamedMembers[f.kind]).push(f.desc);
    }
    const primaryReached = found.primary === null ? false : await tabToPrimary(page, found.tabStops);
    await unmark(page);
    return {
      h1: found.h1,
      h1Name,
      h1Own: found.h1Own,
      h1Lead: found.h1Lead,
      h1HasMenu: found.h1HasMenu,
      h1IsStatus: found.h1IsStatus,
      main: found.main,
      focusables: found.focusables.length,
      members,
      bare,
      unnamedMembers,
      unnamedOther,
      notExposed,
      scope: found.scope,
      primary: found.primary,
      primaryReached,
    };
  } finally {
    await cdp.detach();
  }
}

// ------------------------------------------------------------ the findings --

/** The defects this smoke found, by mechanism (logged as CF-RG-91 to CF-RG-96; the IDs live here and nowhere else). */
export const IDS = {
  /** The signed-in layouts of the client and vendor portals draw no `<main>`: `apps/client-portal/app/(signed-in)/layout.tsx:36-60`, `apps/vendor-portal/app/(signed-in)/layout.tsx:37-62`. */
  portalNoMain: 'CF-RG-91',
  /** `/projects/[projectId]/boq/[itemId]` draws a `Section` and no `PageHeader`: `apps/web/app/(shell)/projects/[projectId]/boq/[itemId]/page.tsx:39`. */
  boqItemNoH1: 'CF-RG-92',
  /** `id={name}` repeated across the forms of one screen: `packages/design-system/src/form.tsx:144,202,247`. */
  duplicateFieldIds: 'CF-RG-93',
  /** A roving-tabindex row with no role or name: `packages/design-system/src/row-selection.ts:77-79`. */
  rowNoName: 'CF-RG-94',
  /** The Picker's `<select>` is unlabelled; its label is the search box: `packages/design-system/src/picker.tsx:101,103,115-116`. */
  pickerSelectNoName: 'CF-RG-95',
  /** A list's h1 holds its saved-views menu: `ViewsMenu` passed as `PageHeader`'s title (`page-header.tsx:71`). */
  h1HoldsMenu: 'CF-RG-96',
} as const;

const MECHANISM: Record<Kind, string> = {
  'duplicate-id': IDS.duplicateFieldIds,
  'row-selection': IDS.rowNoName,
  'picker-select': IDS.pickerSelectNoName,
};

/**
 * Every focusable has a name. A mechanism the row lists runs through `bug()`: open, its elements exist and the unnamed
 * ones are exactly the `bare` ones; fixed, none of its elements is unnamed. A mechanism the row does not list must have
 * no unnamed element at all, and neither may any other focusable.
 */
export async function expectNames(a: Audit, bugs: readonly string[]): Promise<void> {
  expect(a.notExposed, 'every focusable is in the accessibility tree').toEqual([]);
  for (const kind of KINDS) {
    const id = MECHANISM[kind];
    if (!bugs.includes(id)) {
      expect(a.unnamedMembers[kind], `no ${kind} focusable is without an accessible name (this row lists no ${id})`).toEqual([]);
      continue;
    }
    await bug(id, {
      symptom: async () => {
        // the number of members is not pinned: it is the seeded tenant's data (rows of a list, copies of a form, one
        // select per vendor login), which this module reads and never writes; the equality below is exact for any count
        expect(a.members[kind], `the screen has ${kind} focusables, as the row lists ${id}`).not.toEqual([]);
        expect(a.unnamedMembers[kind], `the ${kind} focusables with no other name are the unnamed ones`).toEqual(a.bare[kind]);
        expect(a.bare[kind], `at least one ${kind} focusable has no name at all`).not.toEqual([]);
      },
      fixed: async () => {
        expect(a.unnamedMembers[kind], `no ${kind} focusable is without an accessible name`).toEqual([]);
      },
    });
  }
  expect(a.unnamedOther, `every other focusable of the ${String(a.focusables)} has an accessible name`).toEqual([]);
}

/**
 * The four checks of the plan on one audited screen. `bugs` are the IDs the plan row lists. A listed ID asserts its
 * defect through `bug()` (and what holds beside it); an unlisted one asserts the screen is clean for that check.
 */
export async function expectAudit(a: Audit, bugs: readonly string[] = []): Promise<void> {
  const notStatusPage = (): void => {
    expect(a.h1IsStatus, 'no h1 is Next’s not-found or error heading (a bare status, or .next-error-h1)').toBe(false);
    expect(a.h1[0], 'the h1 is the screen’s own, not Next’s error or not-found page').not.toMatch(NEXT_ERROR);
  };
  const oneH1 = (): void => {
    expect(a.h1.length, `exactly one rendered h1 (found: ${JSON.stringify(a.h1)})`).toBe(1);
    notStatusPage();
  };
  if (bugs.includes(IDS.boqItemNoH1)) {
    await bug(IDS.boqItemNoH1, {
      symptom: async () => {
        expect(a.h1, 'the screen draws no h1').toEqual([]);
        expect(a.h1IsStatus, 'and it is not a not-found page').toBe(false);
      },
      fixed: async () => {
        oneH1();
      },
    });
  } else {
    oneH1();
  }

  // a list's h1 holds its views menu (CF-RG-96); the h1 check needs an h1, so a screen with none (CF-RG-92) has nothing to hold
  if (bugs.includes(IDS.h1HoldsMenu)) {
    await bug(IDS.h1HoldsMenu, {
      // Observed 2026-10-26: Chromium's accessibility tree leaves out the closed `<details>` menu, so the h1's NAME is the
      // view name alone ("All leads"); what is polluted is the h1's DOM and its text ("All leadsAll leadsno filterNew
      // view…Save the view"), and the name would carry the menu while it is open. So the symptom pins the menu inside
      // the h1 and the name as the tree gives it today.
      symptom: async () => {
        expect(a.h1HasMenu, 'the h1 holds the views menu').toBe(true);
        // the view name is the list's own default view ("All leads"), which varies by screen; `h1Name` is asserted equal to it
        expect(a.h1Lead, 'the view switch’s own text is the title').not.toBe('');
        expect(a.h1Name, 'the h1’s name, with the menu closed, is the view name alone').toBe(a.h1Lead);
        expect(a.h1Own.startsWith(a.h1Lead), 'the h1’s text starts with the view name').toBe(true);
        expect(a.h1Own, 'and carries the whole menu').toContain('Save the view');
      },
      fixed: async () => {
        expect(a.h1HasMenu, 'the h1 holds no details, form, field, button or listbox').toBe(false);
      },
    });
  } else {
    expect(a.h1HasMenu, 'no h1 holds a menu, form, field or button (this row lists no CF-RG-96)').toBe(false);
  }

  // main and the primary action
  const tabReaches = (): void => {
    // a container with no reachable control has no primary action: recorded in the header, not failed
    expect(a.primaryReached, `Tab reaches the primary action ${a.primary ?? '(none: the container holds no control)'}`).toBe(a.primary !== null);
  };
  if (bugs.includes(IDS.portalNoMain)) {
    await bug(IDS.portalNoMain, {
      symptom: async () => {
        expect(a.main, 'the screen draws no main landmark').toBe(0);
        expect(a.scope, 'its content container is .p-body, where the primary action is searched instead').toBe('content');
        tabReaches();
      },
      fixed: async () => {
        expect(a.main, 'exactly one main landmark').toBe(1);
        tabReaches();
      },
    });
  } else {
    expect(a.main, 'exactly one main landmark').toBe(1);
    expect(a.primary, 'main holds a primary action').not.toBeNull();
    tabReaches();
  }
  await expectNames(a, bugs);
}

/** What a smoke test says about its row. */
export interface Row {
  /** The IDs the plan row lists in its Status (`bug:CF-RG-94,CF-RG-96`). */
  readonly bugs?: readonly string[];
  /** The screen is a sign-in page: opened with no cookie. */
  readonly signedOut?: boolean;
}

/** One screen's smoke: open it as its seeded login, audit it, assert the four checks, close the context. */
export async function smoke(
  browser: Browser,
  testId: string,
  app: AppName,
  pattern: string,
  row: Row = {},
  after?: (page: Page, address: string) => Promise<void>,
): Promise<void> {
  const bugs = row.bugs ?? [];
  const { context, page, address } = await openScreen(browser, testId, app, pattern, row.signedOut === true ? { signedOut: true } : {});
  try {
    if (bugs.includes(IDS.boqItemNoH1)) {
      // presence first. Open: with no h1 on the page, only the line's own section title proves this is the screen and not
      // an error page. Closed: the title may have changed with the fix, so the anchor is the edit form, which it keeps.
      if (isOpen(IDS.boqItemNoH1)) await expect(page.getByText(/^Edit .+ · \S+$/).first(), 'the BOQ line’s edit section rendered').toBeVisible();
      else await expect(page.locator('main form').first(), 'the BOQ line’s edit form rendered').toBeVisible();
    }
    await expectAudit(await auditPage(page), bugs);
    await after?.(page, address);
  } finally {
    await context.close();
  }
}

