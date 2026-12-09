import { expect, type Locator, type Page } from '@playwright/test';
import { expectStatus, type Api, type ApiResponse } from '../support/api';
import { briefRead, db, type Row } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { asApi, expectApiNotThrottled, expectNotThrottled, open, principalId, testAddress, userOf } from '../orders/_helpers';
import { actionPosts, bugOnPage, expectServerRefusal, expectUnreachable, padTo, refusalOf, successOf, wide } from '../stock/_helpers';
import { expectPageRefused } from '../documents/_helpers';
import { expectOwnBucket } from '../security/_helpers-b';
import { PROJECTS, moveTo, type ProjectWire } from '../variations/_helpers';
import { pastReview } from '../support/decisions';

/**
 * Module-local helpers for T-DB-228 to T-DB-347: Handover (snags), Warranty, Timesheets, Client actions and Drawings,
 * and the phone row and two API rows that close the section. Part C of the design-build module; parts A
 * (`_helpers-a.ts`) and B (`_helpers-b.ts`) are other files and are not imported.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** Every test makes a project of its own on the module's pooled tenant (`design-build`, every optional
 *   module on) and finds exactly that project's rows, always filtered by tenant and project. The plan's `rg-db-ho`,
 *   `rg-db-war`, `rg-db-ts`, `rg-db-ca`, `rg-db-dwg` and `rg-db-ro` are that one pooled tenant, and its `P1`/`PH`/`P2` are
 *   each test's own projects (`RGB-…`, the code unique per test and run). Only a test that switches a module off after
 *   its page loaded (T-DB-238, 295, and 315 once CF-PRJ-02 is fixed) or needs a second organisation (T-DB-328) takes a
 *   tenant of its own (`freshTenant`).
 * - **The pager.** The plan writes "1–n of n". These screens pass no page count, so `Pager` prints `All <n> <unit>` and
 *   `All 1 <singular>` for one (`packages/design-system/src/list.tsx` `pagerCount`, `nounFor`); the tests assert that.
 * - **Roles (brief rule 27).** A test that is not about a role refusal runs as `admin` (it holds every module), or as
 *   `director` where a second login is needed. The exception is a vault upload: `admin` and `director` hold no
 *   `upload_document` action (`packages/contracts/src/authz.ts` DEFAULT_ROLES; an admin upload answers 403 "You cannot
 *   upload documents."), so T-DB-327 and T-DB-328 upload as `site`, which holds the action and the Documents module. The
 *   role rows (T-DB-229, 236, 243, 254, 263, 269, 277, 286, 293, 302, 312, 323, 332, 338) use the plan's limited roles.
 * - **Validation answers.** The plan says the design-build routes' 400 carries `details` naming a path (`kind`,
 *   `status`, `workDate`, `channel`, …). They do not: `services/projects/src/api/design-build.ts:123-127` (`invalid`)
 *   keeps only the first issue's message, so the body is `{code, message, requestId}`. The contract says a
 *   `VALIDATION_FAILED` carries `details` with field paths (`packages/contracts/src/errors.ts`, `apiError`), so each such
 *   row asserts today's exact answer through CF-RG-80 and the plan's `details[].path` as the fix (rules.md, rule 13).
 *   The drawings routes (`routes.ts` `validationFailed`) do carry `details`, and T-DB-330 asserts them.
 * - **Role refusals.** No route checks a role today. A read of a page or a GET by a login without the module is N-01's;
 *   a write by a role without the action is RPT-B-1's and N-01's (brief rules 24 and 27). A read row (`roleRead`) asserts
 *   through N-01 alone: today the page and the GET answer, and the fix draws the module-off refusal or the not-found state
 *   (exactly one), hides the content, and answers the GET 403 FORBIDDEN. A write row (`roleBug`) asserts today's exact
 *   answer while BOTH are open, and only 403 FORBIDDEN with nothing written once EITHER is closed (the wording waits for the fix).
 * - **Confirmations that unmount.** A row form that the page then replaces (Mark it fixed, a claim's last status, Hand it
 *   over, the Client actions form once nothing is waiting) takes its own "Recorded…" message with it: CF-RG-23's mechanism
 *   (`handover/page.tsx:136-138`, `:161-167`, `warranty/page.tsx:140-142`, `client-actions/forms.tsx:25-31`). Each is
 *   asserted through `bug('CF-RG-23')` straight after the new state is on screen.
 * - **Dates.** Every literal date is in the past (2025 for anything that must be late, September 2026 for the rest). The
 *   default `reported_on` is the database's `current_date`, the UTC day (CF-RG-33): T-DB-265 pins it through that entry.
 * - **Window.** Several columns and controls are priority 3/4 columns hidden between 520 and 1100 px (CF-RG-35), so every
 *   UI test except the phone row sets a 1700 px window.
 * - **Crash page.** Next's own page for an uncaught server error (CF-PRJ-12). Its fix is
 *   "a refusal": the wording is unknown until it lands, so a fixed branch asserts a refusal notice, no crash page and
 *   nothing written.
 * - **Absence windows.** A `waitForTimeout(500)` after a blocked submit is only the window in which a POST would have
 *   been sent: the count of POSTs must stay zero, and each says so where it is used.
 * - **Rate limit.** Every API call, setup included, carries the running test's own `x-cog-browser-address` and the server
 *   key (`asApi`); T-DB-228 proves the bucket is the test's own (`expectOwnBucket`), once for the whole part. The portal
 *   logins (`portalLogin` in `support/tenants.ts`) use the shared `api()` client, which carries no address.
 */

