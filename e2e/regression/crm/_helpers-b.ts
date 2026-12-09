import { expect, type Locator, type Page } from '@playwright/test';
import { api, expectStatus, type Api } from '../support/api';
import { db, sqlFixture, type Row } from '../support/db';
import { formHydrated } from '../support/hydration';
import { uniqueCode, uniqueName, isoDate } from '../support/ids';
import { spentSignInBuckets } from '../support/throttle';
import { PROVISION_WAIT_MS, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-CRM-110…218 (agent b): the lead page `/crm/[leadId]`
 * (`apps/web/app/(shell)/crm/[leadId]/{page,forms,actions,handover-drawer}.tsx`,
 * `crm/forms.tsx` EditLeadForm, ConvertLeadForm, DeleteLeadButton).
 *
 * **Why these tests do not write to the pooled `crm` tenant.** The lead page
 * finds its lead inside one `listLeads` window of 200, value-descending
 * (`[leadId]/page.tsx`, `limit: '200'`), and the pooled tenant is shared with
 * the other half of this module and reused across runs. A lead pushed past the
 * 200th by other writers renders "This lead could not be found" (CF-RG-25). So
 * every `b-*.spec.ts` runs in a tenant of its own, provisioned once per worker
 * (`ownTenant`), and a test that breaks a whole tenant (a merge, CF-CRM-02) gets
 * a fresh one. Users are taken from THAT tenant
 * (`asUser(own.users.sales)`, `api(own.users.sales)`), never from the `as()` /
 * `apiAs()` fixtures, which resolve against the pool tenant.
 */

// ------------------------------------------------------------ tenancy --

/**
 * The timeout for a `beforeAll` that provisions a tenant: the platform's
 * worst-case wait under the ten-a-minute provisioning ceiling
 * (`PROVISION_WAIT_MS`), plus a minute for the invites and module switches.
 */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

/** The logins every b- tenant gets: the plan's roles for T-CRM-110…218. */
export const B_ROLES: readonly Role[] = ['admin', 'sales', 'zero'];

let workerTenant: Promise<Tenant> | null = null;

/**
 * This worker's own tenant for every b- spec: provisioned once per
 * worker process, shared by the b- spec files that worker runs. A worker
 * restarted after a failure provisions again.
 */
export function ownTenant(): Promise<Tenant> {
  workerTenant ??= provisionTenant(`crm b w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, B_ROLES);
  return workerTenant;
}

/** A tenant of one describe block's own (a merge breaks the whole tenant, CF-CRM-02). */
export function tenantOnce(label: string, roles: readonly Role[] = B_ROLES): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= provisionTenant(`crm ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
    return made;
  };
}

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export function apiOf(tenant: Tenant, role: Role): Api {
  return api(userOf(tenant, role));
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

// ------------------------------------------------------------ the wire --

export const LEADS = '/api/v1/projects/leads';

export interface LeadWire {
  readonly id: string;
  readonly clientName: string;
  readonly contactName: string;
  readonly phone: string;
  readonly email: string;
  readonly stage: string;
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
  readonly closedOn: string | null;
  readonly lostReason: string;
  readonly convertedProjectId: string | null;
  readonly version: number;
}

/** The plan's standard lead (plan/20, "Standard lead data"), in the wire's units: ₹45,00,000 is 450000000 paise. */
export const STANDARD = {
  clientName: 'Tarangini Biotech Private Limited',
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

export type Stage = 'lead' | 'qualified' | 'proposal_shared' | 'negotiation' | 'won' | 'unqualified' | 'rejected';

export interface LeadOver {
  readonly clientName?: string;
  readonly estimatedValue?: string;
  readonly phone?: string;
  readonly city?: string;
  readonly contactName?: string;
  readonly email?: string;
  readonly notes?: string;
  readonly projectType?: string;
  readonly source?: string;
  readonly consultant?: string;
}

/**
 * `openLead(stage, over)` (plan/20 builders): a lead in an open stage, as `sales`.
 * The client name is unique per test (`uniqueName`), so no other lead shares it and
 * no duplicate notice is drawn unless a test asks for one. `label` tells several
 * leads of one test apart.
 */
export async function openLead(as: Api, testId: string, stage: Stage = 'lead', over: LeadOver = {}, label = ''): Promise<LeadWire> {
  const body = {
    ...STANDARD,
    clientName: over.clientName ?? uniqueName(`${STANDARD.clientName}${label === '' ? '' : ` ${label}`}`, testId),
    stage,
    ...over,
  };
  return expectStatus(await as.post<LeadWire>(LEADS, body), 201, `create lead "${body.clientName.slice(0, 60)}"`);
}

/** PATCH a lead the way the API takes it: every field carried forward, only `patch` changed. */
export async function patchLead(as: Api, lead: LeadWire, patch: Partial<Omit<LeadWire, 'id' | 'version'>>): Promise<LeadWire> {
  const merged = { ...lead, ...patch };
  const body = {
    clientName: merged.clientName,
    contactName: merged.contactName,
    phone: merged.phone,
    email: merged.email,
    stage: merged.stage,
    estimatedValue: merged.estimatedValue,
    probabilityPct: merged.probabilityPct,
    projectType: merged.projectType,
    source: merged.source,
    city: merged.city,
    consultant: merged.consultant,
    notes: merged.notes,
    ...(merged.ownerId === null ? {} : { ownerId: merged.ownerId }),
    ...(merged.expectedClose === null ? {} : { expectedClose: merged.expectedClose }),
    expectedVersion: lead.version,
  };
  return expectStatus(await as.patch<LeadWire>(`${LEADS}/${lead.id}`, body), 200, `patch lead ${lead.id}`);
}

/** The lead as the API lists it now (there is no single-lead GET): found by its unique client name. */
export async function fetchLead(as: Api, lead: { id: string; clientName: string }): Promise<LeadWire> {
  const res = await as.get<{ items: LeadWire[] }>(`${LEADS}?q=${encodeURIComponent(lead.clientName)}&limit=50`);
  const found = expectStatus(res, 200, 'list leads').items.filter((l) => l.id === lead.id);
  if (found.length !== 1) throw new Error(`lead ${lead.id} is not listed under its own name`);
  return found[0] as LeadWire;
}

/** `lostLead(reason)`: Lost WITH a reason, through Close as lost's route. */
export async function lostLead(as: Api, testId: string, reason: string, label = ''): Promise<LeadWire> {
  const lead = await openLead(as, testId, 'lead', {}, label);
  expectStatus(await as.post(`${LEADS}/${lead.id}/lost`, { stage: 'rejected', reason, expectedVersion: lead.version }), 204, 'close lead as lost');
  return fetchLead(as, lead);
}

/** `lostLeadNoReason()`: Lost with NO reason. CF-CRM-05 closed the path; leads made by it before are still in tenants. */
export async function lostLeadNoReason(as: Api, testId: string, label = ''): Promise<LeadWire> {
  const lead = await openLead(as, testId, 'lead', {}, label);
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
export async function wonLead(as: Api, testId: string, label = ''): Promise<LeadWire> {
  const lead = await openLead(as, testId, 'lead', {}, label);
  const tenantId = String(await db.value(`SELECT tenant_id FROM projects.leads WHERE id = $1`, [lead.id]));
  await sqlFixture(
    'a lead is won only by its handover (RPT-D-23), and a Won lead never handed over is a row from before that',
    tenantId,
    `UPDATE projects.leads SET stage = 'won', closed_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, version = version + 1 WHERE tenant_id = $1::text::uuid AND id = $2::uuid`,
    [lead.id],
  );
  return fetchLead(as, lead);
}

/** `handedOverLead(code)`: Won with `converted_project_id`, through the handover route. */
export async function handedOverLead(as: Api, testId: string, label = ''): Promise<{ lead: LeadWire; projectId: string; code: string }> {
  const lead = await openLead(as, testId, 'negotiation', {}, label);
  const code = uniqueCode(`HO${label}`, testId, 32);
  const res = expectStatus(
    await as.post<{ projectId: string; handoverId: string }>(`${LEADS}/${lead.id}/handover`, {
      code,
      name: lead.clientName,
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: false,
      expectedVersion: lead.version,
    }),
    201,
    `hand over ${lead.id}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(res.projectId);
  return { lead: await fetchLead(as, lead), projectId: res.projectId, code };
}

/**
 * `project(state, over)`: a project through `POST /api/v1/projects`, moved along the legal path to `state`. Made by a
 * login holding the Projects module (the administrator): sales holds none, and since the server checks grants it is
 * refused (RPT-B-1, N-01). The tests that call this are about what sales does with leads, not about making projects.
 */
export async function makeProject(as: Api, testId: string, prefix: string, state: 'lead' | 'won' = 'lead'): Promise<{ id: string; code: string; name: string }> {
  const code = uniqueCode(prefix, testId, 32);
  const name = uniqueName('Kalyani corporate office, Whitefield', `${testId} ${prefix}`);
  const p = expectStatus(
    await as.post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Kalyani Developers Private Limited' }),
    201,
    `create project ${code}`,
  );
  if (state === 'won') expectStatus(await as.post(`/api/v1/projects/${p.id}/state`, { state: 'won' }), 200, `move ${code} to won`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

// ------------------------------------------------------------ the DB --

/** `LEAD(id)` (plan/20), with the text columns the tests compare. */
export async function leadRow(id: string): Promise<Row> {
  return db.one(
    `SELECT stage, version, lost_reason, closed_on::text AS closed_on, converted_project_id,
            owner_id, next_followup_on::text AS next_followup_on, next_followup_kind,
            city, phone, notes, probability_pct, merged_into_id
       FROM projects.leads WHERE id = $1`,
    [id],
  );
}

export async function leadExists(id: string): Promise<boolean> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE id = $1`, [id])) === 1;
}

export async function activities(leadId: string): Promise<Row[]> {
  return db.many(
    `SELECT kind, summary, detail, occurred_on::text AS occurred_on FROM projects.lead_activities WHERE lead_id = $1 ORDER BY created_at`,
    [leadId],
  );
}

export async function contacts(leadId: string): Promise<Row[]> {
  return db.many(`SELECT name, designation, phone, email, is_primary FROM projects.lead_contacts WHERE lead_id = $1 ORDER BY created_at`, [leadId]);
}

export async function projectsCoded(tenant: Tenant, code: string): Promise<Row[]> {
  return db.many(
    `SELECT id, code, state, client_name, original_value::text AS original_value FROM projects.projects WHERE tenant_id = $1 AND code = $2`,
    [tenant.id, code],
  );
}

export async function projectCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1`, [tenant.id]));
}

export async function handovers(leadId: string): Promise<Row[]> {
  return db.many(
    `SELECT project_id, scope_confirmed, commercials_confirmed, loi_received, loi_date::text AS loi_date, notes, handed_by
       FROM projects.lead_handovers WHERE lead_id = $1`,
    [leadId],
  );
}

/** India's calendar day, read from the database (the server's "today"), never the browser's clock. */
export async function serverTodayIST(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

/** The UTC calendar day, as `new Date().toISOString().slice(0, 10)` computes it in the web app. */
export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Rule 15 for an API-only test: no sign-in address bucket is spent this window.
 * The API peeks that bucket on every credentialed request, so a spent bucket
 * would refuse the call, and a refusal must never read as a symptom or a fix.
 * (`expectNotThrottled` needs a page; this is its database half.)
 */
export async function expectNoSpentSignIn(): Promise<void> {
  const spent = await spentSignInBuckets();
  expect(spent, `a sign-in address bucket is spent this window (a stack-last lockout?); rerun after ${spent.map((b) => b.windowEnds).sort().at(-1) ?? ''}`).toEqual([]);
}

// ------------------------------------------------------------ the page --

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = /We can.t reach Construct-O-Genie right now/;

/** `messageFor` on an unreachable write: the form's refusal title. */
export const NOT_REACHABLE = 'The API is not reachable. Nothing was saved.';

/** The refusal `http-errors.ts` gives a CHECK violation (23514), as the form prints its title. */
export const GENERIC_INVALID = /^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/;

/**
 * The forms of the lead page, each by a field only it has. Field ids collide
 * across forms here (`Field` renders `id={name}`: `stage`, `notes`, `email`,
 * `summary`, …), so labels are never used to reach a control on this page.
 */
export const forms = {
  edit: (page: Page): Locator => page.locator('form:has(input[name="clientName"])'),
  lost: (page: Page): Locator => page.locator('form:has(textarea[name="reason"])'),
  contact: (page: Page): Locator => page.locator('form:has(input[name="designation"])'),
  // told apart by its own field (`idScope="followup"` gives it `#followup-summary`): since CF-CRM-14 its day is a date field like the
  // log form's, so no hidden input tells it apart, and its button's label reads "Saving…" while it is pending, so that cannot either
  followup: (page: Page): Locator => page.locator('form:has(#followup-summary)'),
  log: (page: Page): Locator => page.locator('form:has(textarea[name="detail"])'),
  handover: (page: Page): Locator => page.locator('form:has(input[name="scopeConfirmed"])'),
  attach: (page: Page): Locator => page.locator('form:has(select[name="projectId"])'),
  merge: (page: Page): Locator => page.locator('form:has(select[name="secondaryId"])'),
  remove: (page: Page): Locator => page.locator('form.row-action:has(button:text-is("Delete"))').first(),
};

export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

export function submit(scope: Locator): Locator {
  return scope.locator('button[type="submit"]');
}

/**
 * The lead's own header: the one carrying facts. `crm/loading.tsx` draws a second
 * `header.pgh` ("All leads") while the page streams, and both are briefly in the DOM.
 */
export function leadHeader(page: Page): Locator {
  return page.locator('header.pgh:has(dl.pgh-f)');
}

/** The header's stage pill. */
export function stagePill(page: Page): Locator {
  return leadHeader(page).locator('.pgh-t .pill');
}

/** A header fact's value (`Value`, `Scope`, `Owner`, `Next step`). */
export function fact(page: Page, name: string): Locator {
  return leadHeader(page).locator('dl.pgh-f > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${name}$`) }) }).locator('dd');
}

/** A section card by its title (`Contacts`, `What has happened`, `Close as lost`, `Edit lead`, `Merged in`). */
export function section(page: Page, title: string): Locator {
  return page.locator('section.card').filter({ has: page.locator('h2.ct', { hasText: new RegExp(`^${title}`) }) });
}

/** The closed-lead reason notice: a neutral notice titled with the stage label. */
export function reasonNotice(page: Page, title: string): Locator {
  return page.locator('main .notice:not(.bad)').filter({ has: page.locator('strong.t', { hasText: new RegExp(`^${title}$`) }) });
}

export function timeline(page: Page): Locator {
  return page.locator('ol.timeline > li');
}

/** The refusal a form drew: its title is `state.error` (`Form` in design-system/form.tsx). */
export function refusal(scope: Locator): Locator {
  return scope.locator('.notice.bad[role="alert"]');
}

/** The success notice a form drew (`state.ok`). */
export function okNotice(scope: Locator): Locator {
  return scope.locator('.notice:not(.bad)[role="note"]');
}

/** Open the lead page and wait for the edit form to be React's (hydrated). */
export async function openLeadPage(page: Page, leadId: string): Promise<void> {
  await page.goto(`/crm/${leadId}`);
  await formHydrated(forms.edit(page).locator('input[name="clientName"]'));
}

/**
 * Open the lead page without assuming what it draws: the lead, or (once N-01 is
 * fixed, for a login without the module) a refusal or an empty state.
 */
export async function gotoLead(page: Page, leadId: string): Promise<void> {
  await page.goto(`/crm/${leadId}`);
  // (the app's own not-found page is one of the refusals N-01's fix may draw)
  await expect(leadHeader(page).or(page.locator('main .notice.bad')).or(page.locator('main .empty')).or(page.getByText('This page could not be found')).first()).toBeVisible();
}

/** Record the next step on a lead through the API (a call logged with `nextFollowupOn`). */
export async function setNextStep(as: Api, leadId: string, on: string, occurredOn: string): Promise<void> {
  expectStatus(
    await as.post(`${LEADS}/${leadId}/activities`, { kind: 'call', summary: 'Spoke to the facilities manager', occurredOn, nextFollowupOn: on, nextFollowupKind: 'call' }),
    201,
    'record the next step',
  );
}

/** Wait until a submitted form has answered — its refusal, its success, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(refusal(scope).or(okNotice(scope)).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

/** Fail, naming it, if a refused input crashed the page (root cause 3). */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/** CF-PRJ-12's (and CF-CRM-12's, N-12's) symptom, as logged: Next's error page replaced the page. */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

/** Submit a form once React owns it: a submit before hydration is a native POST and dedupes nothing. */
export async function submitForm(scope: Locator): Promise<void> {
  await formHydrated(submit(scope));
  await submit(scope).click();
}

/** Remove `required` from a control once the form is hydrated (a refusal the browser would otherwise block). */
export async function stripRequired(control: Locator): Promise<void> {
  await formHydrated(control);
  await control.evaluate((el) => el.removeAttribute('required'));
}

/**
 * Count the POSTs this page sends from now on: `all` counts every POST, `actions`
 * only server-action POSTs (the ones carrying a `Next-Action` header). A submit
 * the browser blocked, or a second click the pending state swallowed, sends none.
 * Install it before the click; read the count after the answer.
 */
export function postCounter(page: Page, which: 'all' | 'actions' = 'all'): () => number {
  let posts = 0;
  page.on('request', (r) => {
    if (r.method() !== 'POST') return;
    if (which === 'actions' && r.headers()['next-action'] === undefined) return;
    posts += 1;
  });
  return () => posts;
}

/** Hold every server-action POST to this page for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, ms = 1_500): Promise<void> {
  await page.route(
    (url) => url.pathname.startsWith('/crm/'),
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

/** Open "Hand over to delivery" (a client `useState` button, so it must be hydrated first). */
export async function openHandover(page: Page): Promise<Locator> {
  const trigger = page.getByRole('button', { name: 'Hand over to delivery' });
  await formHydrated(forms.edit(page).locator('input[name="clientName"]'));
  await trigger.click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await formHydrated(drawer.locator('input[name="code"]'));
  return drawer;
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}
