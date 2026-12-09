import { expect, test, type Locator, type Page, type Request, type Route } from '@playwright/test';
import type { Api, ApiResponse } from '../support/api';
import { briefRead, db, stagesVersion, type Row } from '../support/db';
import { formHydrated } from '../support/hydration';
import { uniqueCode, uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { expectStatus } from '../support/api';
import { teamUp } from '../support/team';
import { moveTo, type ProjectWire, PROJECTS } from '../variations/_helpers';
import { asApi, testAddress, userOf } from '../orders/_helpers';
import { expectOwnBucket as probeBucket } from '../security/_helpers-b';
import { expectUnreachable, padTo, refusalOf, successOf, wide } from '../stock/_helpers';

/**
 * Module-local helpers for T-DB-131 to T-DB-227: Commercials (the agreement and its payment stages), Procurement plan,
 * Joinery and Milestones. Part B of the design-build module; part A (`_helpers.ts`) and part C are other files.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** Every test makes a project of its own on the module's pooled tenant (`design-build`, every optional
 *   module on) and finds exactly that project's rows, always filtered by the tenant and the project. The plan's
 *   `rg-db-com`, `rg-db-proc`, `rg-db-join`, `rg-db-ms` and `rg-db-ro` are that one pooled tenant; the plan's `P1` is
 *   that test's own project (`RGB-…`, code made unique per test and run). Only a test that switches a module off, or
 *   races two requests on a tenant-wide setting, takes a tenant of its own (`freshTenant`): T-DB-141 (plan row 500 asks
 *   for "rg-db-com-race (own tenant)") and T-DB-187 (a module switched off). `freshTenant` provisions through `support/tenants.ts`, which calls the
 *   plain `api()`, so those two tenants' provisioning is not filed under a test address; every call after it is.
 * - **The pager.** The plan writes "1–n of n stages". The screens pass no page count, so `Pager` prints
 *   `All <n> <unit>` (`list.tsx` `pagerCount`; one item loses the plural's ending: "All 1 stage"). The tests assert that.
 * - **Roles.** Every setup step runs as `admin` (it holds every module, so the day a role check lands the setup still
 *   works); the tab under test runs as the plan's role. `sales`/`finance`/`designer` are the plan's "holds the module"
 *   roles; `zero` is the staff login with no role.
 * - **Dates.** `+Nd` is N days after TODAY IN INDIA (`isoDate(n)`, `support/ids.ts`), not the plan's UTC day (brief rule
 *   16). Both servers count from the UTC day (`procurement-plan.ts` `Date.UTC(at.getUTC…)`, `delivery-milestones.ts`
 *   `toISOString().slice(0, 10)`): that is CF-RG-33, so the one row whose figure is an exact day count (T-DB-171) pins the
 *   server's day through `bug('CF-RG-33')`, and every other row uses offsets (3, 10, 60, 90, 120 days) that a one-day
 *   difference cannot move. Every date that must be late is in 2025. The plan's "future" milestones (2027-03-01 to
 *   2027-03-15 and the like) would turn late and leave the lookahead when March 2027 arrives, so every future date is
 *   relative instead: a milestone from `isoDate(120)` to `isoDate(135)`.
 * - **Role refusals.** No route checks a role today. A READ or a page by a login the plan refuses is N-01's alone
 *   (`expectRoleRead`: 200 while N-01 is open, 403 FORBIDDEN once it is closed). A WRITE is N-01 and RPT-B-1
 *   (`expectRoleAnswer`): while BOTH are open, today's exact answer and that the write landed; once EITHER is closed,
 *   only what every fix shares (403 FORBIDDEN, nothing written). The fix's wording is unknown until it lands.
 * - **State refusals.** "Already signed", "already signed off" and "That milestone already exists" are answered 400
 *   VALIDATION_FAILED today, 409 CONFLICT after CF-RG-85 (`expectStateRefusal`, `expectStateRefusalApi`).
 * - **Crash page.** Next's own page for an uncaught server error (CF-PRJ-12).
 * - **Window.** Several of the columns and controls these tabs need are priority 3/4 columns, hidden between 520 and
 *   1100 px (CF-RG-35), so every UI test sets a 1700 px window (`openTab`).
 * - **Rate limit.** Every API call, setup included, carries the running test's own `x-cog-browser-address` and the
 *   server key (`asApi`, `orders/_helpers.ts`); T-DB-139 proves the bucket is the test's own (`expectOwnBucket`).
 */

export { expectUnreachable, padTo, refusalOf, successOf, wide, asApi, testAddress, userOf };

// --------------------------------------------------------------- projects --

export const CONTRACT = '296000000'; // ₹29,60,000.00, the plan's agreement value
export const P1_ORIGINAL = '1200000000'; // ₹1,20,00,000.00

/** A project of this test's own, in progress (or handed over through the state route: RPT-D-22). */
export async function makeProject(
  tenant: Tenant,
  testId: string,
  options: { suffix?: string; state?: 'in_progress' | 'handed_over'; original?: string | null } = {},
): Promise<ProjectWire> {
  const admin = asApi(userOf(tenant, 'admin'));
  const key = `${testId}${options.suffix ?? ''}`;
  const original = options.original === undefined ? P1_ORIGINAL : options.original;
  const created = expectStatus(
    await admin.post<ProjectWire>(PROJECTS, {
      code: uniqueCode('RGB', key, 32),
      name: uniqueName('Nirmaan Tech Park L4 fit-out', key),
      clientName: 'Nirmaan Tech Park Private Limited',
      ...(original === null ? {} : { originalValue: original }),
    }),
    201,
    'create project',
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(created.id);
  return moveTo(admin, created, options.state ?? 'in_progress');
}

/** A project handed over through the state route (it carries no handover record: RPT-D-22). */
export async function handOverProject(tenant: Tenant, project: ProjectWire): Promise<ProjectWire> {
  return moveTo(asApi(userOf(tenant, 'admin')), project, 'handed_over');
}

// ------------------------------------------------------------------- API --

const DB = '/api/v1/design-build';
export const AG = (projectId: string): string => `${DB}/agreement/projects/${projectId}`;
export const AG_STAGES = (projectId: string): string => `${AG(projectId)}/stages`;
export const AG_STATUS = (projectId: string): string => `${AG(projectId)}/status`;
export const PLAN = (projectId: string): string => `${DB}/procurement-plan/projects/${projectId}`;
export const JOIN = (projectId: string): string => `${DB}/joinery/projects/${projectId}`;
export const JOIN_DONE = (stageId: string): string => `${DB}/joinery/stages/${stageId}/complete`;
export const MS = (projectId: string): string => `${DB}/milestones/projects/${projectId}`;
export const MS_PROGRESS = (milestoneId: string): string => `${DB}/milestones/${milestoneId}/progress`;
export const BRIEF = (projectId: string): string => `${DB}/brief/projects/${projectId}`;
export const BRIEF_STATUS = (briefId: string): string => `${DB}/brief/${briefId}/status`;
export const SELECTIONS = (projectId: string): string => `${DB}/selections/projects/${projectId}`;
export const SELECTION_DECIDE = (id: string): string => `${DB}/selections/${id}/decide`;

export interface StageInput {
  readonly name: string;
  readonly trigger?: string;
  readonly shareBp: number;
}

/** The plan's four-stage schedule: 10, 40, 40 and 10 per cent. */
export const FOUR_STAGES: readonly StageInput[] = [
  { name: 'Mobilisation advance', trigger: 'On signing', shareBp: 1000 },
  { name: 'Design sign-off', trigger: 'GFC drawings approved', shareBp: 4000 },
  { name: 'Material on site', trigger: '80% material delivered', shareBp: 4000 },
  { name: 'Handover', trigger: 'Handover certificate', shareBp: 1000 },
];

/** The same schedule as the textarea takes it: `name | share | trigger`, one per line. */
export const FOUR_STAGES_TEXT = [
  'Mobilisation advance | 10 | On signing',
  'Design sign-off | 40 | GFC drawings approved',
  'Material on site | 40 | 80% material delivered',
  'Handover | 10 | Handover certificate',
].join('\n');

/** An agreement at `value` (wire paise), as admin. */
export async function makeAgreement(
  admin: Api,
  projectId: string,
  o: { value?: string | null; engagementType?: string; notes?: string; stages?: readonly StageInput[] } = {},
): Promise<void> {
  const value = o.value === undefined ? CONTRACT : o.value;
  expectStatus(
    await admin.put(AG(projectId), { engagementType: o.engagementType ?? '', contractValuePaise: value, notes: o.notes ?? '' }),
    200,
    'save agreement',
  );
  if (o.stages !== undefined) expectStatus(await admin.put(AG_STAGES(projectId), { expectedStagesVersion: await stagesVersion(projectId), stages: o.stages }), 200, 'set stages');
}

export async function signAgreement(admin: Api, projectId: string, signedOn = '2026-10-05'): Promise<void> {
  expectStatus(await admin.post(AG_STATUS(projectId), { status: 'signed', signedOn }), 200, 'sign agreement');
}

export interface AgreementWire {
  readonly agreement: null | {
    readonly status: string;
    readonly signedOn: string | null;
    readonly contractValuePaise: string | null;
    readonly allocatedBp: number;
    readonly stages: ReadonlyArray<{ position: number; name: string; trigger: string; shareBp: number; amountPaise: string | null }>;
  };
}

export async function readAgreement(as: Api, projectId: string): Promise<AgreementWire> {
  return expectStatus(await as.get<AgreementWire>(AG(projectId)), 200, 'read agreement');
}

// ---- brief and selections (the procurement plan reads them) ----

export async function makeBrief(admin: Api, projectId: string, targetCompletionDate: string | null): Promise<string> {
  const saved = expectStatus(
    // the brief it read, as every save names since CF-RG-86 (none and 0 for a first one)
    await admin.put<{ id: string }>(BRIEF(projectId), { ...(await briefRead(projectId)), engagementType: 'Turnkey design and build', targetCompletionDate }),
    200,
    'save brief',
  );
  return saved.id;
}

export async function makeSelection(
  admin: Api,
  projectId: string,
  itemName: string,
  leadTimeWeeks: number | null,
  decision?: 'approved',
): Promise<string> {
  const made = expectStatus(
    await admin.post<{ id: string }>(SELECTIONS(projectId), { itemName, roomLabel: 'Reception', leadTimeWeeks }),
    201,
    `add selection ${itemName}`,
  );
  if (decision !== undefined) expectStatus(await admin.post(SELECTION_DECIDE(made.id), { decision }), 200, `approve ${itemName}`);
  return made.id;
}

// ---- joinery ----

export interface JoineryWire {
  readonly items: ReadonlyArray<{
    id: string;
    name: string;
    currentStage: string;
    stages: ReadonlyArray<{ id: string; position: number; name: string; status: string }>;
  }>;
}

export const NINE_STAGES = [
  'Site measurement',
  'Shop drawing approval',
  'Finish and sample approval',
  'Factory fabrication',
  'Factory quality inspection',
  'Dispatch from works',
  'Site receipt',
  'Installation',
  'Final client acceptance',
] as const;

export async function makePackage(
  admin: Api,
  projectId: string,
  name: string,
  o: { roomLabel?: string; workshop?: string; targetInstallDate?: string | null; notes?: string } = {},
): Promise<string> {
  const made = expectStatus(await admin.post<{ id: string }>(JOIN(projectId), { name, ...o }), 201, `start package ${name}`);
  return made.id;
}

export async function readJoinery(as: Api, projectId: string): Promise<JoineryWire> {
  return expectStatus(await as.get<JoineryWire>(JOIN(projectId)), 200, 'read joinery');
}

/** Sign off the first `count` stages of a package, in order. */
export async function signOffFirst(admin: Api, projectId: string, packageId: string, count: number): Promise<void> {
  const list = await readJoinery(admin, projectId);
  const pkg = list.items.find((p) => p.id === packageId);
  if (pkg === undefined) throw new Error(`package ${packageId} is not listed`);
  for (const stage of pkg.stages.slice(0, count)) expectStatus(await admin.post(JOIN_DONE(stage.id), {}), 200, `sign off ${stage.name}`);
}

// ---- milestones ----

export interface MilestoneWire {
  readonly items: ReadonlyArray<{
    id: string;
    name: string;
    status: string;
    daysLate: number | null;
    inLookahead: boolean;
    plannedStart: string;
    plannedFinish: string;
    actualStart: string | null;
    actualFinish: string | null;
    delayReason: string;
    recoveryPlan: string;
  }>;
}

export async function makeMilestone(
  admin: Api,
  projectId: string,
  name: string,
  plannedStart: string,
  plannedFinish: string,
  o: { trade?: string; responsibleParty?: string } = {},
): Promise<string> {
  const made = expectStatus(await admin.post<{ id: string }>(MS(projectId), { name, plannedStart, plannedFinish, ...o }), 201, `add milestone ${name}`);
  return made.id;
}

export async function progress(
  admin: Api,
  id: string,
  body: { status: string; actualStart?: string | null; actualFinish?: string | null; delayReason?: string; recoveryPlan?: string },
): Promise<void> {
  expectStatus(await admin.post(MS_PROGRESS(id), body), 200, 'record progress');
}

export async function readMilestones(as: Api, projectId: string): Promise<MilestoneWire> {
  return expectStatus(await as.get<MilestoneWire>(MS(projectId)), 200, 'read milestones');
}

// -------------------------------------------------------------------- DB --

export async function agreementRow(t: Tenant, projectId: string): Promise<Row | undefined> {
  return db.maybe(
    `SELECT id::text AS id, engagement_type, contract_value_paise::text AS contract_value_paise, status, signed_on::text AS signed_on,
            notes, updated_by::text AS updated_by
       FROM projects.commercial_agreements WHERE tenant_id = $1 AND project_id = $2`,
    [t.id, projectId],
  );
}

export async function agreementCount(t: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.commercial_agreements WHERE tenant_id = $1 AND project_id = $2`, [t.id, projectId]));
}

export async function stageRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT s.position, s.name, s.trigger, s.share_bp
       FROM projects.agreement_stages s
       JOIN projects.commercial_agreements a ON a.tenant_id = s.tenant_id AND a.id = s.agreement_id
      WHERE s.tenant_id = $1 AND a.project_id = $2
      ORDER BY s.position`,
    [t.id, projectId],
  );
}

export async function packageRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, name, room_label, workshop, current_stage, target_install_date::text AS target_install_date, notes, created_by::text AS created_by
       FROM projects.joinery_packages WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, name`,
    [t.id, projectId],
  );
}

export async function joineryStageRows(t: Tenant, packageId: string): Promise<Row[]> {
  return db.many(
    `SELECT position, name, status, evidence_url, notes, completed_at::text AS completed_at, to_char(completed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS completed_ist,
            completed_by::text AS completed_by
       FROM projects.joinery_stages WHERE tenant_id = $1 AND package_id = $2 ORDER BY position`,
    [t.id, packageId],
  );
}

export async function milestoneRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, name, trade, planned_start::text AS planned_start, planned_finish::text AS planned_finish,
            actual_start::text AS actual_start, actual_finish::text AS actual_finish, status, delay_reason, recovery_plan,
            responsible_party, updated_at::text AS updated_at
       FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2 ORDER BY planned_start, name`,
    [t.id, projectId],
  );
}

