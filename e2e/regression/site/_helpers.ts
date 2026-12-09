import { expect, type Locator, type Page } from '@playwright/test';
import { expectStatus, type Api } from '../support/api';
import { db, type Row } from '../support/db';
import { pageHydrated } from '../support/hydration';
import { todayIST } from '../support/ids';
import { isOpen } from '../support/known-bugs';
import { provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { expectPageRefused } from '../vendors/_helpers';
import {
  PO,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  asApi,
  chip,
  chips,
  chooseFilter,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  goesTo,
  kebabItem,
  makeBoq,
  makeProject,
  open,
  principalId,
  section,
  testAddress,
  userOf,
} from '../orders/_helpers';
import {
  actionPosts,
  bugOnPage,
  bypassRequired,
  expectFieldRefused,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  holdActions,
  nm,
  padTo,
  refusalOf,
  submit,
  successOf,
  wide,
} from '../stock/_helpers';

/**
 * Module-local helpers for T-SITE: daily reports (`/site-reports`, Project › Site), site issues, imprest and joint
 * measurements (`/site-controls`) and the site survey (Project › Recce).
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** `/site-reports` draws the whole tenant's figures (the stats, the sub line, the day card of the newest
 *   report, the Daily reports badge in the menu, the Site filter's options, the project chooser). A test that asserts
 *   one of those, or needs an empty tenant, takes a `freshTenant` and uses the plan's literal codes (`HNJ-01`,
 *   `KHR-02`). Every other test runs on its spec's own tenant (`siteTenant`, provisioned once per worker), makes a
 *   project of its own with a unique code (`makeProject`) and finds exactly that project's rows.
 * - **Setup roles.** Projects and BOQ lines are made by `admin`; reports and issues by `site`; imprest is requested
 *   by `site`, sanctioned by `finance` and reconciled by `site` (the plan's roles for each screen). No route checks a
 *   role today (RPT-B-1), but the fixed branch would, so no setup goes through a role the plan's fixed branch refuses.
 * - **Paging.** The three project-level lists (Project › Site's issues and reports, the ledger and the sheet, the
 *   recce list) are cursor-paged at the fixed `PAGE_SIZE` of 50 and ignore a URL `limit`, so the plan's "15 rows"
 *   never page. The paging tests make 51. `/site-reports` pages by `limit` (12, 25, 50, 100) and prints
 *   `Total <n> reports · <per page> per page · <from>–<to>`; the plan's "1–25 of 30" is read that way.
 * - **Dates.** A planted date is either a literal in the past (the plan's September 2026 days) or relative to
 *   `todayIST()`. "Today" is the IST business day.
 * - **Refusals** are drawn as `<message> (<CODE>, request <id>)`; the siteops routes answer `requestId` "unknown"
 *   when the request carries no id header, so the id is matched with `[^)]+` and never pinned (CF-RG-48).
 * - **Timeouts.** No test raises its own timeout (the default is 60 s). Measured on the list run: T-SITE-077, the largest bulk
 *   test (102 API writes and a page), took 12.5 s and T-SITE-030 (30 writes) 11.8 s; the slowest tests of all, T-SITE-001
 *   (30.8 s) and 034 (29.5 s), provision a tenant of their own, and `freshTenant` extends its test's timeout by the
 *   provisioning ceiling itself. The `beforeAll` of each spec carries `PROVISION`, that ceiling (`PROVISION_WAIT_MS` in
 *   `support/tenants.ts`), because provisioning waits that long in the worst case; two specs provision two tenants there
 *   (`daily-reports-list.spec.ts`: the shared one and the seeded list tenant; `site.api.spec.ts`: T and the victim U), so
 *   theirs is `PROVISION * 2`.
 * - **Crash page.** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2: CF-PRJ-12 is
 *   asserted by it.
 */

export {
  PO,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  chip,
  chips,
  chooseFilter,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  goesTo,
  holdActions,
  kebabItem,
  makeBoq,
  makeProject,
  nm,
  open,
  padTo,
  principalId,
  refusalOf,
  section,
  submit,
  successOf,
  testAddress,
  userOf,
  wide,
};

export const SITEOPS = '/api/v1/siteops';

/** A spec's own tenant, provisioned once per worker. */
export function siteTenant(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`site ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

// ------------------------------------------------------------- builders --

/** A project on site with a literal code, for a tenant of the test's own (the plan's `HNJ-01`, `KHR-02`). */
export async function literalProject(tenant: Tenant, code: string, name: string, client = 'Anuvaad Biosciences Pvt Ltd'): Promise<{ id: string; code: string; name: string }> {
  const admin = asApi(userOf(tenant, 'admin'));
  const made = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: client, originalValue: '1200000000' }),
    201,
    `create project ${code}`,
  );
  for (const state of ['won', 'in_progress']) expectStatus(await admin.post(`/api/v1/projects/${made.id}/state`, { state }), 200, `move ${code} to ${state}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  return { id: made.id, code, name };
}

export interface ManpowerRow {
  readonly floor: string;
  readonly trade: string;
  readonly headCount: number;
}

/** The plan's `dpr`: `createDailyReport`, as the role given. */
export async function dpr(as: Api, projectId: string, reportDate: string, rows: readonly ManpowerRow[] = [], notes?: string): Promise<{ id: string; headCount: number | null }> {
  return expectStatus(
    await as.post<{ id: string; headCount: number | null }>(`${SITEOPS}/daily-reports`, {
      projectId,
      reportDate,
      ...(notes === undefined ? {} : { notes }),
      ...(rows.length === 0 ? {} : { manpower: rows }),
    }),
    201,
    `file the report for ${reportDate}`,
  );
}

export const GROUND_CARPENTER: ManpowerRow = { floor: 'Ground', trade: 'Carpenter', headCount: 9 };
export const FIRST_ELECTRICIAN: ManpowerRow = { floor: 'First', trade: 'Electrician', headCount: 14 };

export type Severity = 'minor' | 'major' | 'blocking';

/** The plan's `iss`: `raiseSiteIssue`. */
export async function iss(as: Api, projectId: string, title: string, severity: Severity = 'minor'): Promise<string> {
  const made = expectStatus(await as.post<{ id: string }>(`${SITEOPS}/issues`, { projectId, title, severity }), 201, `raise issue ${title}`);
  return made.id;
}

export interface ImprestWire {
  readonly id: string;
  readonly purpose: string;
  readonly amountRequested: string;
  readonly amountSanctioned: string | null;
  readonly amountReconciled: string | null;
  readonly status: string;
  readonly version: number;
}

export type ImprestState = 'requested' | 'sanctioned' | 'reconciled';

/**
 * The plan's `imp`: an imprest walked to a state. Requested by site, decided by finance, reconciled by site. Amounts
 * are paise: ₹40,000.00 asked, ₹35,000.00 sanctioned, ₹34,450.50 reconciled, unless given.
 */
export async function imp(
  tenant: Tenant,
  projectId: string,
  state: ImprestState,
  o: { purpose?: string; requested?: string; sanctioned?: string; reconciled?: string; requester?: Role } = {},
): Promise<ImprestWire> {
  const requester = asApi(userOf(tenant, o.requester ?? 'site'));
  let current = expectStatus(
    await requester.post<ImprestWire>(`${SITEOPS}/imprest`, { projectId, purpose: o.purpose ?? 'Labour advance, false-ceiling crew, week 39', amountRequested: o.requested ?? '4000000' }),
    201,
    'request imprest',
  );
  if (state === 'requested') return current;
  const finance = asApi(userOf(tenant, 'finance'));
  current = expectStatus(
    await finance.post<ImprestWire>(`${SITEOPS}/imprest/${current.id}/sanction`, { amountSanctioned: o.sanctioned ?? '3500000', expectedVersion: current.version }),
    200,
    'sanction imprest',
  );
  if (state === 'sanctioned') return current;
  return expectStatus(
    await requester.post<ImprestWire>(`${SITEOPS}/imprest/${current.id}/reconcile`, { amountReconciled: o.reconciled ?? '3445050', expectedVersion: current.version }),
    200,
    'reconcile imprest',
  );
}

export interface MeasureOptions {
  readonly description?: string;
  readonly whole?: number;
  readonly millionths?: number;
  readonly uom?: string;
  readonly signedByClient?: string;
  readonly measuredOn?: string;
  readonly location?: string;
  readonly boqItemId?: string;
}

/** `recordMeasurement`: 245.375 sqm of "Gypsum false ceiling, grid", signed by the client's PMC, unless given. */
export async function measure(as: Api, projectId: string, o: MeasureOptions = {}): Promise<{ id: string }> {
  return expectStatus(
    await as.post<{ id: string }>(`${SITEOPS}/measurements`, {
      projectId,
      description: o.description ?? 'Gypsum false ceiling, grid',
      quantityWhole: o.whole ?? 245,
      quantityMillionths: o.millionths ?? 375000,
      uom: o.uom ?? 'sqm',
      signedByClient: o.signedByClient ?? 'Mr. R. Deshpande (client PMC)',
      measuredOn: o.measuredOn ?? '2026-09-26',
      ...(o.location === undefined ? {} : { location: o.location }),
      ...(o.boqItemId === undefined ? {} : { boqItemId: o.boqItemId }),
    }),
    201,
    'record a measurement',
  );
}

/** `createRecce`: a survey, as the role given. */
export async function survey(as: Api, projectId: string, recceOn: string, extra: Record<string, unknown> = {}): Promise<{ id: string; status: string }> {
  return expectStatus(await as.post<{ id: string; status: string }>(`${SITEOPS}/recces`, { projectId, recceOn, ...extra }), 201, `record the survey of ${recceOn}`);
}

// ------------------------------------------------------------------- DB --

export interface ReportDb {
  readonly id: string;
  readonly day: string;
  readonly submitted: boolean;
  readonly notes: string;
  readonly createdBy: string;
}

export async function reportsOf(tenant: Tenant, projectId: string): Promise<ReportDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, report_date::text AS day, submitted, notes, created_by
       FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2 ORDER BY report_date, id`,
    [tenant.id, projectId],
  );
  return rows.map((r: Row) => ({ id: String(r['id']), day: String(r['day']), submitted: r['submitted'] === true, notes: String(r['notes']), createdBy: String(r['created_by']) }));
}

/** The manpower rows of a report as `[floor, trade, head count]`, in a fixed order. */
export async function manpowerOf(tenant: Tenant, reportId: string): Promise<Array<[string, string, number]>> {
  const rows = await db.many(
    `SELECT floor, trade, head_count FROM siteops.daily_manpower WHERE tenant_id = $1 AND daily_report_id = $2 ORDER BY floor, trade`,
    [tenant.id, reportId],
  );
  return rows.map((r: Row) => [String(r['floor']), String(r['trade']), Number(r['head_count'])]);
}

export interface IssueDb {
  readonly id: string;
  readonly title: string;
  readonly severity: string;
  readonly raisedOn: string;
  readonly resolvedOn: string | null;
  readonly resolution: string;
  readonly raisedBy: string;
  readonly resolvedBy: string | null;
}

export async function issuesOf(tenant: Tenant, projectId: string): Promise<IssueDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, title, severity, raised_on::text AS raised_on, resolved_on::text AS resolved_on, resolution, raised_by, resolved_by
       FROM siteops.site_issues WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id`,
    [tenant.id, projectId],
  );
  return rows.map((r: Row) => ({
    id: String(r['id']),
    title: String(r['title']),
    severity: String(r['severity']),
    raisedOn: String(r['raised_on']),
    resolvedOn: r['resolved_on'] === null ? null : String(r['resolved_on']),
    resolution: String(r['resolution']),
    raisedBy: String(r['raised_by']),
    resolvedBy: r['resolved_by'] === null ? null : String(r['resolved_by']),
  }));
}

