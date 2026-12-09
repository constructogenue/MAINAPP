import { expect, type Locator, type Page } from '@playwright/test';
import { formatIndianRupees, formatRupees } from '../../../packages/money/src/format';
import { api, expectStatus, type Api } from '../support/api';
import { db, sqlFixture, type Row } from '../support/db';
import { pageHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { PROVISION_WAIT_MS, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { isoDate } from '../support/ids';

/**
 * Module-local helpers for T-CRM-001…109 (agent A's share of `crm/`):
 * `/crm`, `/crm/board`, `/crm/[leadId]`.
 *
 * Tenants (plan/20 "Shared fixtures", review rule 5):
 * - The suite's pool has ONE tenant per module directory (`rg-crm-…`), shared
 *   with the b-agent's files and reused across runs. Every list here reads a
 *   tenant-wide figure (the header totals, "filtered from", the pager count)
 *   or a window of 200 (the list, the board, and the lead page, which finds
 *   its lead inside `listLeads?limit=200`). So no a-file writes to the pool:
 *   - a file whose rows count the whole tenant provisions a tenant of its own
 *     once per worker (`ownTenant`), with only the roles it needs, seeded with
 *     exactly what its rows count;
 *   - the four files whose rows assert only on their own leads (a-detail,
 *     a-edit, a-stage, a-board-work) share `ownLeadsTenant`, one per worker.
 *   Each runs `mode: 'default'`: in order, on one worker, a failure not
 *   skipping the rest. That is the plan's "serial" for absolute counts, without
 *   the skip-on-failure that the coverage gate would read as a test that did
 *   not run. The plan's Fixture cells say `own (…)` for these rows.
 * - Read-only tests on the seeded Bhitarang tenant use its admin.
 */

export const LEADS = '/api/v1/projects/leads';

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY =
  'The API is not reachable. Nothing was saved. Check your connection and try again — your work on this page is still here.';

/** A form's refusal when its server action could not reach the API (`messageFor`). */
export const API_DOWN = 'The API is not reachable. Nothing was saved.';

/**
 * The timeout for a `beforeAll` that provisions a tenant: the provisioning
 * ceiling's worst case (`PROVISION_WAIT_MS`, 280 s, shared by every agent
 * running) plus a minute for the invites and the seed.
 */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

/** The seeded tenant, read-only. */
export const BHITARANG_ADMIN = 'shalini.kamath@bhitarang-interiors.example';

// ------------------------------------------------------------- tenants --

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

export async function roleId(tenant: Tenant, role: Role): Promise<string> {
  return principalId(tenant, userOf(tenant, role));
}

/**
 * A tenant of this spec's own, provisioned once per worker, then seeded. Call it
 * from a `beforeAll` under `PROVISION`. The worker index keeps the slug unique
 * when a worker restarts after a failure.
 */
export function ownTenant<T>(label: string, roles: readonly Role[], seed: (tenant: Tenant) => Promise<T>): () => Promise<{ tenant: Tenant; data: T }> {
  let made: Promise<{ tenant: Tenant; data: T }> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`crm-a ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      return { tenant, data: await seed(tenant) };
    })();
    return made;
  };
}

/**
 * One tenant per worker for the files whose rows assert only on the leads they
 * create, or on a before/after figure read in the same test: a-detail, a-edit,
 * a-stage and a-board-work. Module-level, so every one of those files a worker
 * runs shares it (a worker runs one test at a time, so their writes never
 * overlap). It replaces four provisionings with one per worker.
 */
export const ownLeadsTenant = ownTenant('own leads', ['admin', 'sales', 'zero', 'manager'], async () => null);

// ------------------------------------------------------------- the data --

export type Stage = 'lead' | 'qualified' | 'proposal_shared' | 'negotiation' | 'won' | 'unqualified' | 'rejected';

export const STAGE_LABEL: Readonly<Record<Stage, string>> = {
  lead: 'New',
  qualified: 'Qualified',
  proposal_shared: 'Proposal sent',
  negotiation: 'Negotiating',
  won: 'Won',
  unqualified: 'Not a fit',
  rejected: 'Lost',
};

export interface LeadWire {
  readonly id: string;
  readonly clientName: string;
  readonly contactName: string;
  readonly phone: string;
  readonly email: string;
  readonly stage: Stage;
  readonly estimatedValue: string;
  readonly probabilityPct: number;
  readonly projectType: string;
  readonly source: string;
  readonly city: string;
  readonly consultant: string;
  readonly ownerId: string | null;
  readonly expectedClose: string | null;
  readonly notes: string;
  readonly nextFollowupOn: string | null;
  readonly nextFollowupKind: string | null;
  readonly closedOn: string | null;
  readonly lostReason: string;
  readonly convertedProjectId: string | null;
  readonly version: number;
}

export interface LeadInput {
  readonly clientName: string;
  readonly stage?: Stage;
  readonly estimatedValue?: string;
  readonly probabilityPct?: number;
  readonly contactName?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly projectType?: string;
  readonly source?: string;
  readonly city?: string;
  readonly consultant?: string;
  readonly ownerId?: string;
  readonly expectedClose?: string;
  readonly notes?: string;
}

/**
 * The plan's standard lead data (plan/20), as the API takes it. The client
 * name is made unique by the caller (`uniqueName`).
 */
export const STANDARD = {
  contactName: 'Meera Joshi',
  phone: '+91 98450 12345',
  email: 'meera.joshi@tarangini-biotech.example',
  estimatedValue: '450000000',
  probabilityPct: 30,
  // the plan's 2026-12-15, as a day still ahead: an open lead's passed close is refused since D-13 (fix-plan)
  expectedClose: isoDate(28),
  projectType: 'Office fit-out',
  source: 'Architect referral',
  city: 'Bengaluru',
  consultant: 'Studio Kaarigar',
} as const;

/** The same data as a person types it into the form. */
export const STANDARD_TYPED = {
  contactName: 'Meera Joshi',
  phone: '+91 98450 12345',
  email: 'meera.joshi@tarangini-biotech.example',
  estimatedValue: '45,00,000',
  probabilityPct: '30',
  // the plan's 2026-12-15, as a day still ahead: an open lead's passed close is refused since D-13 (fix-plan)
  expectedClose: isoDate(28),
  projectType: 'Office fit-out',
  source: 'Architect referral',
  city: 'Bengaluru',
  consultant: 'Studio Kaarigar',
} as const;

/** `openLead(stage, over)`: a lead through the API (plan/20 builders), as whoever `as` is (the plan: `sales`). */
export async function openLead(as: Api, input: LeadInput): Promise<LeadWire> {
  const body = { stage: 'lead', estimatedValue: '100000000', probabilityPct: 30, ...input };
  return expectStatus(await as.post<LeadWire>(LEADS, body), 201, `create lead "${input.clientName.slice(0, 60)}"`);
}

/** A full update body carrying every field of `lead` forward, with `patch` applied. */
export function updateBody(lead: LeadWire, patch: Partial<LeadInput> = {}): Record<string, unknown> {
  const opt = (k: keyof LeadWire): Record<string, unknown> => {
    const v = lead[k];
    return v === '' || v === null ? {} : { [k]: v };
  };
  return {
    clientName: lead.clientName,
    stage: lead.stage,
    estimatedValue: lead.estimatedValue,
    probabilityPct: lead.probabilityPct,
    ...opt('contactName'),
    ...opt('phone'),
    ...opt('email'),
    ...opt('projectType'),
    ...opt('source'),
    ...opt('city'),
    ...opt('consultant'),
    ...opt('ownerId'),
    ...opt('expectedClose'),
    ...opt('notes'),
    ...patch,
    expectedVersion: lead.version,
  };
}

/** `PATCH /leads/:id`, every field carried forward. */
export async function patchLead(as: Api, lead: LeadWire, patch: Partial<LeadInput>): Promise<LeadWire> {
  return expectStatus(await as.patch<LeadWire>(`${LEADS}/${lead.id}`, updateBody(lead, patch)), 200, `update lead ${lead.id}`);
}

/** `lostLead(reason)`: Lost (or Not a fit) WITH a reason, through Close as lost's route. */
export async function lostLead(as: Api, lead: LeadWire, reason: string, stage: 'rejected' | 'unqualified' = 'rejected'): Promise<void> {
  expectStatus(await as.post(`${LEADS}/${lead.id}/lost`, { stage, reason, expectedVersion: lead.version }), 204, `close lead ${lead.id} as lost`);
}

/** `lostLeadNoReason()`: Lost with no reason. CF-CRM-05 closed the path; leads made by it before are still in tenants. */
export async function lostLeadNoReason(_as: Api, lead: LeadWire): Promise<LeadWire> {
  const tenantId = String(await db.value(`SELECT tenant_id FROM projects.leads WHERE id = $1`, [lead.id]));
  await sqlFixture(
    'the API refuses a lost lead with no reason, and rows from before that are what this test is about',
    tenantId,
    `UPDATE projects.leads SET stage = 'rejected', closed_on = current_date, version = version + 1 WHERE tenant_id = $1::text::uuid AND id = $2::uuid`,
    [lead.id],
  );
  return { ...lead, stage: 'rejected', version: lead.version + 1 };
}

/** `wonLead()`: Won, never converted: planted, as the API makes a lead Won only by handing it over (RPT-D-23). */
export async function wonLead(as: Api, lead: LeadWire): Promise<LeadWire> {
  const tenantId = String(await db.value(`SELECT tenant_id FROM projects.leads WHERE id = $1`, [lead.id]));
  await sqlFixture(
    'a lead is won only by its handover (RPT-D-23), and a Won lead never handed over is a row from before that',
    tenantId,
    `UPDATE projects.leads SET stage = 'won', closed_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, version = version + 1 WHERE tenant_id = $1::text::uuid AND id = $2::uuid`,
    [lead.id],
  );
  return expectStatus(await as.get<LeadWire>(`${LEADS}/${lead.id}`), 200, `read lead ${lead.id}`);
}

/** `handedOverLead(code)`: converted through the handover route. Returns the project id. */
export async function handOver(as: Api, lead: LeadWire, code: string, name: string): Promise<string> {
  const res = expectStatus(
    await as.post<{ projectId: string }>(`${LEADS}/${lead.id}/handover`, {
      code,
      name,
      originalValue: lead.estimatedValue,
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: false,
      expectedVersion: lead.version,
    }),
    201,
    `hand over lead ${lead.id}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(res.projectId);
  return res.projectId;
}

/** Log an activity (and optionally the next step) through the API. */
export async function logActivity(
  as: Api,
  leadId: string,
  body: { kind: string; summary: string; occurredOn: string; nextFollowupOn?: string; nextFollowupKind?: string },
): Promise<void> {
  expectStatus(await as.post(`${LEADS}/${leadId}/activities`, body), 201, `log activity on ${leadId}`);
}

/** The plan's `LEAD(id)` read, plus the fields the rows assert on. Dates as text. */
export async function leadRow(id: string): Promise<Row> {
  return db.one(
    `SELECT client_name, contact_name, phone, email, stage, estimated_value::text AS estimated_value, probability_pct,
            project_type, source, city, consultant, owner_id::text AS owner_id, expected_close::text AS expected_close,
            notes, version, lost_reason, closed_on::text AS closed_on, converted_project_id::text AS converted_project_id,
            next_followup_on::text AS next_followup_on, next_followup_kind
       FROM projects.leads
      WHERE id = $1`,
    [id],
  );
}

/** The one lead in a tenant with exactly this client name: fails, saying how many, otherwise. */
export async function leadNamed(tenant: Tenant, clientName: string): Promise<Row & { id: string }> {
  const row = await db.one(
    `SELECT id::text AS id, stage, estimated_value::text AS estimated_value, probability_pct, contact_name, phone, email,
            project_type, source, city, consultant, notes, version, lost_reason, owner_id::text AS owner_id,
            expected_close::text AS expected_close, closed_on::text AS closed_on
       FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`,
    [tenant.id, clientName],
  );
  return row as Row & { id: string };
}

/** How many leads in the tenant carry this fragment in their client name. */
export async function countContaining(tenant: Tenant, fragment: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1 AND strpos(client_name, $2) > 0`, [tenant.id, fragment]));
}

export async function leadCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1`, [tenant.id]));
}

