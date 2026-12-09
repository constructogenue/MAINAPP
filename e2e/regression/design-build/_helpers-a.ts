import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectStatus, type Api } from '../support/api';
import { briefRead, db, type Row } from '../support/db';
import { elementHydrated, formHydrated } from '../support/hydration';
import { isoDate, uniqueCode, uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { portalLogin, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import {
  ERROR_PAGE,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  asApi,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  open,
  principalId,
  testAddress,
  userOf,
} from '../orders/_helpers';
import { actionPosts, expectOwnRefusal, expectServerRefusal, padTo, successOf } from '../stock/_helpers';

/**
 * Module-local helpers for T-DB-001 to T-DB-130 (part A of the design-build tabs): module gating, Brief, Design
 * deliverables, Selections and their alternatives. Another implementer writes T-DB-131 onwards in this folder
 * (`_helpers-b.ts`, `b-*.spec.ts`); a third part follows.
 *
 * **Plan deviations written once, here.**
 *
 * - **"A fresh tenant has all eleven optional modules off."** `provisionTenant` switches every optional module ON at the
 *   end (`support/tenants.ts` `enableAllModules`), so a tenant of this module's own that must start with none on gets
 *   them switched off after provisioning (`switchAllOff`: eleven `PUT /api/v1/settings/modules/:key`). The eleven keys
 *   are read from `GET /api/v1/settings/modules`, and a test asserts they are the plan's eleven.
 * - **Tenants.** A module is a tenant-wide switch, so a test that switches one off takes a tenant of its own
 *   (`freshTenant`): T-DB-001 to 006, 063 and 105. The pooled `design-build` tenant is shared with the other parts, runs in
 *   parallel and is never switched. Every other test makes a project of its own (`makeProject`: a unique code and name,
 *   the plan's `RGB-01` and "Nirmaan Tech Park L4 fit-out" are the base text) and finds exactly that project's rows;
 *   every DB read filters on the tenant and the project, brief, deliverable or selection id.
 * - **Setup roles.** Projects, briefs, rooms, deliverables and selections are made by `admin`. No route in this area
 *   checks a role (N-01, RPT-B-1), but the fixed branch of the zero-role rows would refuse a role without
 *   `design_build`, so no setup goes through a role those fixes could refuse.
 * - **Rate limit.** Every API call, setup and assertion alike, goes through `asApi` (a browser address and the server key
 *   of the running test, `orders/_helpers.ts`). `a-design-build.api.spec.ts` carries the probe that proves the bucket.
 * - **Pagers.** These lists are unpaged ("whole-list read"), so the pager reads `All <n> rooms` (`Pager` with no `pages`,
 *   `packages/design-system/src/list.tsx:154`), and one item takes the singular (`All 1 version`). The plan's "1–n of n"
 *   is read that way.
 * - **Dates.** A date a screen compares with today (a deliverable's due date, a selection's decision deadline, a brief's
 *   target dates) is planted 35 to 160 days after the day the run starts (`DAYS`, from `isoDate`), so no run day puts it
 *   across a boundary or makes it overdue; expected strings are built from the same constants. Dates that only have to be
 *   late are literals in the past (2025 and January 2026, milestones). A brief prints `acknowledgedAt` as stored text.
 * - **Refusals** are drawn `<message> (<CODE>, request <id>)`; the design-build routes answer `requestId` "unknown" when
 *   the request carries no id header (CF-RG-48), so the id is matched with `[^)]+` and never pinned.
 * - **The Decision selects** (design review, selection decision, alternative decision) are always chosen
 *   explicitly in a test that is not about them, never read from the pre-selected default (CF-PRJ-23's fix opens them on
 *   "Choose…"), so a pass row survives that fix.
 * - **Crash page.** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2: CF-PRJ-12 is asserted
 *   by it.
 */

export { actionPosts, asApi, expectApiNotThrottled, expectCrashPage, expectNotThrottled, expectOwnRefusal, expectServerRefusal, open, padTo, principalId, successOf, testAddress, userOf };

export const DBP = '/api/v1/design-build';

/** Days from the run's start for every date a screen compares with today. */
export const DAYS = {
  start: isoDate(40),
  finish: isoDate(160),
  due: isoDate(40),
  dueLater: isoDate(45),
  dueEarlier: isoDate(35),
  deadline: isoDate(40),
} as const;

/** The eleven optional modules, in the order the plan names them. */
export const MODULE_KEYS = [
  'design_brief',
  'design_deliverables',
  'room_selections',
  'commercial_agreement',
  'procurement_plan',
  'joinery_packages',
  'delivery_milestones',
  'handover',
  'warranty',
  'design_timesheets',
  'client_actions',
] as const;

/**
 * A role refusal that N-01 (module grants enforced by the sidebar only) and RPT-B-1 (no route checks an action) each
 * introduce. While BOTH are open the answer is today's, exactly (`today`). As soon as EITHER closes, only what every fix
 * shares is asserted (`refused`: the exact status and code of the refusal and that nothing was written): the wording of
 * the refusal waits for the fix, and one ID's fix is never derived from the other's (brief rule 24).
 */
export async function roleBug(today: () => Promise<void>, refused: () => Promise<void>): Promise<void> {
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      if (isOpen('N-01') && isOpen('RPT-B-1')) await today();
      else await refused();
    },
    fixed: refused,
  });
}