export {
  actionPosts,
  asApi,
  bugOnPage,
  expectApiNotThrottled,
  expectNotThrottled,
  expectOwnBucket,
  expectServerRefusal,
  expectUnreachable,
  open,
  padTo,
  principalId,
  refusalOf,
  successOf,
  testAddress,
  userOf,
  wide,
};
export type { Tenant, ProjectWire };

export const DB = '/api/v1/design-build';
export const HANDOVER = (projectId: string): string => `${DB}/handover/projects/${projectId}`;
export const RECTIFY = (itemId: string): string => `${DB}/handover/items/${itemId}/rectify`;
export const WARRANTY = (projectId: string): string => `${DB}/warranty/projects/${projectId}`;
export const WARRANTY_DECIDE = (caseId: string): string => `${DB}/warranty/${caseId}/decide`;
export const TIMESHEETS = (projectId: string): string => `${DB}/timesheets/projects/${projectId}`;
export const CLIENT_ACTIONS = (projectId: string): string => `${DB}/client-actions/projects/${projectId}`;
const SELECTIONS = (projectId: string): string => `${DB}/selections/projects/${projectId}`;
export const DRAWINGS = (projectId: string): string => `/api/v1/projects/${projectId}/drawings`;

// --------------------------------------------------------------- projects --

/**
 * A project of this test's own, in progress, or handed over: through the state route, which is how one is handed over today
 * (RPT-D-22: the move needs no handover record). Once RPT-D-22 is fixed the move is refused until a handover is recorded
 * through the Handover tab, so the record is made first (`handOver`).
 */