/** The lead's timeline rows of one kind. */
export async function activityCount(leadId: string, kind?: string): Promise<number> {
  return Number(
    await db.value(`SELECT count(*)::int FROM projects.lead_activities WHERE lead_id = $1 AND ($2::text IS NULL OR kind = $2)`, [leadId, kind ?? null]),
  );
}

/** The server's "today": India's calendar, read from the database, never the browser's clock. */
export async function serverToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

/** Paise as `<Money>`/`<MoneyExact>` print them: `₹45,00,000.00` (the product's own formatter). */
export function rupees(paise: string): string {
  return formatIndianRupees(paise);
}

/** Paise as the Edit form prefills them, no symbol: `45,00,000.00`. */
export function rupeesPlain(paise: string): string {
  return formatRupees(paise);
}

// ------------------------------------------------------------- the page --

/** Go to a staff page and wait until its frame is React's (a click before hydration is lost). */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

/** A control inside a scope by its form name: the lead page reuses ids across its forms. */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

export function table(page: Page): Locator {
  return page.locator('main table[aria-label="Leads"]');
}

export function rows(page: Page): Locator {
  return table(page).locator('tbody tr');
}

/** The row of one lead, by its exact client name. */
export function rowOf(page: Page, clientName: string): Locator {
  return rows(page).filter({ has: page.getByRole('link', { name: clientName, exact: true }) });
}