export interface ImprestDb {
  readonly id: string;
  readonly purpose: string;
  readonly requested: string;
  readonly sanctioned: string | null;
  readonly reconciled: string | null;
  readonly status: string;
  readonly requestedBy: string;
  readonly sanctionedBy: string | null;
  readonly reconciledBy: string | null;
  readonly version: number;
}

const nullable = (v: unknown): string | null => (v === null ? null : String(v));

export async function imprestsOf(tenant: Tenant, projectId: string): Promise<ImprestDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, purpose, amount_requested::text AS requested, amount_sanctioned::text AS sanctioned, amount_reconciled::text AS reconciled,
            status, requested_by::text AS requested_by, sanctioned_by::text AS sanctioned_by, reconciled_by::text AS reconciled_by, version
       FROM siteops.imprest_requests WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id`,
    [tenant.id, projectId],
  );
  return rows.map((r: Row) => ({
    id: String(r['id']),
    purpose: String(r['purpose']),
    requested: String(r['requested']),
    sanctioned: nullable(r['sanctioned']),
    reconciled: nullable(r['reconciled']),
    status: String(r['status']),
    requestedBy: String(r['requested_by']),
    sanctionedBy: nullable(r['sanctioned_by']),
    reconciledBy: nullable(r['reconciled_by']),
    version: Number(r['version']),
  }));
}

export async function imprestRow(tenant: Tenant, id: string): Promise<ImprestDb> {
  const r = await db.one(
    `SELECT id::text AS id, purpose, amount_requested::text AS requested, amount_sanctioned::text AS sanctioned, amount_reconciled::text AS reconciled,
            status, requested_by::text AS requested_by, sanctioned_by::text AS sanctioned_by, reconciled_by::text AS reconciled_by, version
       FROM siteops.imprest_requests WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  return {
    id: String(r['id']),
    purpose: String(r['purpose']),
    requested: String(r['requested']),
    sanctioned: nullable(r['sanctioned']),
    reconciled: nullable(r['reconciled']),
    status: String(r['status']),
    requestedBy: String(r['requested_by']),
    sanctionedBy: nullable(r['sanctioned_by']),
    reconciledBy: nullable(r['reconciled_by']),
    version: Number(r['version']),
  };
}