export async function makeProject(
  tenant: Tenant,
  testId: string,
  options: { suffix?: string; state?: 'in_progress' | 'handed_over' } = {},
): Promise<ProjectWire> {
  const admin = asApi(userOf(tenant, 'admin'));
  const key = `${testId}${options.suffix ?? ''}`;
  const created = expectStatus(
    await admin.post<ProjectWire>(PROJECTS, {
      code: uniqueCode('RGB', key, 32),
      name: uniqueName('Nirmaan Tech Park L4 fit-out', key),
      clientName: 'Nirmaan Tech Park Private Limited',
      originalValue: '1200000000',
    }),
    201,
    'create project',
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(created.id);
  const running = await moveTo(admin, created, 'in_progress');
  return options.state === 'handed_over' ? handOver(tenant, running) : running;
}

/**
 * Move an in-progress project to handed over. RPT-D-22's documented fix is "allow `handed_over` only through
 * `issueHandover`", so once it is closed the handover is recorded first, and the project is read again: the record may
 * already have moved it (the state route is then not offered, or would refuse), so the state route is posted only if the
 * project still reads `in_progress`. The project returned is the one read.
 */
export async function handOver(tenant: Tenant, project: ProjectWire): Promise<ProjectWire> {
  const admin = asApi(userOf(tenant, 'admin'));
  if (isOpen('RPT-D-22')) return moveTo(admin, project, 'handed_over');
  await handOverRecord(admin, project.id);
  const read = expectStatus(await admin.get<ProjectWire>(`${PROJECTS}/${project.id}`), 200, 'read the project after its handover');
  return read.state === 'in_progress' ? moveTo(admin, read, 'handed_over') : read;
}

// ------------------------------------------------------------ role answers --

/**
 * Assert a role-refusal row. While N-01 and RPT-B-1 are BOTH open, `today` (the exact answer today); as soon as either is
 * closed, `shared` (what every fix shares: 403 FORBIDDEN and nothing written). `page` is given where a page was read, so a
 * spent sign-in throttle never reads as the symptom or the fix.
 */
export async function roleBug(page: Page | null, today: () => Promise<void>, shared: () => Promise<void>): Promise<void> {
  if (page === null) await expectApiNotThrottled();
  else await expectNotThrottled(page);
  const both = isOpen('N-01') && isOpen('RPT-B-1');
  await bug(['N-01', 'RPT-B-1'], { symptom: both ? today : shared, fixed: shared });
}

/**
 * A page and a GET read by a login without the module (N-01, brief rule 27). Today both answer: `drawn` asserts what the
 * page shows and `body` what the GET returns. The fix draws the module-off refusal first (the not-found state or a refusal
 * alert, exactly one), then none of the content (`hidden`), and the GET answers 403 FORBIDDEN.
 */
export async function roleRead(
  page: Page,
  res: ApiResponse,
  today: { drawn: () => Promise<void>; body: (body: unknown) => void },
  hidden: readonly string[],
): Promise<void> {
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      today.body(res.body);
      await today.drawn();
    },
    fixed: async () => {
      await expectPageRefused(page, 'zero-role', hidden);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    },
  });
}

// ---------------------------------------------------------------- handover --

interface ItemWire {
  readonly id: string;
  readonly roomLabel: string;
  readonly kind: string;
  readonly description: string;
  readonly severity: string;
  readonly status: string;
  readonly beforePhotoUrl: string;
  readonly afterPhotoUrl: string;
  readonly assignedTo: string;
  readonly rectifiedAt: string | null;
  readonly notes: string;
}

export interface HandoverWire {
  readonly items: ItemWire[];
  readonly record: { id: string; totalItems: number; rectifiedItems: number; openMinor: number; notes: string; issuedAt: string } | null;
  readonly blocking: number;
}

interface NewItem {
  readonly kind?: 'snag' | 'defect' | 'incomplete';
  readonly severity: 'minor' | 'major' | 'critical';
  readonly description: string;
  readonly roomLabel?: string;
  readonly assignedTo?: string;
  readonly beforePhotoUrl?: string;
}

export async function raiseItem(as: Api, projectId: string, item: NewItem): Promise<string> {
  const made = expectStatus(await as.post<{ id: string }>(`${HANDOVER(projectId)}/items`, { kind: 'snag', ...item }), 201, `raise ${item.description}`);
  return made.id;
}

export async function rectifyItem(as: Api, itemId: string, afterPhotoUrl: string, notes?: string): Promise<void> {
  expectStatus(await as.post(RECTIFY(itemId), { afterPhotoUrl, ...(notes === undefined ? {} : { notes }) }), 200, `rectify ${itemId}`);
}

async function handOverRecord(as: Api, projectId: string, notes?: string): Promise<void> {
  expectStatus(await as.post(`${HANDOVER(projectId)}/issue`, notes === undefined ? {} : { notes }), 201, 'hand over');
}

export async function readHandover(as: Api, projectId: string): Promise<HandoverWire> {
  return expectStatus(await as.get<HandoverWire>(HANDOVER(projectId)), 200, 'read handover');
}

const ITEM_COLUMNS = `id::text AS id, room_label, kind, description, severity, status, before_photo_url, after_photo_url, assigned_to,
  rectified_at::text AS rectified_at, rectified_at IS NOT NULL AS has_rectified_at, notes, raised_by::text AS raised_by, verified_by::text AS verified_by`;

export async function itemRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT ${ITEM_COLUMNS} FROM projects.handover_items WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id`,
    [t.id, projectId],
  );
}

export async function itemRow(t: Tenant, itemId: string): Promise<Row> {
  return db.one(`SELECT ${ITEM_COLUMNS} FROM projects.handover_items WHERE tenant_id = $1 AND id = $2`, [t.id, itemId]);
}

export async function itemCount(t: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.handover_items WHERE tenant_id = $1 AND project_id = $2`, [t.id, projectId]));
}