export async function milestoneRow(t: Tenant, projectId: string, name: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, name, trade, planned_start::text AS planned_start, planned_finish::text AS planned_finish,
            actual_start::text AS actual_start, actual_finish::text AS actual_finish, status, delay_reason, recovery_plan,
            responsible_party, updated_at::text AS updated_at
       FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2 AND name = $3`,
    [t.id, projectId, name],
  );
}

// ------------------------------------------------------------ role answers --

/**
 * A write by a login the plan refuses (zero role, or a role without the module). No route checks a role while N-01 and
 * RPT-B-1 are open, so today's answer is the write's own `ok` status; once EITHER is closed the shared fix is a 403
 * FORBIDDEN and nothing written (brief rule 24). Returns whether the write is expected to have landed.
 */
export function expectRoleAnswer(res: ApiResponse, ok: number): boolean {
  if (isOpen('N-01') && isOpen('RPT-B-1')) {
    expect(res.status, res.text.slice(0, 300)).toBe(ok);
    return true;
  }
  expect(res.status, res.text.slice(0, 300)).toBe(403);
  expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
  return false;
}

/** Tag the running test with the two IDs a role row rests on, open or (partly) closed. */
export function annotateRole(open: boolean): void {
  test.info().annotations.push({ type: 'bug', description: `N-01,RPT-B-1 (${open ? 'open' : 'partly or fully closed'})` });
}

/** Tag the running test with N-01, the one ID a role READ rests on, open or closed. */
export function annotateRead(open: boolean): void {
  test.info().annotations.push({ type: 'bug', description: `N-01 (${open ? 'open' : 'closed'})` });
}

/**
 * A READ or a page by a login the plan refuses: N-01's alone (RPT-B-1 covers the mutating routes). 200 while N-01 is
 * open; 403 FORBIDDEN once it is closed. Returns whether the content is expected to be served.
 */
export function expectRoleRead(res: ApiResponse): boolean {
  const open = isOpen('N-01');
  annotateRead(open);
  if (open) {
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return true;
  }
  expect(res.status, res.text.slice(0, 300)).toBe(403);
  expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
  return false;
}

/**
 * N-01's fixed page for a module the login does not hold: exactly one of the not-found state ("This page could not be
 * found") or a refusal titled "Not here" (`outOfReach()` in `apps/web/lib/routes.ts`; test-plan.md "N-01, the correct
 * outcome"), and none of the tab's content.
 */
export async function expectOutOfReach(page: Page): Promise<void> {
  const notFound = page.locator('main .empty .es-h').filter({ hasText: /^This page could not be found$/ });
  const notHere = page.locator('main .notice.bad[role="alert"] strong.t').filter({ hasText: /^Not here$/ });
  await expect.poll(async () => (await notFound.count()) + (await notHere.count()), { message: 'exactly one of the not-found state or the "Not here" refusal' }).toBe(1);
}

/** A state refusal on the API: 400 VALIDATION_FAILED today, 409 CONFLICT once CF-RG-85 is fixed; the sentence is the same. */
export async function expectStateRefusalApi(res: ApiResponse, message: string): Promise<void> {
  await bug('CF-RG-85', {
    symptom: async () => {
      expect(res.status, res.text.slice(0, 300)).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message });
    },
    fixed: async () => {
      expect(res.status, res.text.slice(0, 300)).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message });
    },
  });
}

/** The same refusal as a form draws it: `<message> (<CODE>, request <id>)`. */
export async function expectStateRefusal(form: Locator, message: string): Promise<void> {
  await bug('CF-RG-85', {
    symptom: async () => {
      await expectApiRefusal(form, message, 'VALIDATION_FAILED');
    },
    fixed: async () => {
      await expectApiRefusal(form, message, 'CONFLICT');
    },
  });
}

// ----------------------------------------------------------------- the page --

export const TABS = {
  commercials: 'commercials',
  procurement: 'procurement',
  joinery: 'joinery',
  milestones: 'milestones',
} as const;

export const tabPath = (projectId: string, tab: keyof typeof TABS): string => `/projects/${projectId}/${TABS[tab]}`;

/** Open a project tab on a wide window and wait for its heading. */
export async function openTab(page: Page, projectId: string, tab: keyof typeof TABS, title: string): Promise<void> {
  await wide(page);
  await page.goto(tabPath(projectId, tab));
  await expect(h1(page)).toHaveText(title);
}

export const h1 = (page: Page): Locator => page.locator('main header.pgh h1.pt');

/** The breadcrumb labels: the project's code, then the sidebar section. */
export async function crumbLabels(page: Page): Promise<string[]> {
  return (await page.locator('main header.pgh nav.pgh-c a').allTextContents()).map((s) => s.trim());
}

/** The form whose submit button reads `label`, inside `scope` (the page, or a row). */
export function formWith(scope: Page | Locator, label: string): Locator {
  const page = 'goto' in scope ? scope : scope.page();
  return scope.locator('form').filter({ has: page.getByRole('button', { name: label, exact: true }) });
}

/** A section by its heading (the `h2.ct` text may carry a count after a dash). */
export function sectionOf(page: Page, title: string | RegExp): Locator {
  // a string is the START of the heading, case-sensitive ("Agreement" is not "No agreement yet")
  const wanted = typeof title === 'string' ? new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) : title;
  return page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasText: wanted }) });
}

/** A hydrated form: its button is on the page and React owns the form. */
export async function hydrated(form: Locator, label: string): Promise<Locator> {
  const button = form.getByRole('button', { name: label, exact: true });
  await expect(button).toBeVisible();
  await formHydrated(button);
  return form;
}

/** Press a form's submit button and wait for the server action's POST to answer. */
export async function press(page: Page, form: Locator, label: string, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  const button = form.getByRole('button', { name: label, exact: true });
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

/** Fill a field of a form by its `name`. */
export function input(form: Locator, name: string): Locator {
  return form.locator(`[name="${name}"]`);
}

/** The refusal reads exactly `<message> (<CODE>, request <id>)`; the id is whatever the API issued (CF-RG-48). */
export async function expectApiRefusal(form: Locator, message: string, code: string): Promise<void> {
  const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(refusalOf(form)).toHaveText(new RegExp(`^${escaped} \\(${code}, request [^)]+\\)$`));
}

/** The form's own refusal (it never reached the server). */
export async function expectOwn(form: Locator, message: string): Promise<void> {
  await expect(refusalOf(form)).toHaveText(message);
}

/** Next's own page for an uncaught server error. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

export async function expectCrash(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/** Count the server-action POSTs a page sends from now on. */
export function countPosts(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) n += 1;
  });
  return () => n;
}

/**
 * Double-click a submit button, holding each action POST for 1.5 s so the form stays pending, and wait until the page has
 * settled. Returns how many server-action POSTs the browser sent and the text each one answered. The pending form disables
 * its button, so one is expected, but the browser may send two (a second dispatch queues behind the first and is sent as
 * soon as the first settles), so the caller asserts the settled outcome for each count (brief rule 22) and never assumes
 * which it was. Nothing announces "no second POST is coming", so settled is measured: every POST sent has been answered,
 * and after a further quiet 1.8 s (longer than one hold) none was sent and none is unanswered.
 */
export async function doubleClick(page: Page, form: Locator, label: string): Promise<{ sent: number; bodies: string[] }> {
  let sent = 0;
  let answered = 0;
  const bodies: string[] = [];
  const isAction = (headers: Record<string, string>, method: string): boolean => method === 'POST' && headers['next-action'] !== undefined;
  const onRequest = (r: Request): void => {
    if (isAction(r.headers(), r.method())) sent += 1;
  };
  const onlyThisApp = (url: URL): boolean => url.port === new URL(page.url()).port;
  const hold = async (route: Route): Promise<void> => {
    const request = route.request();
    if (!isAction(request.headers(), request.method())) {
      await route.continue();
      return;
    }
    await new Promise((r) => setTimeout(r, 1_500));
    // fetched here so the answer is read before the page navigates on it
    const response = await route.fetch();
    bodies.push(await response.text());
    answered += 1;
    await route.fulfill({ response });
  };
  page.on('request', onRequest);
  await page.route(onlyThisApp, hold);
  try {
    const button = form.getByRole('button', { name: label, exact: true });
    await button.dblclick();
    let before: number;
    do {
      await expect.poll(() => answered, { message: 'every POST sent is answered' }).toBe(sent);
      before = sent;
      await new Promise((r) => setTimeout(r, 1_800));
      await expect.poll(() => answered).toBe(sent);
      // the form may have gone with the success (a signed agreement, a signed-off stage), or be back and enabled
      await expect.poll(async () => (await button.count()) === 0 || (await button.isEnabled())).toBe(true);
    } while (sent !== before);
  } finally {
    page.off('request', onRequest);
    await page.unroute(onlyThisApp, hold);
  }
  expect(sent === 1 || sent === 2, `a double click sent ${String(sent)} POSTs`).toBe(true);
  return { sent, bodies };
}

// -------------------------------------------------------------- rate limit --

/** The running test's address is its own bucket: the shared probe (`security/_helpers-b.ts`), on this test's address. */
export async function expectOwnBucket(): Promise<void> {
  await probeBucket(testAddress());
}

export type { Tenant };
