import { expect, type Locator, type Page } from '@playwright/test';
import { formatIndianRupees } from '../../../packages/money/src/format';
import { api, expectStatus, request, type Api, acceptOrder } from '../support/api';
import { db, sqlFixture, type Row, orderVersion, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { gstin, idemKey, isoDate, pan, todayIST, uniqueCode, uniqueName } from '../support/ids';
import { pageHydrated } from '../support/hydration';
import { portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { spentSignInBuckets } from '../support/throttle';
import { teamUp } from '../support/team';
import { pastPaymentChain } from '../support/decisions';

/**
 * Module-local helpers for T-PROJ: the Projects list (`/projects`), New
 * project, the Overview (`/projects/[projectId]`), the stage moves, the
 * project header and its read-only banner, and People › Team.
 *
 * Isolation (plan Part 1 §3, review rule 5):
 * - The pooled tenant is shared by every spec in this directory, run in
 *   parallel and reused across runs. A test there asserts only on the
 *   projects it created itself (codes from `uniqueCode`, names from
 *   `uniqueName`), never on a count of the whole tenant.
 * - Rows whose figures count the whole tenant (the list's header, its tabs,
 *   its pager, "first under All", "filtered from 3", the empty state) run in
 *   a tenant of their own, provisioned once per worker (`ownTenantOnce`), in a
 *   file configured `mode: 'default'` so its tests share one worker.
 */

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`, page-state.tsx:22). */
export const UNREACHABLE_TITLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved.';

/** Provisioning waits out the platform's ten a minute, shared with every other module. */
export const PROVISION = 300_000;

export const PROJECTS = '/api/v1/projects';

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

/**
 * A tenant of this spec's own, provisioned once per worker, then seeded once.
 * The worker index keeps the slug unique if a worker restarts after a failure.
 */
export function ownTenantOnce<T>(label: string, roles: readonly Role[], seed: (tenant: Tenant) => Promise<T>): () => Promise<{ tenant: Tenant; data: T }> {
  let made: Promise<{ tenant: Tenant; data: T }> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`projects ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      return { tenant, data: await seed(tenant) };
    })();
    return made;
  };
}

// ------------------------------------------------------------ builders --

export interface ProjectWire {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
  readonly state: string;
  readonly startedOn: string | null;
  readonly handedOverOn: string | null;
  readonly moves: string[];
  readonly originalValue: string | null;
}

export interface ProjectList {
  readonly items: ProjectWire[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
}

export interface NewProject {
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
  readonly originalValue?: string | null;
}

/** The legal path from `lead` to each state (`services/projects/src/domain/project-state.ts` NEXT). */
export const PATH_TO: Readonly<Record<string, readonly string[]>> = {
  lead: [],
  won: ['won'],
  in_progress: ['won', 'in_progress'],
  handed_over: ['won', 'in_progress', 'handed_over'],
  closed: ['won', 'in_progress', 'closed'],
  lost: ['lost'],
};

/** Create a project through the API (`createProject`), as whoever `as` is. */
export async function createProject(as: Api, p: NewProject, o: { readonly team?: false } = {}): Promise<ProjectWire> {
  const made = expectStatus(await as.post<ProjectWire>(PROJECTS, p), 201, `create project ${p.code}`);
  // ADR-0018: the scoped logins work on it as members (`team: false` for a row that pins exactly who is on a team)
  if (o.team !== false) await teamUp(made.id);
  return made;
}

/** Move a project along the legal path, one step at a time. */
export async function moveTo(as: Api, projectId: string, state: string): Promise<ProjectWire | null> {
  let last: ProjectWire | null = null;
  for (const step of PATH_TO[state] ?? []) {
    last = expectStatus(await as.post<ProjectWire>(`${PROJECTS}/${projectId}/state`, { state: step }), 200, `move ${projectId} to ${step}`);
  }
  return last;
}

/**
 * The plan's `project(state, over)` builder: a project in any state, created
 * and moved through the API as `admin` — a code and a name unique to the test
 * and the run, so the pooled tenant can hold every run's.
 */
export async function project(
  tenant: Tenant,
  testId: string,
  state = 'lead',
  over: Partial<NewProject> & { readonly prefix?: string; readonly label?: string; readonly team?: false } = {},
): Promise<ProjectWire> {
  const admin = api(userOf(tenant, 'admin'));
  const prefix = over.prefix ?? 'SKY';
  const code = over.code ?? uniqueCode(prefix, `${testId}:${over.label ?? state}`, 32);
  const made = await createProject(admin, {
    code,
    name: over.name ?? uniqueName('Skyline Towers 7th floor fit-out', testId),
    clientName: over.clientName ?? 'Akashdeep Realty LLP',
    ...(over.originalValue === undefined ? {} : { originalValue: over.originalValue }),
  }, over.team === false ? { team: false } : {});
  const moved = await moveTo(admin, made.id, state);
  return moved ?? made;
}

export interface VendorRef {
  readonly id: string;
  readonly name: string;
  readonly code: string;
}

/** A vendor with a synthetic GSTIN and a firm's PAN (`F`, so 194C would deduct 2 %). */
export async function makeVendor(as: Api, name: string, codeSeed: string): Promise<VendorRef> {
  const code = uniqueCode('VEN', codeSeed, 40);
  const made = expectStatus(
    await as.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(`${codeSeed}:${RUN}`, '29', 'F'), pan: pan(`${codeSeed}:${RUN}`, 'F') }),
    201,
    `create vendor ${name}`,
  );
  return { id: made.id, name, code };
}