export async function recordRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, total_items, rectified_items, open_minor, notes, issued_by::text AS issued_by, issued_at::text AS issued_at
       FROM projects.handover_records WHERE tenant_id = $1 AND project_id = $2`,
    [t.id, projectId],
  );
}

export async function projectState(t: Tenant, projectId: string): Promise<string> {
  return String(await db.value(`SELECT state FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [t.id, projectId]));
}

// ----------------------------------------------------------------- warranty --

export interface ClaimWire {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly reportedOn: string;
  readonly respondBy: string | null;
  readonly assignedTo: string;
  readonly status: string;
  readonly resolutionNotes: string;
  readonly resolutionEvidenceUrl: string;
  readonly closedAt: string | null;
  readonly overdue: boolean;
}

interface NewClaim {
  readonly title: string;
  readonly description?: string;
  readonly category?: string;
  readonly reportedOn?: string;
  readonly respondBy?: string | null;
  readonly assignedTo?: string;
}

export async function raiseClaim(as: Api, projectId: string, claim: NewClaim): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(WARRANTY(projectId), claim), 201, `raise claim ${claim.title}`).id;
}

export async function readClaims(as: Api, projectId: string): Promise<ClaimWire[]> {
  return expectStatus(await as.get<{ items: ClaimWire[] }>(WARRANTY(projectId)), 200, 'read claims').items;
}

const CLAIM_COLUMNS = `id::text AS id, title, description, category, reported_on::text AS reported_on, respond_by::text AS respond_by,
  assigned_to, status, resolution_notes, resolution_evidence_url, closed_at IS NOT NULL AS closed, raised_by::text AS raised_by`;

export async function claimRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(`SELECT ${CLAIM_COLUMNS} FROM projects.warranty_cases WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id`, [t.id, projectId]);
}

export async function claimRow(t: Tenant, id: string): Promise<Row> {
  return db.one(`SELECT ${CLAIM_COLUMNS} FROM projects.warranty_cases WHERE tenant_id = $1 AND id = $2`, [t.id, id]);
}

export async function claimCount(t: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.warranty_cases WHERE tenant_id = $1 AND project_id = $2`, [t.id, projectId]));
}

/** The UTC and India calendar days now, both read from the database's clock. */
export async function serverDays(): Promise<{ utc: string; ist: string }> {
  const row = await db.one(
    `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist`,
  );
  return { utc: String(row['utc']), ist: String(row['ist']) };
}

// --------------------------------------------------------------- timesheets --

export interface TimesheetWire {
  readonly entries: Array<{ id: string; principalId: string; principalEmail: string; workDate: string; minutes: number; duration: string; stage: string; description: string; additionalService: boolean }>;
  readonly byPerson: Array<{ principalId: string; principalEmail: string; minutes: number; duration: string; additionalMinutes: number; additionalDuration: string }>;
  readonly totalMinutes: number;
  readonly totalDuration: string;
}

export async function bookTime(
  as: Api,
  projectId: string,
  entry: { workDate: string; minutes: number; stage?: string; description?: string; additionalService?: boolean },
): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(TIMESHEETS(projectId), entry), 201, 'book time').id;
}

export async function readTimesheets(as: Api, projectId: string): Promise<TimesheetWire> {
  return expectStatus(await as.get<TimesheetWire>(TIMESHEETS(projectId)), 200, 'read timesheets');
}

export async function timeRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, principal_id::text AS principal_id, work_date::text AS work_date, minutes, stage, description, additional_service
       FROM projects.design_timesheets WHERE tenant_id = $1 AND project_id = $2 ORDER BY work_date, created_at, id`,
    [t.id, projectId],
  );
}