export interface MeasurementDb {
  readonly id: string;
  readonly boqItemId: string | null;
  readonly description: string;
  readonly location: string;
  readonly micros: string;
  readonly uom: string;
  readonly signedByClient: string;
  readonly signedBySite: string;
  readonly measuredOn: string;
}

export async function measurementsOf(tenant: Tenant, projectId: string): Promise<MeasurementDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, boq_item_id::text AS boq_item_id, description, location, measured_micros::text AS micros, uom, signed_by_client,
            signed_by_site::text AS signed_by_site, measured_on::text AS measured_on
       FROM siteops.measurement_records WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id`,
    [tenant.id, projectId],
  );
  return rows.map((r: Row) => ({
    id: String(r['id']),
    boqItemId: nullable(r['boq_item_id']),
    description: String(r['description']),
    location: String(r['location']),
    micros: String(r['micros']),
    uom: String(r['uom']),
    signedByClient: String(r['signed_by_client']),
    signedBySite: String(r['signed_by_site']),
    measuredOn: String(r['measured_on']),
  }));
}

export interface RecceDb {
  readonly id: string;
  readonly recceOn: string;
  readonly conductedBy: string;
  readonly clientPresent: boolean;
  readonly bua: string | null;
  readonly carpet: string | null;
  readonly height: string | null;
  readonly floorNumber: string;
  readonly numFloors: number;
  readonly condition: string;
  readonly handoverOn: string | null;
  readonly challenges: string;
  readonly observations: string;
  readonly status: string;
}

export async function reccesOf(tenant: Tenant, projectId: string): Promise<RecceDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, recce_on::text AS recce_on, conducted_by::text AS conducted_by, client_present, bua_micros::text AS bua,
            carpet_micros::text AS carpet, floor_height_micros::text AS height, floor_number, num_floors, site_condition,
            handover_on::text AS handover_on, key_challenges, observations, status
       FROM siteops.site_recces WHERE tenant_id = $1 AND project_id = $2 ORDER BY recce_on, id`,
    [tenant.id, projectId],
  );
  return rows.map((r: Row) => ({
    id: String(r['id']),
    recceOn: String(r['recce_on']),
    conductedBy: String(r['conducted_by']),
    clientPresent: r['client_present'] === true,
    bua: nullable(r['bua']),
    carpet: nullable(r['carpet']),
    height: nullable(r['height']),
    floorNumber: String(r['floor_number']),
    numFloors: Number(r['num_floors']),
    condition: String(r['site_condition']),
    handoverOn: nullable(r['handover_on']),
    challenges: String(r['key_challenges']),
    observations: String(r['observations']),
    status: String(r['status']),
  }));
}