/**
 * A page or read a role without the module still gets: N-01 alone (module grants enforced by the sidebar only). RPT-B-1
 * covers mutating routes only (brief rule 24), so reads are not tied to it.
 */
export async function roleReadBug(today: () => Promise<void>, refused: () => Promise<void>): Promise<void> {
  await bug('N-01', { symptom: today, fixed: refused });
}

// ------------------------------------------------------------ tenants --

/** A tenant that is the test's own, with modules switched on or off as the test needs (eleven PUTs). */
export async function setModules(admin: Api, enabled: boolean, keys: readonly string[] = MODULE_KEYS): Promise<void> {
  for (const key of keys) expectStatus(await admin.put(`/api/v1/settings/modules/${key}`, { enabled }), 200, `switch ${key} ${enabled ? 'on' : 'off'}`);
}

export async function switchAllOff(admin: Api): Promise<void> {
  const listed = expectStatus(await admin.get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
  expect(listed.items.map((m) => m.key).sort(), 'the catalogue holds the plan\'s eleven optional modules').toEqual([...MODULE_KEYS].sort());
  await setModules(admin, false);
}

export async function moduleStates(admin: Api): Promise<Record<string, boolean>> {
  const listed = expectStatus(await admin.get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
  return Object.fromEntries(listed.items.map((m) => [m.key, m.enabled]));
}

// ------------------------------------------------------------ projects --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly handedOverOn: string | null;
}

interface ProjectWire {
  readonly id: string;
  readonly state: string;
  readonly moves: string[];
  readonly handedOverOn: string | null;
}

/**
 * A project of the test's own: the plan's `RGB-01`, in progress (or handed over through the state route, as RPT-D-22
 * has it: that project carries no handover record). `suffix` tells two projects of one test apart.
 */
export async function makeProject(tenant: Tenant, testId: string, options: { suffix?: string; state?: 'in_progress' | 'handed_over' } = {}): Promise<ProjectRef> {
  const admin = asApi(userOf(tenant, 'admin'));
  const key = `${testId}${options.suffix ?? ''}`;
  const code = uniqueCode('RGB', key, 32);
  const name = uniqueName('Nirmaan Tech Park L4 fit-out', key);
  const project = expectStatus(
    await admin.post<ProjectWire>('/api/v1/projects', { code, name, clientName: 'Nirmaan Infra Private Limited', originalValue: '1200000000' }),
    201,
    `create project ${code}`,
  );
  const moved = await moveProject(admin, project, code, options.state === 'handed_over' ? ['won', 'in_progress', 'handed_over'] : ['won', 'in_progress']);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(project.id);
  return { id: project.id, code, name, handedOverOn: moved.handedOverOn };
}

async function moveProject(admin: Api, start: ProjectWire, code: string, path: readonly string[]): Promise<ProjectWire> {
  let project = start;
  for (const to of path) {
    if (to === 'handed_over' && !project.moves.includes('handed_over')) {
      // the move to handed over is the handover (RPT-D-22): should the route stop offering it, the handover is issued
      // through Handover instead (the module is on in the pool), which moves the project with its record
      expectStatus(await admin.post(`${DBP}/handover/projects/${project.id}/issue`, {}), 201, `issue the handover of ${code}`);
      project = expectStatus(await admin.get<ProjectWire>(`/api/v1/projects/${project.id}`), 200, `read ${code}`);
      if (project.state === 'handed_over') continue;
    }
    if (!project.moves.includes(to)) throw new Error(`${code} cannot move to ${to}: it is ${project.state}, moves ${project.moves.join(',')}`);
    project = expectStatus(await admin.post<ProjectWire>(`/api/v1/projects/${project.id}/state`, { state: to }), 200, `move ${code} to ${to}`);
  }
  return project;
}

/** Hand a project over, the way RPT-D-22 allows today (and the way its fix will, see `moveProject`). */
export async function handOver(tenant: Tenant, project: ProjectRef): Promise<ProjectRef> {
  const admin = asApi(userOf(tenant, 'admin'));
  const now = expectStatus(await admin.get<ProjectWire>(`/api/v1/projects/${project.id}`), 200, `read ${project.code}`);
  const moved = await moveProject(admin, now, project.code, ['handed_over']);
  return { ...project, handedOverOn: moved.handedOverOn };
}

// -------------------------------------------------------------- the brief --

export interface BriefWire {
  readonly id: string;
  readonly projectId: string;
  readonly version: number;
  readonly status: string;
  readonly engagementType: string;
  readonly scopeSummary: string;
  readonly budgetMinPaise: string | null;
  readonly budgetMaxPaise: string | null;
  readonly targetStartDate: string | null;
  readonly targetCompletionDate: string | null;
  readonly approvalAuthority: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
  readonly rooms: Array<{ id: string; roomName: string; areaSqft: number | null; headcount: number | null; purpose: string; requirements: string; position: number }>;
  readonly statements: Array<{ id: string; kind: string; body: string; position: number }>;
}

/** The plan's first brief, as the API takes it. */
export const BRIEF_V1 = {
  engagementType: 'Turnkey design and build',
  approvalAuthority: 'Mr. Anand Rao, Director – Admin',
  scopeSummary: 'Ground-floor reception, 40-seat open office, two cabins and a pantry',
  budgetMinPaise: '250000000',
  budgetMaxPaise: '320000000',
  targetStartDate: DAYS.start,
  targetCompletionDate: DAYS.finish,
} as const;

export const briefPath = (projectId: string): string => `${DBP}/brief/projects/${projectId}`;

export async function putBrief(as: Api, projectId: string, body: Record<string, unknown> = BRIEF_V1): Promise<BriefWire> {
  // the brief as it stands names itself, unless the caller names an older one on purpose (CF-RG-86)
  return expectStatus(await as.put<BriefWire>(briefPath(projectId), { ...(await briefRead(projectId)), ...body }), 200, `save the brief of ${projectId}`);
}

export async function setBriefStatus(as: Api, briefId: string, status: 'issued' | 'acknowledged'): Promise<BriefWire> {
  return expectStatus(await as.post<BriefWire>(`${DBP}/brief/${briefId}/status`, { status }), 200, `record brief ${briefId} as ${status}`);
}

export async function listBriefs(as: Api, projectId: string): Promise<BriefWire[]> {
  return expectStatus(await as.get<{ items: BriefWire[] }>(briefPath(projectId)), 200, `list the briefs of ${projectId}`).items;
}

/** A brief at a state: `draft` or `issued` (version 1 of the project, the plan's text). Acknowledged is `acknowledgeBrief`. */
export async function briefAt(as: Api, projectId: string, status: 'draft' | 'issued', body: Record<string, unknown> = BRIEF_V1): Promise<BriefWire> {
  const brief = await putBrief(as, projectId, body);
  return status === 'draft' ? brief : setBriefStatus(as, brief.id, 'issued');
}

/**
 * A brief acknowledged by "the client" (RPT-D-27): only the client acknowledges, from the portal, so a login of a client
 * linked to the project does it through the client portal's own route (`POST /api/v1/portal/client/projects/:p/brief/:b/acknowledge`),
 * and the row's `acknowledged_by` is that client. `portalLogin` is the shared support helper and files its invite under the
 * runner's own address, not this test's; the acknowledgement itself is made from the test's address.
 */
export async function acknowledgeBrief(tenant: Tenant, projectId: string, briefId: string): Promise<void> {
  const client = await portalLogin(tenant, 'client', projectId, `Anand Rao ${uniqueCode('C', briefId, 12)}`);
  expectStatus(
    await asApi(client.email).post(`/api/v1/portal/client/projects/${projectId}/brief/${briefId}/acknowledge`, {}),
    200,
    `the client acknowledges brief ${briefId}`,
  );
}

export async function addRoomApi(as: Api, briefId: string, room: { roomName: string; areaSqft?: number; headcount?: number; purpose?: string; requirements?: string; position?: number }): Promise<string> {
  return expectStatus(await as.put<{ id: string }>(`${DBP}/brief/${briefId}/rooms`, room), 201, `save room ${room.roomName}`).id;
}

export async function addStatementApi(as: Api, briefId: string, kind: 'decision_maker' | 'client_supplied' | 'assumption' | 'exclusion', body: string): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(`${DBP}/brief/${briefId}/statements`, { kind, body }), 201, `add statement ${body}`).id;
}