export async function timeCount(t: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.design_timesheets WHERE tenant_id = $1 AND project_id = $2`, [t.id, projectId]));
}

// ----------------------------------------------------------- client actions --

export async function addSelection(
  as: Api,
  projectId: string,
  s: { itemName: string; roomLabel?: string; decisionDeadline?: string; unitPricePaise?: string; quantity?: number; leadTimeWeeks?: number },
): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(SELECTIONS(projectId), s), 201, `add selection ${s.itemName}`).id;
}

export async function decideSelectionApi(as: Api, selectionId: string, decision: 'approved' | 'rejected' | 'alternative_requested', note?: string): Promise<void> {
  expectStatus(await as.post(`${DB}/selections/${selectionId}/decide`, { decision, ...(note === undefined ? {} : { note }) }), 200, `decide selection ${selectionId}`);
}

export async function addDeliverable(as: Api, projectId: string, d: { name: string; stage?: string }): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(`${DB}/deliverables/projects/${projectId}`, d), 201, `add deliverable ${d.name}`).id;
}

export async function submitDeliverable(as: Api, id: string): Promise<void> {
  expectStatus(await as.post(`${DB}/deliverables/${id}/submit`), 200, `issue deliverable ${id} for review`);
}

/** A brief with its first version issued (the client has been shown it). Returns the brief's id. */
/** A draft brief: its rooms and statements may still be added (an issued one is frozen, RPT-D-27). */
export async function draftBrief(as: Api, projectId: string, scopeSummary: string): Promise<string> {
  const brief = expectStatus(
    await as.put<{ id: string }>(`${DB}/brief/projects/${projectId}`, { ...(await briefRead(projectId)), scopeSummary, targetCompletionDate: '2026-03-31' }),
    200,
    'save brief',
  );
  return brief.id;
}

export async function issueBrief(as: Api, projectId: string, scopeSummary: string): Promise<string> {
  const id = await draftBrief(as, projectId, scopeSummary);
  expectStatus(await as.post(`${DB}/brief/${id}/status`, { status: 'issued' }), 200, 'issue brief');
  return id;
}

interface VariationRef {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly version: number;
}

/** A variation sent to the client: raised, then submitted (waiting for the client). */
export async function waitingVariation(as: Api, projectId: string, v: { number: string; title: string; costImpact: string }): Promise<VariationRef> {
  const path = `${PROJECTS}/${projectId}/change-orders`;
  const raised = expectStatus(await as.post<VariationRef>(path, { projectId, ...v }), 201, `raise ${v.number}`);
  const sent = expectStatus(await as.post<VariationRef>(`${path}/${raised.id}/submit`, { expectedVersion: raised.version }), 200, `send ${v.number}`);
  await pastReview(raised.id);
  return sent;
}

export interface WaitingWire {
  readonly items: Array<{ kind: string; id: string; title: string; detail: string; dueOn: string | null }>;
  readonly recorded: Array<{ id: string; subjectKind: string; subjectId: string; decision: string; channel: string; saidBy: string; note: string; decidedOn: string }>;
}

export async function readClientActions(as: Api, projectId: string): Promise<WaitingWire> {
  return expectStatus(await as.get<WaitingWire>(CLIENT_ACTIONS(projectId)), 200, 'read client actions');
}

export async function decisionRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, subject_kind, subject_id::text AS subject_id, decision, channel, said_by, note, decided_on::text AS decided_on,
            recorded_by::text AS recorded_by
       FROM projects.client_decisions WHERE tenant_id = $1 AND project_id = $2 ORDER BY recorded_at, id`,
    [t.id, projectId],
  );
}

/** Every decision recorded about one subject, in any project of the tenant. */
export async function decisionsAbout(t: Tenant, subjectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, project_id::text AS project_id, decision FROM projects.client_decisions WHERE tenant_id = $1 AND subject_id = $2`,
    [t.id, subjectId],
  );
}

export async function selectionRow(t: Tenant, id: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, project_id::text AS project_id, status, is_frozen, decision_note, unit_price_paise::text AS unit_price_paise
       FROM projects.room_selections WHERE tenant_id = $1 AND id = $2`,
    [t.id, id],
  );
}

export async function deliverableRow(t: Tenant, id: string): Promise<Row> {
  return db.one(`SELECT status, version_label, revision_count FROM projects.design_deliverables WHERE tenant_id = $1 AND id = $2`, [t.id, id]);
}

export async function reviewRows(t: Tenant, deliverableId: string): Promise<Row[]> {
  return db.many(
    `SELECT reviewer_kind, decision, version_label, feedback FROM projects.design_reviews WHERE tenant_id = $1 AND deliverable_id = $2 ORDER BY reviewed_at, id`,
    [t.id, deliverableId],
  );
}