/** The header's column names, without the checkbox column. */
export function headers(page: Page): Locator {
  return table(page).locator('thead th:not(.check)');
}

/** The Stage cells of the list, in order (column 3: the checkbox, Lead, Stage). */
export function stageCells(page: Page): Locator {
  return rows(page).locator('td:nth-child(3)');
}

export function pagerCount(page: Page): Locator {
  return page.locator('main .pager .count');
}

export function chips(page: Page): Locator {
  return page.locator('main .chips');
}

export function chipTags(page: Page): Locator {
  return chips(page).locator('.tag');
}

export function emptyState(page: Page): Locator {
  return page.locator('main .empty');
}

export function stat(page: Page, label: string): Locator {
  return page.locator('main .stat').filter({ has: page.locator('.l', { hasText: new RegExp(`^${label}$`) }) });
}

export function pageSub(page: Page): Locator {
  return page.locator('main header.pgh p.ps');
}

export function h1(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** The Leads list's title: the current view's name. */
export function listTitle(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** The views menu's opener, beside the title (CF-RG-96). */
export function viewsOpener(page: Page): Locator {
  return page.locator('main header.pgh details.views-wrap > summary.view-switch');
}

/** The lead page's status pill (beside the title). */
export function headerPill(page: Page): Locator {
  return page.locator('main header.pgh .pgh-t .pill');
}

/** A fact under the lead page's title: Value, Scope, Owner, Next step. */
export function fact(page: Page, label: string): Locator {
  return page.locator('main header.pgh dl.pgh-f > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');
}

export function crumb(page: Page, label: string): Locator {
  return page.locator('main header.pgh nav[aria-label="Breadcrumb"]').getByRole('link', { name: label, exact: true });
}

/** A section card by its title (`h2.ct` holds the title, then an optional sub). */
export function section(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }) });
}