export async function briefRows(tenant: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, version, status, engagement_type, scope_summary, budget_min_paise::text AS budget_min_paise,
            budget_max_paise::text AS budget_max_paise, target_start_date::text AS target_start_date,
            target_completion_date::text AS target_completion_date, approval_authority,
            acknowledged_at::text AS acknowledged_at, acknowledged_by::text AS acknowledged_by, created_by::text AS created_by
       FROM projects.client_briefs WHERE tenant_id = $1 AND project_id = $2 ORDER BY version`,
    [tenant.id, projectId],
  );
}

export async function roomRows(tenant: Tenant, briefId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, room_name, area_sqft, headcount, purpose, requirements, position
       FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 ORDER BY position, room_name`,
    [tenant.id, briefId],
  );
}

export async function statementRows(tenant: Tenant, briefId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, kind, body, position FROM projects.brief_statements WHERE tenant_id = $1 AND brief_id = $2 ORDER BY kind, position, body`,
    [tenant.id, briefId],
  );
}

// ----------------------------------------------------------- deliverables --

export interface DeliverableWire {
  readonly id: string;
  readonly name: string;
  readonly stage: string;
  readonly status: string;
  readonly versionLabel: string;
  readonly revisionCount: number;
  readonly includedRevisionsLimit: number | null;
  readonly beyondIncludedRevisions: boolean;
  readonly dueDate: string | null;
  readonly reviews: Array<{ id: string; decision: string; reviewerKind: string; feedback: string; versionLabel: string }>;
}

export const deliverablesPath = (projectId: string): string => `${DBP}/deliverables/projects/${projectId}`;

export const D1 = { name: 'Ground floor layout – GFC', stage: 'GFC', dueDate: DAYS.due, includedRevisionsLimit: 2, notes: 'Per clause 7.2 of the agreement' } as const;

export async function addDeliverableApi(as: Api, projectId: string, d: { name: string; stage?: string; dueDate?: string | null; includedRevisionsLimit?: number | null; notes?: string } = D1): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(deliverablesPath(projectId), d), 201, `add deliverable ${d.name}`).id;
}

export async function submitDeliverableApi(as: Api, id: string): Promise<void> {
  expectStatus(await as.post(`${DBP}/deliverables/${id}/submit`, {}), 200, `issue deliverable ${id}`);
}

export async function reviewDeliverableApi(as: Api, id: string, decision: 'approved' | 'revision_requested' | 'rejected', feedback = ''): Promise<void> {
  expectStatus(await as.post(`${DBP}/deliverables/${id}/review`, { decision, feedback }), 200, `review deliverable ${id}`);
}

export async function listDeliverables(as: Api, projectId: string): Promise<DeliverableWire[]> {
  return expectStatus(await as.get<{ items: DeliverableWire[] }>(deliverablesPath(projectId)), 200, `list the deliverables of ${projectId}`).items;
}

/** A deliverable at a state: draft, or issued for review (`submitted`). */
export async function deliverableAt(as: Api, projectId: string, state: 'draft' | 'submitted', d: { name: string; stage?: string; dueDate?: string | null; includedRevisionsLimit?: number | null; notes?: string } = D1): Promise<string> {
  const id = await addDeliverableApi(as, projectId, d);
  if (state === 'submitted') await submitDeliverableApi(as, id);
  return id;
}

export async function deliverableRow(tenant: Tenant, id: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, project_id::text AS project_id, name, stage, status, version_label, revision_count, included_revisions_limit,
            beyond_included_revisions, due_date::text AS due_date, notes, approved_at::text AS approved_at, approved_by::text AS approved_by,
            created_by::text AS created_by
       FROM projects.design_deliverables WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
}

export async function deliverableRowsOf(tenant: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, name, status, revision_count, included_revisions_limit FROM projects.design_deliverables
      WHERE tenant_id = $1 AND project_id = $2 ORDER BY name`,
    [tenant.id, projectId],
  );
}