export interface OrderRef {
  readonly id: string;
  readonly number: string;
  readonly version: number;
  readonly gross: string;
}

/** One order line: a whole quantity at a rate in paise, 18% GST unless said. */
export function line(description: string, quantity: number, unitRatePaise: string, gstBp = 1800): Record<string, unknown> {
  return { description, hsnSac: '6809', quantityWhole: quantity, quantityMillionths: 0, unitRate: unitRatePaise, gstRate: gstBp };
}

/** A draft order (`createPurchaseOrder`), as `proc` or anyone holding `create_po`. */
export async function raiseOrder(as: Api, o: { vendorId: string; projectId?: string; lines: ReadonlyArray<Record<string, unknown>> }): Promise<OrderRef> {
  const body = { vendorId: o.vendorId, ...(o.projectId === undefined ? {} : { projectId: o.projectId }), lines: o.lines };
  return expectStatus(await as.post<OrderRef>('/api/v1/purchase-orders', body), 201, 'raise order');
}

/** Send a draft order for approval. */
export async function submitOrder(as: Api, order: OrderRef): Promise<number> {
  return expectStatus(await as.post<{ version: number }>(`/api/v1/purchase-orders/${order.id}/submit`, { expectedVersion: order.version }), 200, `submit ${order.number}`).version;
}

export interface MoneyByMonth {
  readonly label: string;
  readonly collected: string;
  readonly paidOut: string;
  readonly net: string;
}

/**
 * One client receipt and one vendor payment on a project, both dated today
 * (in the current financial year and quarter), through the routes the money
 * screens use: the company's GSTIN and the statutory values first (an
 * invoice needs both), then invoice → receipt as `finance`; vendor → order
 * (as `proc`, on the project) → approval (`finance`) → the vendor's bill
 * (its portal login) → acknowledgement → payment (`finance`).
 */