/** The Edit lead form (the section also holds Attach and Delete). */
export function editForm(page: Page): Locator {
  return section(page, 'Edit lead').locator('form').filter({ has: page.locator('[name="clientName"]') });
}

/** The header's "New lead" (not the empty state's). */
export function headerNewLead(page: Page): Locator {
  return page.locator('main header.pgh').getByRole('button', { name: 'New lead' });
}

export function drawer(page: Page): Locator {
  return page.getByRole('dialog', { name: 'New lead' });
}

export async function openNewLead(page: Page): Promise<Locator> {
  await headerNewLead(page).click();
  const d = drawer(page);
  await expect(d).toBeVisible();
  return d;
}

export interface TypedLead {
  readonly clientName?: string;
  readonly contactName?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly stage?: Stage;
  readonly estimatedValue?: string;
  readonly probabilityPct?: string;
  readonly expectedClose?: string;
  readonly projectType?: string;
  readonly source?: string;
  readonly city?: string;
  readonly consultant?: string;
  readonly notes?: string;
}

/** Type a lead into a form (the drawer or Edit lead), each field only when given. */
export async function fillLead(scope: Locator, lead: TypedLead): Promise<void> {
  for (const [name, value] of Object.entries(lead)) {
    if (value === undefined) continue;
    if (name === 'stage') await field(scope, 'stage').selectOption(value as string);
    else await field(scope, name).fill(value as string);
  }
}