export async function reviewRows(tenant: Tenant, deliverableId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, decision, reviewer_kind, reviewer_id::text AS reviewer_id, feedback, version_label
       FROM projects.design_reviews WHERE tenant_id = $1 AND deliverable_id = $2 ORDER BY reviewed_at, id`,
    [tenant.id, deliverableId],
  );
}

// ------------------------------------------------------------- selections --

export interface SelectionWire {
  readonly id: string;
  readonly itemName: string;
  readonly roomLabel: string;
  readonly modelSku: string;
  readonly unitPricePaise: string | null;
  readonly quantity: number | null;
  readonly leadTimeWeeks: number | null;
  readonly status: string;
  readonly isFrozen: boolean;
  readonly substitutions: Array<{ id: string; status: string; proposedSpec: string; priceDeltaPaise: string; leadTimeDeltaDays: number }>;
}

export const selectionsPath = (projectId: string): string => `${DBP}/selections/projects/${projectId}`;

/** The plan's S1: "Task chair, mesh back", ₹18,750 × 14, 14 weeks. */
export const S1 = {
  roomLabel: 'Open office',
  itemName: 'Task chair, mesh back',
  modelSku: 'Featherlite Optima',
  finish: 'Black mesh',
  unitPricePaise: '1875000',
  quantity: 14,
  leadTimeWeeks: 14,
  decisionDeadline: DAYS.deadline,
} as const;
/** The plan's S2: "Pendant light, brass", ₹6,400. */
export const S2 = { roomLabel: 'Reception', itemName: 'Pendant light, brass', modelSku: 'Brasswerk Halo', finish: 'Brushed brass', unitPricePaise: '640000', quantity: 6, leadTimeWeeks: 6 } as const;

export async function addSelectionApi(as: Api, projectId: string, s: Record<string, unknown> = S1): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(selectionsPath(projectId), s), 201, `propose ${String(s['itemName'])}`).id;
}

export async function decideSelectionApi(as: Api, id: string, decision: 'approved' | 'rejected' | 'alternative_requested', note = ''): Promise<void> {
  expectStatus(await as.post(`${DBP}/selections/${id}/decide`, { decision, note }), 200, `decide selection ${id}`);
}

export async function proposeSubstitutionApi(
  as: Api,
  selectionId: string,
  s: { proposedSpec: string; reason?: string; priceDeltaPaise?: string; leadTimeDeltaDays?: number },
): Promise<string> {
  return expectStatus(await as.post<{ id: string }>(`${DBP}/selections/${selectionId}/substitutions`, s), 201, `propose ${s.proposedSpec}`).id;
}

export async function decideSubstitutionApi(
  as: Api,
  id: string,
  approve: boolean,
): Promise<{ applied: boolean; newUnitPricePaise: string | null; variationNumber: string | null }> {
  return expectStatus(
    await as.post<{ applied: boolean; newUnitPricePaise: string | null; variationNumber: string | null }>(`${DBP}/substitutions/${id}/decide`, { approve }),
    200,
    `decide alternative ${id}`,
  );
}

/** The plan's optima-plus alternative: "+ ₹2,500.00, 7 days later". */
export const OPTIMA_PLUS = { proposedSpec: 'Featherlite Optima Plus', reason: 'Optima discontinued by the maker', priceDeltaPaise: '250000', leadTimeDeltaDays: 7 } as const;

/** A selection approved (frozen), as admin. */
export async function approvedSelection(as: Api, projectId: string, s: Record<string, unknown> = S1): Promise<string> {
  const id = await addSelectionApi(as, projectId, s);
  await decideSelectionApi(as, id, 'approved', 'Signed at the 28 Sep review');
  return id;
}

export async function listSelections(as: Api, projectId: string): Promise<SelectionWire[]> {
  return expectStatus(await as.get<{ items: SelectionWire[] }>(selectionsPath(projectId)), 200, `list the selections of ${projectId}`).items;
}

export async function selectionRow(tenant: Tenant, id: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, project_id::text AS project_id, room_label, item_name, model_sku, finish, unit_price_paise::text AS unit_price_paise, quantity,
            lead_time_weeks, decision_deadline::text AS decision_deadline, status, is_frozen, decision_note, decided_at::text AS decided_at,
            decided_by::text AS decided_by
       FROM projects.room_selections WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
}

export async function selectionRowsOf(tenant: Tenant, projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, item_name, status, unit_price_paise::text AS unit_price_paise FROM projects.room_selections
      WHERE tenant_id = $1 AND project_id = $2 ORDER BY room_label, item_name`,
    [tenant.id, projectId],
  );
}