export async function moneyOnProject(tenant: Tenant, projectId: string, testId: string): Promise<void> {
  const admin = api(userOf(tenant, 'admin'));
  const finance = api(userOf(tenant, 'finance'));
  const proc = api(userOf(tenant, 'proc'));
  const seed = `${tenant.slug}:company`;
  expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(seed), pan: pan(seed), cin: '', tan: '' }), 200, 'company profile');
  const loaded = await admin.post('/api/v1/settings/tax/statutory-values', {});
  if (![200, 201, 409].includes(loaded.status)) throw new Error(`load statutory values: ${String(loaded.status)} ${loaded.text.slice(0, 300)}`);
  const today = todayIST();

  const invoice = expectStatus(
    await finance.post<{ id: string }>(
      '/api/v1/money/client-invoices',
      { projectId, invoiceDate: today, expectedOn: isoDate(30), certifiedOn: null, description: 'RA bill 1 — partitions and ceilings', taxableAmount: '10000000', placeOfSupply: '29', clientGstin: null },
      { idempotencyKey: idemKey(`${testId}.invoice`) },
    ),
    201,
    'raise the client invoice',
  );
  expectStatus(
    await finance.post(`/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: today, amount: '5000000', reference: `RTGS ${uniqueCode('UTR', testId)}` }, { idempotencyKey: idemKey(`${testId}.receipt`) }),
    201,
    'record the receipt',
  );

  const vendor = await makeVendor(admin, 'Prakashvahini Electrical Contracts', `${testId}:money`);
  const order = await raiseOrder(proc, { vendorId: vendor.id, projectId, lines: [line('LED panel light, 2x2, 36 W', 10, '500000')] });
  await submitOrder(proc, order);
  expectStatus(await finance.post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) }), 200, 'approve the order');
  const login = await portalLogin(tenant, 'vendor', vendor.id, `Prakashvahini ${uniqueCode('P', testId)}`);
  await acceptOrder(login.email, order.id);
  const bill = expectStatus(
    await api(login.email).post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber: uniqueCode('PEC', testId, 32), amountClaimed: '5900000' }, { idempotencyKey: idemKey(`${testId}.bill`) }),
    201,
    'the vendor sends the bill',
  );
  expectStatus(await finance.post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: '5000000', gstAmount: '900000', dueOn: isoDate(30) }), 200, 'acknowledge the bill');
  await pastPaymentChain(bill.id);
  expectStatus(
    await finance.post(`/api/v1/money/bills/${bill.id}/pay`, { paidOn: today, reference: `NEFT ${uniqueCode('UTR', `${testId}:pay`)}` }, { idempotencyKey: idemKey(`${testId}.pay`) }),
    201,
    'pay the bill',
  );
}

export async function projectRow(id: string): Promise<Row> {
  return db.one(
    `SELECT code, name, client_name, state, version, original_value::text AS original_value,
            started_on::text AS started_on, handed_over_on::text AS handed_over_on
       FROM projects.projects WHERE id = $1`,
    [id],
  );
}

export async function projectsCoded(tenant: Tenant, code: string): Promise<Row[]> {
  return db.many(
    `SELECT id, code, state, version, original_value::text AS original_value FROM projects.projects WHERE tenant_id = $1 AND code = $2`,
    [tenant.id, code],
  );
}

export async function countCoded(tenant: Tenant, code: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]));
}

/** Projects whose name carries a fragment: what a refused create would have left. */
export async function countNamed(tenant: Tenant, fragment: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1 AND strpos(name, $2) > 0`, [tenant.id, fragment]));
}

/**
 * The plan's `rawAddTeamMember`: `POST /api/v1/projects/:id/team` as admin.
 * Through the API, as a fixture: the screen is T-PROJ-069's.
 */
export async function rawAddTeamMember(tenant: Tenant, projectId: string, memberId: string, designation?: string): Promise<string> {
  const res = await request<{ id: string }>(userOf(tenant, 'admin'), 'POST', `${PROJECTS}/${projectId}/team`, {
    principalId: memberId,
    ...(designation === undefined ? {} : { designation }),
  });
  return expectStatus(res, 201, `add ${memberId} to the team of ${projectId}`).id;
}

/** The server's "today" in India, read from the database clock. */
export async function istToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

export interface PlantedDays {
  readonly utc: string;
  readonly ist: string;
}

/**
 * CF-RG-17, made deterministic (the pattern of `settings/_helpers-a.ts`
 * `plantEvening`, kept module-local). A screen that cuts a timestamp's UTC text
 * with `.slice(0, 10)` differs from the IST day only between 18:30 and 24:00
 * UTC, so this moves `column` of the rows `where` selects to 20:00 UTC on today
 * + `dayOffset` — 01:30 IST on the next day — and the two days always differ.
 * No route sets these timestamps, hence the fixture. `$1` is the tenant;
 * `where` may use `$2…` for `params`.
 */