// ---------------------------------------------------------------- drawings --

export interface DrawingWire {
  readonly id: string;
  readonly projectId: string;
  readonly drawingNo: string;
  readonly title: string;
  readonly category: string;
  readonly revision: string;
  readonly status: string;
  readonly documentId: string | null;
  readonly uploadedBy: string;
}

export async function issueDrawing(
  as: Api,
  projectId: string,
  d: { drawingNo: string; title: string; revision: string; category?: string; documentId?: string },
): Promise<DrawingWire> {
  return expectStatus(await as.post<DrawingWire>(DRAWINGS(projectId), { projectId, ...d }), 201, `issue ${d.drawingNo} ${d.revision}`);
}

export async function drawingRows(t: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, drawing_no, title, category, revision, status, document_id::text AS document_id, uploaded_by::text AS uploaded_by
       FROM projects.gfc_drawings WHERE tenant_id = $1 AND project_id = $2 ORDER BY drawing_no, revision`,
    [t.id, projectId],
  );
}

export async function drawingCount(t: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.gfc_drawings WHERE tenant_id = $1 AND project_id = $2`, [t.id, projectId]));
}

// ----------------------------------------------------------------- the page --

export const h1 = (page: Page): Locator => page.locator('main header.pgh h1.pt');

/** The breadcrumb labels: the project's code, then the sidebar section. */
export async function crumbLabels(page: Page): Promise<string[]> {
  return (await page.locator('main header.pgh nav.pgh-c a').allTextContents()).map((s) => s.trim());
}

/** A section card by the start of its heading (the heading may carry a count after a dash). */
export function sectionOf(page: Page, title: string): Locator {
  const wanted = new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  return page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasText: wanted }) });
}

/** The first form of a section (the page-level forms are one per section). */
export function formOf(page: Page, title: string): Locator {
  return sectionOf(page, title).locator('form').first();
}

/** A control of a form by its `name`. */
export function input(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The table rows of a section whose text contains `text`. */
export function rowsOf(page: Page, title: string, text?: string): Locator {
  const rows = sectionOf(page, title).locator('tbody tr');
  return text === undefined ? rows : rows.filter({ hasText: text });
}

/** A cell of a row by its position. */
export function cell(row: Locator, index: number): Locator {
  return row.locator('td').nth(index);
}

/** A form whose submit button is hydrated. */
export async function hydrated(form: Locator, label: string): Promise<Locator> {
  const button = form.getByRole('button', { name: label, exact: true });
  await expect(button).toBeVisible();
  await formHydrated(button);
  return form;
}

/**
 * Open a project tab on a wide window and wait for its heading. A tab is the page at `/projects/{id}/{segment}`; the
 * heading is the tab's `h1`.
 */
export async function openTab(page: Page, projectId: string, segment: string, title: string): Promise<void> {
  await wide(page);
  await open(page, `/projects/${projectId}/${segment}`);
  await expect(h1(page)).toHaveText(title);
}

/**
 * Press a submit button and wait for the server action's POST to answer. By default it then waits for the button to be
 * itself again, because React resets an uncontrolled form in the commit that ends the pending label (a field filled
 * earlier is wiped). A form the page replaces on success (Mark it fixed, Hand it over, a claim's last status) has no
 * button to wait for: `settles: false`.
 */
export async function press(page: Page, form: Locator, label: string, options: { settles?: boolean } = {}): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await form.getByRole('button', { name: label, exact: true }).click();
  await answered;
  if (options.settles === false) return;
  await expect(form.getByRole('button', { name: label, exact: true })).toBeEnabled();
}

/** Next's own page for an uncaught server error. */
const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