/** Every siteops row a tenant holds on one project: a refusal across tenants must leave all of it as it was. */
export async function siteopsFingerprint(tenant: Tenant, projectId: string): Promise<string> {
  const parts = [
    await reportsOf(tenant, projectId),
    await issuesOf(tenant, projectId),
    await imprestsOf(tenant, projectId),
    await measurementsOf(tenant, projectId),
    await reccesOf(tenant, projectId),
  ];
  return JSON.stringify(parts);
}

// ------------------------------------------------------- IST day helpers --

export { todayIST };

// ----------------------------------------------------------- the pages --

export const REPORTS = '/site-reports';
export const siteOf = (projectId: string): string => `/projects/${projectId}/site`;
export const controlsOf = (projectId: string): string => `/site-controls?projectId=${projectId}`;
export const recceOf = (projectId: string): string => `/projects/${projectId}/recce`;

/** The form on the page that holds a button of that name. */
export function formWith(page: Page, button: string): Locator {
  return page.locator('main form').filter({ has: page.getByRole('button', { name: button, exact: true }) });
}

/** The page's title (`h1.pt`; on a list page it is the views menu's opener). */
export const h1 = (page: Page): Locator => page.locator('main header.pgh h1.pt');

/** The sub line under the title. */
export const subLine = (page: Page): Locator => page.locator('main header.pgh p.ps');