export async function plantEvening(
  tenantId: string,
  table: string,
  column: string,
  where: string,
  params: readonly unknown[],
  dayOffset: number,
): Promise<PlantedDays> {
  const rows = await sqlFixture(
    `CF-RG-17: no route sets ${table}.${column}; a fixed 20:00 UTC instant makes its UTC and IST days differ`,
    tenantId,
    `UPDATE ${table}
        SET ${column} = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') + make_interval(days => ${String(dayOffset)}) + interval '20 hours'
      WHERE tenant_id = $1 AND ${where}
  RETURNING to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist`,
    params,
  );
  const first = rows[0];
  if (first === undefined) throw new Error(`plantEvening: no ${table} row matched ${where}`);
  const days = { utc: String(first['utc']), ist: String(first['ist']) };
  if (days.utc === days.ist) throw new Error(`plantEvening: the planted instant has one day in both zones (${days.utc})`);
  return days;
}

/** `YYYY-MM-DD` plus n days, pure calendar arithmetic. */
export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Paise as `<Money>`/`<MoneyExact>` print them: `₹1,25,00,000.50`. */
export function rupees(paise: string | bigint): string {
  return formatIndianRupees(typeof paise === 'bigint' ? paise.toString() : paise);
}

// ------------------------------------------------------------ the page --

/** Go to a path and wait for the frame to be interactive. */
export async function open(page: Page, path: string): Promise<void> {
  // An address that differs from the page's only by its fragment (`/projects?new=1#new-project`, the page it is already on)
  // is a jump within the page, not a load, and `goto` answers no response for it: what the last visit left there (a refusal,
  // a typed value) stays, and the next read takes it for a new answer. T-NFR-144 read the first attempt's refusal as the
  // second's that way under a full run's load. Load it afresh.
  if ((await page.goto(path)) === null) await page.reload();
  await pageHydrated(page);
}

export function header(page: Page): Locator {
  return page.locator('main header.pgh');
}

export function h1(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** A list page's title: the current view's name (`ViewSwitch`). */
export function listTitle(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** The views menu's opener, beside the title (CF-RG-96). */
export function viewsOpener(page: Page): Locator {
  return page.locator('main header.pgh details.views-wrap > summary.view-switch');
}

export function sub(page: Page): Locator {
  return page.locator('main header.pgh p.ps');
}

export function crumbs(page: Page): Locator {
  return page.locator('main header.pgh nav.pgh-c a');
}

/** The Projects list's table (`ListTable label="Projects"`). */
export function listTable(page: Page): Locator {
  return page.getByRole('table', { name: 'Projects' });
}

/** Every row's code on the list, in order. */
export async function listedCodes(page: Page): Promise<string[]> {
  // the table, or the list's empty state, must have rendered before the rows are read
  await expect(listTable(page).or(emptyState(page))).toBeVisible();
  return (await listTable(page).locator('tbody tr td[data-p="1"] > span > a').allTextContents()).map((s) => s.trim());
}

/** The list's column heads, in order (the selection column has none). */
export async function columnHeads(page: Page): Promise<string[]> {
  // the table must be drawn before its heads are read: `allTextContents` does not wait, and read "no columns" when a test
  // asked for a cell straight after opening the list (T-PROJ-068's fixed branch)
  await expect(listTable(page).locator('thead th:not(.check)').first()).toBeVisible();
  return (await listTable(page).locator('thead th:not(.check)').allTextContents()).map((s) => s.trim());
}

/** One cell of a row, by its column head. */
export async function cellOf(page: Page, code: string, head: string): Promise<Locator> {
  const heads = await columnHeads(page);
  const i = heads.indexOf(head);
  if (i < 0) throw new Error(`no column "${head}" (columns: ${heads.join(', ')})`);
  // +1: the selection column comes first
  return listRow(page, code).locator('td').nth(i + 1);
}

/** A list row by its exact project code. */
export function listRow(page: Page, code: string): Locator {
  return listTable(page)
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name: code, exact: true }) });
}