/** The form's own refusal (`Notice` tone bad: `role="alert"`). */
export function refusal(scope: Locator): Locator {
  return scope.getByRole('alert');
}

/** The form's success notice (`Notice` tone neutral: `role="note"`, no title). */
export function notice(scope: Locator): Locator {
  return scope.locator('.notice[role="note"]');
}

/** Wait until a submitted form has answered: its refusal, its notice, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(refusal(scope).or(notice(scope)).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

/** Fail, naming the crash, if the page was replaced by Next's error page. */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/**
 * CF-PRJ-12's symptom, as logged: the server action threw (the contract's client
 * validates the body before sending it, `packages/contracts/src/api/client.ts:152`)
 * and Next's error page replaced the page.
 */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
  await expect(page.getByText('A server error occurred.', { exact: false })).toBeVisible();
}

/**
 * N-01's fixed outcome for a page: the API refused the read, and the page draws
 * `Refusal` titled "Refused" (FORBIDDEN) or "Not here" (NOT_FOUND — N-01's
 * Expected allows not-found for a module that is off). `ui.tsx` `refusalTitle`.
 */
export async function expectRefusedPage(page: Page): Promise<void> {
  await expect(page.locator('main [role="alert"] strong.t').first()).toHaveText(/^(Refused|Not here)$/);
}

/** Before a `bug()` reads a page: a sign-in throttle must never read as a symptom or a fix (rule 15). */
export async function notThrottled(page: Page): Promise<void> {
  await expectNotThrottled(page);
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

/**
 * Count the server-action POSTs a page sends (`Next-Action` header) and wait for
 * each one's answer: `settled()` resolves once every POST sent so far has a
 * response, and returns how many were sent. For E7: the database is read only
 * after every submit a double click queued has been answered.
 */
export function trackActions(page: Page): { settled: () => Promise<number> } {
  const answers: Array<Promise<unknown>> = [];
  const onRequest = (r: import('@playwright/test').Request): void => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) answers.push(r.response());
  };
  page.on('request', onRequest);
  return {
    settled: async () => {
      await Promise.all(answers);
      // the tracking ends here: a record page posts a server action of its own on every load (the Recent note, CF-RG-10), and
      // one sent after this point (by the reload that follows) is nobody's to await. Its response promise would reject when the
      // page closed at the end of the test, and that rejection was this test's only failure
      page.off('request', onRequest);
      return answers.length;
    },
  };
}

/** The options of a select, as `[value, text]`. */
export async function optionsOf(select: Locator): Promise<Array<[string, string]>> {
  return select.locator('option').evaluateAll((els) => els.map((e) => [(e as HTMLOptionElement).value, (e.textContent ?? '').trim()] as [string, string]));
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

// ------------------------------------------------------------- the board --

export function column(page: Page, label: string): Locator {
  return page.locator('main .kanban .kcol').filter({ has: page.locator('.kh > span:first-child', { hasText: new RegExp(`^${label}$`) }) });
}

export function cards(scope: Locator): Locator {
  return scope.locator('a.kcard');
}

export function cardOf(page: Page, clientName: string): Locator {
  return page.locator('main a.kcard').filter({ has: page.locator('b', { hasText: new RegExp(`^${clientName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

// ------------------------------------------------------------- the nav --

export function mainNav(page: Page): Locator {
  return page.locator('nav.side-nav[aria-label="Main"]');
}

/** The pages a sidebar section holds, read from the DOM (a folded section included). */
export async function navSectionPages(page: Page, label: string): Promise<string[]> {
  const nav = mainNav(page);
  // present, not visible: a login with no entitlements gets an empty (zero-height) nav
  await expect(nav).toHaveCount(1);
  return nav.evaluate((el, want) => {
    for (const sec of Array.from(el.querySelectorAll('.nav-sec'))) {
      const head = (sec.querySelector('.nav-h .nav-t')?.textContent ?? '').trim();
      if (head !== want) continue;
      return Array.from(sec.querySelectorAll('.nav-pages > li')).map((li) => (li.querySelector('a:not(.nav-plus) .nav-t')?.textContent ?? '').trim());
    }
    return [];
  }, label);
}

export { api, expectStatus };