export async function substitutionRows(tenant: Tenant, selectionId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, original_spec, proposed_spec, reason, price_delta_paise::text AS price_delta_paise, lead_time_delta_days, status,
            decided_by::text AS decided_by, decided_at::text AS decided_at
       FROM projects.selection_substitutions WHERE tenant_id = $1 AND selection_id = $2 ORDER BY proposed_at, id`,
    [tenant.id, selectionId],
  );
}

// ---------------------------------------------------------------- the page --

export const pathOf = (projectId: string, tab: string): string => `/projects/${projectId}/${tab}`;

/** A card on the page by its `h2.ct` text (the title, without the `.sub` beside it). */
export function sectionOf(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`) }) });
}

/** The page's h1 (its title). */
export function h1(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** A form's field by its `name`: every per-row form repeats the same ids (CF-PRJ-28), so ids are never used. */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The form of a `Form` component inside a scope, hydrated. */
export async function formIn(scope: Locator, button: string): Promise<Locator> {
  const form = scope.locator('form').filter({ has: scope.page().getByRole('button', { name: button, exact: true }) });
  await expect(form).toHaveCount(1);
  await formHydrated(form.getByRole('button', { name: button, exact: true }));
  return form;
}

/** A bare `<form>` button (no idempotency key, no pending state): hydrated once React owns the element. */
export async function bareButton(scope: Locator, name: string): Promise<Locator> {
  const button = scope.getByRole('button', { name, exact: true });
  await expect(button).toHaveCount(1);
  await elementHydrated(button);
  return button;
}

/** Press a submit button and wait for the server action's POST to answer (a bare form too). */
export async function press(page: Page, button: Locator, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

/** Wait until a submitted form shows its answer: a success note, a refusal alert, or Next's error page. */
export async function answered(page: Page, form: Locator): Promise<void> {
  await expect(form.locator('.notice').or(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).first()).toBeVisible();
}

/** Every element id inside a scope, repeated ones included (CF-PRJ-28 is about the per-row forms, so its scope is the table's rows). */
export async function idsIn(scope: Locator): Promise<string[]> {
  return scope.locator('[id]').evaluateAll((els) => els.map((e) => e.id));
}

/** A table's body rows. */
export function rowsOf(scope: Locator): Locator {
  return scope.locator('tbody tr');
}

/** The cells of a table row as rendered text (a line break reads as a space), trimmed. */
export async function cellsOf(row: Locator): Promise<string[]> {
  await expect(row.locator('td').first()).toBeVisible();
  return (await row.locator('td').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
}

/** The pager line of a card (`All 3 rooms`). */
export function pagerOf(scope: Locator): Locator {
  return scope.locator('.pager .count');
}

/** The dead-API page of the web app: the unreachable state, no empty panel, no form. */
export async function expectUnreachableState(page: Page): Promise<void> {
  await expect(page.getByText(UNREACHABLE_TITLE)).toBeVisible();
  await expect(page.getByText(UNREACHABLE_BODY, { exact: false })).toBeVisible();
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
  await expect(page.locator('main form')).toHaveCount(0);
}

// ------------------------------------------------------ shared assertions --

/**
 * A success confirmation of a design-build form that is never drawn: the message lives in the form's own state
 * (`useActionState`), and the success changes what the page draws in the form's place (a first brief moves its form to
 * another section; a decided row swaps its form for the next one; a decided alternative leaves the waiting table), so the
 * form unmounts and the message with it. The CF-RG-23 mechanism on screens CF-RG-23 does not list. Called after the
 * new state is on screen, so "not drawn" is read from the settled page. Page-wide in `main`, because a fix may draw it
 * outside the form.
 */
export const CONFIRM_UNMOUNTS = 'CF-RG-23';

export async function expectConfirmation(page: Page, text: string): Promise<void> {
  const shown = page.locator('main').getByText(text, { exact: true });
  await expectNotThrottled(page);
  await bug(CONFIRM_UNMOUNTS, {
    symptom: async () => {
      await expect(shown).toHaveCount(0);
    },
    fixed: async () => {
      await expect(shown).toHaveCount(1);
    },
  });
}

/** The acknowledged-at stamp a brief draws, which is the API's stored text verbatim (`brief/page.tsx`: `{current.acknowledgedAt}`). */
export const ACK_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}(?::\d{2})?$/;
export const ACK_DATE = 'CF-RG-83';

/**
 * Where a brief draws when the client acknowledged it. Today it is the raw stored timestamp (`2026-10-26 07:33:12.5+00`),
 * a machine format in the database session's zone (UTC), not a business day in Asia/Kolkata. `wire` is what the API
 * answered, so the symptom compares the page with the exact value it was given (after the `prefix` the page writes before
 * it). The fixed branch is the drawn text exactly `prefix` plus `istDay`, the stamp's India calendar day.
 */
export async function expectAckStamp(drawn: Locator, wire: string, istDay: string, prefix = ''): Promise<void> {
  await expectNotThrottled(drawn.page());
  await bug(ACK_DATE, {
    symptom: async () => {
      expect(wire).toMatch(ACK_STAMP);
      await expect(drawn).toHaveText(`${prefix}${wire}`);
    },
    fixed: async () => {
      await expect(drawn).toHaveText(`${prefix}${istDay}`);
    },
  });
}

/** The stamp's India calendar day, read from the stored timestamp. */
export async function istDayOf(table: 'client_briefs', id: string, tenant: Tenant): Promise<string> {
  return String(
    await db.value(`SELECT to_char(acknowledged_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') FROM projects.${table} WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]),
  );
}

/** What the browser sent on a double click, kept in the report: a test never assumes whether it was one POST or two (brief rule 22). */
export function notePosts(count: number): void {
  test.info().annotations.push({ type: 'posts', description: `${String(count)} server-action POST(s) on the double click` });
}

/**
 * An error body of the design-build routers: `{ code, message, requestId }`, the 400 VALIDATION_FAILED and the 409 CONFLICT
 * bodies alike. Today a VALIDATION_FAILED carries no `details` (CF-RG-80).
 */
export interface Refused {
  readonly code?: string;
  readonly message?: string;
  readonly details?: ReadonlyArray<{ path: string; reason: string }>;
}

/**
 * A malformed body refused by a design-build router (CF-RG-80). Today: 400 VALIDATION_FAILED with a sentence the handler
 * chose (or the first issue's message) and no `details`. Fixed: 400 VALIDATION_FAILED with `details` naming `path`
 * (the contract's documented shape, `packages/contracts/src/errors.ts`); the message is not pinned.
 */
export async function expectContractRefusal(res: { status: number; body: Refused }, message: string, path: string): Promise<void> {
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body.message).toBe(message);
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(res.body.details?.map((d) => d.path)).toEqual([path]);
    },
  });
}

const refusalPattern = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(([A-Z_]+), request [^)]+\\)$`);

/**
 * A write refused for the record's state (a brief already acknowledged, a deliverable already out for review, an
 * alternative already decided). The exact sentence is asserted whatever the code; the code is CF-RG-85's: 400
 * VALIDATION_FAILED today, 409 CONFLICT once the routers answer a state as a conflict.
 */
export async function expectStateRefusal(form: Locator, message: string): Promise<void> {
  const title = form.locator('.notice.bad strong.t');
  await expect(title).toHaveText(refusalPattern(message));
  const code = ((await title.textContent()) ?? '').match(/\(([A-Z_]+), request/)?.[1];
  await expectNotThrottled(form.page());
  await bug('CF-RG-85', {
    symptom: async () => {
      expect(code).toBe('VALIDATION_FAILED');
    },
    fixed: async () => {
      expect(code).toBe('CONFLICT');
    },
  });
}

/** The same refusal read from an API answer: the sentence exactly, the status and code per CF-RG-85. */
export async function expectStateApi(res: { status: number; body: Refused }, message: string): Promise<void> {
  await expectApiNotThrottled();
  expect(res.body.message).toBe(message);
  await bug('CF-RG-85', {
    symptom: async () => {
      expect([res.status, res.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    },
    fixed: async () => {
      expect([res.status, res.body.code]).toEqual([409, 'CONFLICT']);
    },
  });
}

/**
 * Hold the SECOND server-action POST the page sends until the test calls `release()`, and let the first go straight
 * through, so a double click's two writes are ordered by a condition and not by a clock: the test waits for the first answer
 * to be drawn, reads the first write's state, then releases the second. `release()` is safe to call whether or not a second
 * POST was ever sent. `count()` is the number of action POSTs the page started, and `settled()` waits until every one of
 * them has been answered. A double click's two clicks happen within a few milliseconds, long before the first answer can
 * come back, so a second POST is always started before the first answer is drawn.
 */
export async function holdSecondAction(page: Page): Promise<{ count: () => number; release: () => void; settled: () => Promise<void> }> {
  let seen = 0;
  let finished = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const isAction = (r: { method: () => string; headers: () => Record<string, string> }): boolean => r.method() === 'POST' && r.headers()['next-action'] !== undefined;
  page.on('requestfinished', (r) => {
    if (isAction(r)) finished += 1;
  });
  page.on('requestfailed', (r) => {
    if (isAction(r)) finished += 1;
  });
  const port = new URL(page.url()).port;
  await page.route(
    (url) => url.port === port,
    async (route) => {
      if (isAction(route.request())) {
        seen += 1;
        if (seen === 2) await opened;
      }
      await route.continue();
    },
  );
  return {
    count: () => seen,
    release: () => open(),
    settled: async () => {
      await expect.poll(() => seen > 0 && finished === seen, { message: 'every action POST has been answered' }).toBe(true);
    },
  };
}

/**
 * Double-click a submit button with the second POST (if the browser sends one) held until `afterFirst` has run: that waits for
 * the first answer to be drawn and reads the first write. Then the second is released (in a `finally`, so a failed read never
 * leaves it held), every POST is awaited, and the number of POSTs the page sent is kept in the report.
 *
 * Observed (2026-11-04, review mode): every double click below sent exactly ONE POST (T-DB-019, 027, 035, 042, 062, 077, 094,
 * 104, 116, 126), because `Form` disables its button while the action is pending (`design-system/src/form.tsx:109`) and the
 * second click lands on a disabled button. So the two-POST branches in those tests are not reachable today; they are kept, and
 * the `[1, 2]` checks stay, for the day a form stops disabling its button. The count is read from this helper everywhere.
 */
export async function doubleClickOrdered<T>(page: Page, button: Locator, afterFirst: () => Promise<T>): Promise<{ sent: number; first: T }> {
  const held = await holdSecondAction(page);
  await button.dblclick();
  let first: T;
  try {
    first = await afterFirst();
  } finally {
    held.release();
  }
  await held.settled();
  notePosts(held.count());
  return { sent: held.count(), first };
}