/** The state tabs (`nav.subtabs[aria-label="Views"]`). */
export function tabs(page: Page): Locator {
  return page.locator('main header.pgh nav.subtabs[aria-label="Views"]');
}

export function tab(page: Page, label: string): Locator {
  return tabs(page).getByRole('link', { name: label, exact: true });
}

export function pagerCount(page: Page): Locator {
  return page.locator('main .pager .count');
}

/** The pager's count line as read: `Total 3 projects · 50 per page · 1–3` (the per-page menu's options left out). */
export async function pagerLine(page: Page): Promise<string> {
  await expect(pagerCount(page)).toBeVisible();
  return pagerCount(page).evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.per-pop').forEach((n) => n.remove());
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

/** The list's search box (`ListToolbar`, `aria-label` "Code, project or client"). */
export function searchBox(page: Page): Locator {
  return page.getByRole('searchbox', { name: 'Code, project or client' });
}

/** Submit the list's search (a plain GET form) and wait for the address that carries it. */
export async function search(page: Page, text: string): Promise<void> {
  const box = searchBox(page);
  await box.fill(text);
  await Promise.all([page.waitForURL(/[?&]q=/), box.press('Enter')]);
  await expect(searchBox(page)).toHaveValue(text.trim() === '' ? '' : new RegExp(text.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
}

/** The list's empty state (`Empty`: `b.es-h` title, a sentence, the actions). */
export function emptyState(page: Page): Locator {
  return page.locator('main .empty');
}

/** The applied-filter chips: each `<label> <value>`. */
export function chips(page: Page): Locator {
  return page.locator('main .chips .tag');
}

/** The New project form (its section, `#new-project`). */
export function newProjectForm(page: Page): Locator {
  return page.locator('#new-project form');
}

/** A form control by its `name`: each form's `Field` uses the name as its id too. */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** Fill the New project form; empty strings are left untouched. */
export async function fillNewProject(form: Locator, p: { code?: string; name?: string; clientName?: string; originalValue?: string }): Promise<void> {
  if (p.code !== undefined) await field(form, 'code').fill(p.code);
  if (p.name !== undefined) await field(form, 'name').fill(p.name);
  if (p.clientName !== undefined) await field(form, 'clientName').fill(p.clientName);
  if (p.originalValue !== undefined) await field(form, 'originalValue').fill(p.originalValue);
}

/** A form's refusal (`Notice tone="bad"`, role alert) or its success notice. */
export function refusal(scope: Locator): Locator {
  return scope.locator('.notice.bad[role="alert"]');
}

export function success(scope: Locator): Locator {
  return scope.locator('.notice[role="note"]:not(.bad):not(.warn):not(.info)');
}

/** Wait until a submitted form has answered: its refusal, its success, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(refusal(scope).or(success(scope)).or(page.getByText(ERROR_PAGE))).toBeVisible();
}

/** Fail, naming the crash, if the page was replaced by Next's error page. */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/**
 * CF-PRJ-12's symptom, as logged: the server action threw (the contract's
 * client validates the body before sending it, `packages/contracts/src/api/client.ts:152`)
 * and Next's error page replaced the page.
 */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

/** The Overview's stage buttons, in order (`StageForms`). */
export function stageButtons(page: Page): Locator {
  // each move's own button, a child of its form: a final move's opens a confirmation (CF-PRJ-05), whose buttons sit inside
  // its dialog and are not among these
  return page.locator('main header.pgh .pgh-a form > button');
}

export function stageButton(page: Page, label: string): Locator {
  return page.locator('main header.pgh .pgh-a').getByRole('button', { name: label, exact: true });
}

/** The stage form that holds a button. */
export function stageForm(page: Page, label: string): Locator {
  return page.locator('main header.pgh .pgh-a form').filter({ has: page.getByRole('button', { name: label, exact: true }) });
}

export const FINAL_HINT = 'This project is in a final state; nothing moves it.';

/** An Overview card (or tile) by its title. */
export function card(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

/** The read-only banner (`ReadOnlyBanner`, a `Notice tone="info"`). */
export function banner(page: Page): Locator {
  return page.locator('main .notice.info[role="note"]');
}

/** The Team page's table (`team/page.tsx`). */
export function teamTable(page: Page): Locator {
  return page.locator('main table.tbl');
}

/** Hold every server-action POST to `pathname` for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, pathname: string, ms = 1_500): Promise<void> {
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

// ------------------------------------------------------------ the frame --
// (the same reading of the sidebar and the switcher as `shell/_helpers.ts`, kept module-local)

export function mainNav(page: Page): Locator {
  return page.locator('nav.side-nav[aria-label="Main"]');
}

/**
 * The sidebar's main tree as text, one entry per node: a link is its label,
 * a section is `Label (Page, Page)`, the project head is `◂ All projects`.
 */
export async function readMenu(page: Page): Promise<string[]> {
  const nav = mainNav(page);
  await expect(nav).toBeVisible();
  return nav.evaluate((el) => {
    const out: string[] = [];
    for (const child of Array.from(el.children)) {
      if (child.classList.contains('nav-sep') || child.classList.contains('nav-proj')) continue;
      if (child.classList.contains('nav-back')) {
        out.push(`◂ ${(child.querySelector('.nav-t')?.textContent ?? '').trim()}`);
        continue;
      }
      if (child.classList.contains('nav-sec')) {
        const head = (child.querySelector('.nav-h .nav-t')?.textContent ?? '').trim();
        const pages = Array.from(child.querySelectorAll('.nav-pages > li')).map((li) => (li.querySelector('a:not(.nav-plus) .nav-t')?.textContent ?? '').trim());
        out.push(`${head} (${pages.join(', ')})`);
        continue;
      }
      const t = child.querySelector('a:not(.nav-plus) .nav-t');
      if (t !== null) out.push((t.textContent ?? '').trim());
    }
    return out;
  });
}

export function sectionButton(page: Page, label: string): Locator {
  return mainNav(page).locator('button.nav-h').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label}$`) }) });
}

export function navSection(page: Page, label: string): Locator {
  return mainNav(page).locator('.nav-sec').filter({ has: page.locator('button.nav-h .nav-t', { hasText: new RegExp(`^${label}$`) }) });
}

/** Open a sidebar section (a no-op when it is open already). */
export async function openSection(page: Page, label: string): Promise<void> {
  const button = sectionButton(page, label);
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** A sidebar link by its exact label, in the main tree. */
export function navLink(page: Page, label: string): Locator {
  return mainNav(page).locator('a:not(.nav-plus)').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

export function topBar(page: Page): Locator {
  return page.locator('header.topbar');
}

export function switcherButton(page: Page): Locator {
  return topBar(page).locator('button.scope-btn');
}

export function switcherDialog(page: Page): Locator {
  return topBar(page).getByRole('dialog', { name: 'Choose a project' });
}

/** Choose a project in the top-bar switcher, by its code. */
export async function chooseInSwitcher(page: Page, code: string): Promise<void> {
  await switcherButton(page).click();
  await expect(switcherDialog(page)).toBeVisible();
  await switcherDialog(page).getByRole('combobox', { name: 'Find a project' }).fill(code);
  await switcherDialog(page).getByRole('option').filter({ hasText: code }).first().click();
  // choosing navigates to the project's Overview; the sidebar becomes its tree once the switcher names it
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(switcherButton(page).locator('.sc')).toHaveText(code);
  await expect(mainNav(page).locator('.nav-back')).toBeVisible();
}

/** Horizontal page scroll: the document wider than the window. */
export async function pageOverflowX(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/**
 * `expectNotThrottled` for a test with no page (rule 15): the API peeks the
 * sign-in buckets on every credentialed request, so a spent bucket can turn an
 * API answer into a refusal that reads like a fix.
 */
export async function expectApiNotThrottled(): Promise<void> {
  const spent = await spentSignInBuckets();
  expect(spent, `a sign-in address bucket is spent this window (a stack-last lockout?); rerun after ${spent.map((b) => b.windowEnds).sort().at(-1) ?? 'it ends'}`).toEqual([]);
}

export { uniqueCode, uniqueName };