/** The crumb links of the header. */
export const crumbLinks = (page: Page): Locator => page.locator('main header.pgh nav.pgh-c a');

/** One stat tile by its label. */
export function stat(page: Page, label: string): Locator {
  return page.locator('main .stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

/**
 * The current week as the Site tab reads it: Monday to Sunday, in India (`mondayOf` in `apps/web/lib/week.ts`, pinned by its own
 * unit test), from today's day in India. Worked out here by plain calendar arithmetic, so it is a second reading of the week.
 */
export function currentWeek(): { monday: string; sunday: string; days: string[] } {
  const start = new Date(`${todayIST()}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });
  return { monday: days[0] ?? '', sunday: days[6] ?? '', days };
}

/**
 * What the "This week" section of the Site tab prints, tile by tile: the week it names, the days reported of seven with the
 * days still to file, the person-days with the trades they come from (a week with none has no note), and whether the week can
 * be issued.
 */
export async function expectThisWeek(
  page: Page,
  week: { monday: string; sunday: string; days: string[] },
  filed: { days: string[]; personDays: number; byTrade: string | null },
): Promise<void> {
  // the heading holds its sub-line (the week's dates, asserted below), so it starts with its title
  const section = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^This week/ }) });
  await expect(section).toHaveCount(1);
  await expect(section.locator('.sub')).toHaveText(`${week.monday} – ${week.sunday}`);
  const missing = week.days.filter((d) => !filed.days.includes(d));
  const reported = stat(page, 'Reported days');
  await expect(reported.locator('.v')).toHaveText(`${String(filed.days.length)} of 7`);
  await expect(reported.locator('.n')).toHaveText(missing.length === 0 ? 'Every day this week is reported.' : `Still to file: ${missing.join(', ')}`);
  const persons = stat(page, 'Person-days this week');
  await expect(persons.locator('.v')).toHaveText(String(filed.personDays));
  if (filed.byTrade === null) await expect(persons.locator('.n')).toHaveCount(0);
  else await expect(persons.locator('.n')).toHaveText(filed.byTrade);
  const issuable = stat(page, 'Issuable');
  await expect(issuable.locator('.v')).toHaveText(missing.length === 0 ? 'Yes' : 'Not yet');
  if (missing.length === 0) await expect(issuable.locator('.n')).toHaveCount(0);
  else await expect(issuable.locator('.n')).toHaveText('Blocked until every day in the week is filed.');
}

/** The daily-reports list (`/site-reports`). */
export const reportTable = (page: Page): Locator => page.locator('main table.lv-t');

/** The rows of the daily-reports list, as `[day link text, site, on site, status]`. */
export async function reportRows(page: Page): Promise<string[][]> {
  await expect(reportTable(page).or(page.locator('main .empty'))).toBeVisible();
  return reportTable(page)
    .locator('tbody tr')
    .evaluateAll((rows) =>
      rows.map((r) => {
        const cells = Array.from(r.querySelectorAll('td:not(.check):not(.row-kebab)'));
        return [
          (cells[0]?.querySelector('.row-id')?.textContent ?? cells[0]?.firstChild?.textContent ?? '').trim(),
          (cells[1]?.textContent ?? '').trim(),
          (cells[2]?.textContent ?? '').trim(),
          (cells[3]?.textContent ?? '').trim(),
        ];
      }),
    );
}

/** The list's pager line (`Total 30 reports · 25 per page · 1–25`), the per-page menu left out. */
export async function pagerLine(page: Page): Promise<string> {
  const count = page.locator('main .pager .count');
  await expect(count).toBeVisible();
  return count.evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.per-pop').forEach((n) => n.remove());
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

/** The simple pager's count line (`Showing 1–50 of 51 issues`, `All 3 reports`) inside a section. */
export async function simplePager(scope: Locator): Promise<string> {
  const count = scope.locator('.pager .count');
  await expect(count).toBeVisible();
  return ((await count.textContent()) ?? '').replace(/\s+/g, ' ').trim();
}

/** The weekday-and-day label the list prints for a date (`Mon, 28 Sep`; the separator and the month's spelling come from the browser's en-IN). */
export function dayLabel(weekday: string, day: number, month: string): RegExp {
  return new RegExp(`^${weekday},? ${String(day)} ${month}`);
}

// -------------------------------------------------- the daily report form --

export interface ReportTyped {
  /** The Project select's option text (`<code> — <name>`); absent on Project › Site, where the project is fixed. */
  project?: string;
  date?: string;
  /** `[floor, trade, count]` per row; blank strings leave a row empty. */
  rows?: ReadonlyArray<readonly [string, string, string]>;
  notes?: string;
}

/** The report form on `/site-reports?new=1`. */
export const newReportForm = (page: Page): Locator => page.locator('#record form');

export async function fillReport(form: Locator, v: ReportTyped): Promise<void> {
  if (v.project !== undefined) await form.locator('#projectId').selectOption({ label: v.project });
  if (v.date !== undefined) await form.locator('#reportDate').fill(v.date);
  const rows = v.rows ?? [];
  const have = await form.locator('input[name="manpowerFloor"]').count();
  for (let n = have; n < rows.length; n += 1) await form.getByRole('button', { name: 'Add a row', exact: true }).click();
  for (const [i, [floor, trade, count]] of rows.entries()) {
    await form.getByLabel(`Row ${String(i + 1)} floor`, { exact: true }).fill(floor);
    await form.getByLabel(`Row ${String(i + 1)} trade`, { exact: true }).fill(trade);
    await form.getByLabel(`Row ${String(i + 1)} count`, { exact: true }).fill(count);
  }
  if (v.notes !== undefined) await form.locator('#notes').fill(v.notes);
}

/** What a report form holds now. */
export async function typedReport(form: Locator): Promise<{ project: string | null; date: string; rows: string[][]; notes: string }> {
  const project = (await form.locator('#projectId').count()) > 0 ? await form.locator('#projectId').inputValue() : null;
  const floors = await form.locator('input[name="manpowerFloor"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  const trades = await form.locator('input[name="manpowerTrade"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  const counts = await form.locator('input[name="manpowerCount"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  return {
    project,
    date: await form.locator('#reportDate').inputValue(),
    rows: floors.map((f, i) => [f, trades[i] ?? '', counts[i] ?? '']),
    notes: await form.locator('#notes').inputValue(),
  };
}

// ---------------------------------------------------- the fixed RPT-B-1 --

/**
 * What a fix answers a role without the grant: 403 FORBIDDEN (`services/host/src/api/require-action.ts` words it "You cannot
 * <what>."). Which sentence a fix of these routes would word is not known, so only the status and the code are asserted.
 */
export function expectForbidden(res: { status: number; body: unknown }): void {
  // what every fix shares is the status and the code; the wording waits for the fix
  expect(res.status).toBe(403);
  expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
}

/** A drawn form shows a FORBIDDEN refusal: `<message> (FORBIDDEN, request <id>)`; the wording waits for the fix. */
export async function expectFormForbidden(form: Locator): Promise<void> {
  await expect(refusalOf(form)).toHaveText(/ \(FORBIDDEN, request [^)]+\)$/);
}

/**
 * Whether a zero-role login's write still goes through exactly as today. Two bugs bear on it, RPT-B-1 (no route checks a
 * role) and N-01 (a module not held is not refused): while BOTH are open the write is accepted; as soon as either is closed
 * the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written.
 */
export const zeroWritesToday = (): boolean => isOpen('RPT-B-1') && isOpen('N-01');

// ------------------------------------------------------ pressing buttons --

/** Press a button and wait for its server action's answer, without waiting for the form to settle (the form may unmount). */
export async function press(page: Page, button: Locator): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await button.click();
  await answered;
}

/** A row of the imprest ledger by its purpose. */
export const ledgerRow = (page: Page, purpose: string): Locator => page.locator('main table.ledger tbody tr').filter({ hasText: purpose });

/** The cell of a ledger row by its column (`Status`, `Requested`, `Sanctioned`, `Reconciled`, `Action`). */
export const ledgerCell = (row: Locator, column: string): Locator => row.locator(`td[data-label="${column}"]`);

/** The purpose the plan uses for site cash. */
export const PURPOSE = 'Labour advance, false-ceiling crew, week 39';

/** A page is ready to be read: the frame is hydrated and nothing is still loading (the content streams in after the frame). */
export async function settled(page: Page): Promise<void> {
  await pageHydrated(page);
  await page.waitForLoadState('networkidle');
}

/**
 * The page of a zero-role login, which holds no module (N-01). While N-01 is open the page is drawn, so `rendered` must be
 * visible; once it is closed the page is exactly the not-found state or a refusal. Returns whether the page was drawn, so
 * that a count of its forms is only read from a page that rendered.
 */
export async function zeroRolePage(page: Page, rendered: Locator): Promise<boolean> {
  await settled(page);
  if (isOpen('N-01')) {
    await expect(rendered).toBeVisible();
    return true;
  }
  await expectPageRefused(page, 'a zero-role login');
  return false;
}

/**
 * A refusal drawn with exactly this message. A caller that knows the code passes it and the whole text is exact
 * (`<message> (<CODE>, request <id>)`); a refusal whose code a fix has yet to choose is matched with the suffix optional.
 */
export async function expectRefusalMessage(form: Locator, message: string, code?: string): Promise<void> {
  const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffix = code === undefined ? '(?: \\([A-Z_]+, request [^)]+\\))?' : ` \\(${code}, request [^)]+\\)`;
  await expect(refusalOf(form)).toHaveText(new RegExp(`^${escaped}${suffix}$`));
}

/**
 * D-01's fix, refused: the form's own refusal, exactly `<label>: use a point for decimals` (T5: the label is the one the form's
 * action names the field by, `packages/money` `parseRupeesToWire` / `parseQuantityToParts`, so the sentence is held whole).
 */
export async function expectDecimalPointRefusal(form: Locator, label: string): Promise<void> {
  await expect(refusalOf(form)).toHaveText(`${label}: use a point for decimals`);
}

/** The plan's words for the fixed refusals this module asserts. */
export const WORDS = {
  futureReport: 'a daily report cannot be for a future day',
} as const;

/** The form on the page that holds a field (stable while the form's own button changes label). */
export function formHaving(page: Page, field: string): Locator {
  return page.locator('main form').filter({ has: page.locator(field) });
}

/** A `<dl class="kv">` value by its exact term (the term may hold regex characters, as "Floor(s)" does). */
export function kvOf(scope: Locator, term: string): Locator {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return scope.locator('dl.kv dt').filter({ hasText: new RegExp(`^${escaped}$`) }).locator('xpath=following-sibling::dd[1]');
}

// ------------------------------------------------------ the day of a write --

/**
 * The time zone the API's database session gets, which is what `CURRENT_DATE` is read in (the mechanism of CF-RG-71).
 *
 * Read from the places a session's zone can be set on the server side: `app_runtime`'s own settings (`pg_roles.rolconfig`),
 * the database's and the pair's (`pg_db_role_setting`), and the server's setting this connection starts from
 * (`pg_settings`, with its `source`). The API's pool is `new pg.Pool({ connectionString, max })`
 * (`services/host/src/from-env.ts:32-41`), with no `options` and no `SET timezone`: a grep of `packages/service-kit` and
 * `services/host/src` for `timezone`, `SET TIME` and `options:` finds only calendar formatting (`Intl`), never a session
 * setting; `set_config` is called for `app.*` keys only. What this cannot see is a zone set by the pooler or by a connection
 * string's `options=-c timezone=...`; the compose file carries neither.
 */
async function apiSessionTimeZone(): Promise<{ role: string[]; database: string[]; server: string; source: string }> {
  const role = await db.many(`SELECT unnest(rolconfig) AS c FROM pg_roles WHERE rolname = 'app_runtime'`);
  const database = await db.many(
    `SELECT unnest(s.setconfig) AS c FROM pg_db_role_setting s
      WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
        AND s.setrole IN (0, (SELECT oid FROM pg_roles WHERE rolname = 'app_runtime'))`,
  );
  const server = await db.one(`SELECT setting, source FROM pg_settings WHERE name = 'TimeZone'`);
  return {
    role: role.map((r) => String(r['c'])).filter((c) => /^timezone=/i.test(c)),
    database: database.map((r) => String(r['c'])).filter((c) => /^timezone=/i.test(c)),
    server: String(server['setting']),
    source: String(server['source']),
  };
}

/** The API's session zone is the server's default, UTC, with nothing set for the role or the database. */
export async function expectApiSessionUtc(): Promise<void> {
  const zone = await apiSessionTimeZone();
  expect({ role: zone.role, database: zone.database, server: zone.server }).toEqual({ role: [], database: [], server: 'UTC' });
  expect(['configuration file', 'default', 'override']).toContain(zone.source);
}

const utcNow = (): string => new Date().toISOString().slice(0, 10);

/**
 * The calendar days a write can have happened on: the day when the window opened and the day when it closed, so a run
 * that crosses midnight (UTC or IST) is still deterministic. Open it before the write, call `done()` after the answer.
 */
export function dayWindow(): { done: () => void; utc: () => string[]; ist: () => string[] } {
  const opened = { utc: utcNow(), ist: todayIST() };
  let closed: { utc: string; ist: string } | null = null;
  return {
    done: () => {
      closed = { utc: utcNow(), ist: todayIST() };
    },
    utc: () => [...new Set([opened.utc, (closed ?? opened).utc])],
    ist: () => [...new Set([opened.ist, (closed ?? opened).ist])],
  };
}