export async function expectCrash(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/**
 * CF-PRJ-09's fix: a write on a handed-over project is refused "in the banner's words"
 * (`services/projects/src/application/project-guard.ts` `ProjectReadOnly`): CONFLICT, and the sentence exactly.
 */
export function readOnlyMessage(projectCode: string): string {
  return `${projectCode} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`;
}

export async function expectReadOnlyRefusal(form: Locator, projectCode: string): Promise<void> {
  const escaped = readOnlyMessage(projectCode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(refusalOf(form)).toHaveText(new RegExp(`^${escaped} \\(CONFLICT, request [^)]+\\)$`));
}

/** CF-PRJ-09's fix on a design-build form: the banner's sentence (CF-RG-82 made the routers answer it as itself). */
export async function expectReadOnlyFix(form: Locator, projectCode: string): Promise<void> {
  await expectReadOnlyRefusal(form, projectCode);
}

/** India's calendar day of a stored timestamp (`handover_items.rectified_at`, `handover_records.issued_at`). */
export async function istDayOf(t: Tenant, table: 'handover_items' | 'handover_records', column: 'rectified_at' | 'issued_at', id: string): Promise<string> {
  const row = await db.one(`SELECT to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d FROM projects.${table} WHERE tenant_id = $1 AND id = $2`, [t.id, id]);
  return String(row['d']);
}

/**
 * A stamp the screen prints: today the raw `timestamptz` text, to the microsecond, in UTC (`'CF-RG-83'`); the fix prints
 * India's calendar day.
 */
export async function expectStamp(page: Page, where: Locator, raw: string, istDay: string): Promise<void> {
  await bugOnPage(page, 'CF-RG-83', {
    symptom: async () => {
      await expect(where).toHaveText(raw);
    },
    fixed: async () => {
      await expect(where).toHaveText(istDay);
    },
  });
}

/**
 * A refusal for the record's state ("already rectified", "already handed over", "critical items still open"): CF-RG-85
 * answers it 400 VALIDATION_FAILED where the contract's CONFLICT is 409. The sentence is the same either way.
 */
export async function expectStateRefusal(page: Page, form: Locator, message: string): Promise<void> {
  await bugOnPage(page, 'CF-RG-85', {
    symptom: async () => {
      await expectServerRefusal(form, message, 'VALIDATION_FAILED');
    },
    fixed: async () => {
      await expectServerRefusal(form, message, 'CONFLICT');
    },
  });
}

/**
 * Double-click a submit button on a form whose POSTs are held for 1.5 s and wait until the page has settled. Returns how
 * many server-action POSTs the browser sent and what each answered (the action's response text carries the form state it
 * returned, so a refused second POST can be read even when its form has gone). One is expected, because the pending form
 * disables its button, but the browser may send two, so the caller asserts the settled outcome for each count (brief rule 22).
 */
export async function doubleClick(page: Page, form: Locator, label: string): Promise<{ posts: number; answers: string[] }> {
  const posts = actionPosts(page);
  const answers: string[] = [];
  // every action POST is held 1.5 s (so a pending form can be double-clicked), and its answer read on the way back: the
  // browser keeps no body for a streamed action response, so the test reads it here and hands the page the same bytes
  const hold = async (route: import('@playwright/test').Route): Promise<void> => {
    if (route.request().method() !== 'POST' || route.request().headers()['next-action'] === undefined) {
      await route.continue();
      return;
    }
    await new Promise((r) => setTimeout(r, 1_500));
    const response = await route.fetch();
    const text = await response.text();
    answers.push(text);
    // `route.fetch()` has already decoded the body: its encoding and length no longer describe it
    const headers = { ...response.headers() };
    delete headers['content-encoding'];
    delete headers['content-length'];
    await route.fulfill({ status: response.status(), headers, body: text });
  };
  // ONE matcher, kept: `unroute` removes a route by the identity of the matcher it was given, so a second arrow function of the
  // same text removed nothing, the hold stayed on the page, and every later action POST (the Recent note a record page posts on
  // load, CF-RG-10) was held 1.5 s and was still being fetched when the test ended
  const onlyThisApp = (url: URL): boolean => url.port === new URL(page.url()).port;
  await page.route(onlyThisApp, hold);
  try {
    const button = form.getByRole('button', { name: label, exact: true });
    const first = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
    await button.dblclick();
    await first;
    // a second POST would be on its way within the hold: 1.8 s without a new one means none is (an absence window)
    let before: number;
    do {
      before = posts.count();
      await new Promise((r) => setTimeout(r, 1_800));
    } while (posts.count() !== before);
    expect([1, 2], `a double click sent ${String(posts.count())} POSTs`).toContain(posts.count());
    await expect.poll(() => answers.length, { message: 'every POST was answered' }).toBe(posts.count());
    return { posts: posts.count(), answers };
  } finally {
    await page.unroute(onlyThisApp, hold);
  }
}
