import { expect, type Locator, type Page } from '@playwright/test';
import { api, expectStatus, type Api } from '../support/api';
import { attachSignedApproval } from '../support/evidence';
import { db, type Row } from '../support/db';
import { RUN } from '../support/env';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled, spentSignInBuckets } from '../support/throttle';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { PROVISION_WAIT_MS, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { pastReview } from '../support/decisions';

/**
 * Module-local helpers for T-CO (`/projects/[projectId]/change-orders`).
 *
 * Every test builds its own project(s) on the pooled tenant, so the page under
 * test holds exactly the variations the test raised: a variation number is
 * unique per project, never per tenant, so the plan's numbers (`VO-01`…) and
 * titles are used as written. Only project codes and names carry the run tag.
 */

export const P1_ORIGINAL = '1200000000'; // ₹1,20,00,000.00
export const VO1 = { number: 'VO-01', title: 'Additional glass partition – MD cabin', costImpact: '47200000' } as const;
export const VO2 = { number: 'VO-02', title: 'Omit carpet tiles – pantry', costImpact: '-8550050' } as const;
export const VO3 = { number: 'VO-03', title: 'False ceiling in lobby', costImpact: '12500000' } as const;
export const VO4 = { number: 'VO-04', title: 'Reception back-panel veneer', costImpact: '3800000' } as const;
export const SIGNATORY = 'Rajesh Iyer, Nirmaan Infra (Admin head)';

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

// ------------------------------------------------------------ projects --

export interface ProjectWire {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly state: string;
  readonly moves: string[];
  readonly originalValue: string | null;
  readonly handedOverOn: string | null;
}

export const PROJECTS = '/api/v1/projects';

/** Move a project along the server's own path until it reaches `to` (read off `moves`, never assumed). */
export async function moveTo(admin: Api, project: ProjectWire, to: string): Promise<ProjectWire> {
  const path: Record<string, readonly string[]> = {
    in_progress: ['won', 'in_progress'],
    handed_over: ['won', 'in_progress', 'handed_over'],
  };
  let current = project;
  for (const step of path[to] ?? [to]) {
    if (current.state === to) break;
    if (!current.moves.includes(step)) continue;
    current = expectStatus(await admin.post<ProjectWire>(`${PROJECTS}/${current.id}/state`, { state: step }), 200, `move ${current.code} to ${step}`);
  }
  if (current.state !== to) throw new Error(`could not move ${project.code} to ${to}: it is ${current.state}, moves ${current.moves.join(',')}`);
  return current;
}

/**
 * A project of this test's own: in progress, with the plan's original value
 * (`1200000000`) unless `original` says otherwise (`null` is PN, no value).
 * `suffix` tells two projects of one test apart (P1, P2).
 */
export async function makeProject(
  tenant: Tenant,
  testId: string,
  options: { original?: string | null; suffix?: string; state?: 'in_progress' | 'handed_over' } = {},
): Promise<ProjectWire> {
  const admin = api(userOf(tenant, 'admin'));
  const key = `${testId}${options.suffix ?? ''}`;
  const code = uniqueCode('RGB', key, 32);
  const original = options.original === undefined ? P1_ORIGINAL : options.original;
  const created = expectStatus(
    await admin.post<ProjectWire>(PROJECTS, {
      code,
      name: uniqueName(`Nirmaan Infra HQ fit-out${options.suffix === undefined ? '' : ` ${options.suffix}`}`, testId),
      clientName: 'Nirmaan Infra Private Limited',
      ...(original === null ? {} : { originalValue: original }),
    }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(created.id);
  return moveTo(admin, created, options.state ?? 'in_progress');
}

export async function handOver(tenant: Tenant, project: ProjectWire): Promise<ProjectWire> {
  return moveTo(api(userOf(tenant, 'admin')), project, 'handed_over');
}

// ------------------------------------------------------- change orders --

export interface ChangeOrderWire {
  readonly id: string;
  readonly projectId: string;
  readonly number: string;
  readonly title: string;
  readonly description: string;
  readonly costImpact: string;
  readonly state: string;
  readonly submittedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly version: number;
}

export interface ChangeOrderList {
  readonly items: ChangeOrderWire[];
  readonly contract: {
    readonly original: string | null;
    readonly current: string | null;
    readonly approvedVariations: number;
    readonly pendingVariations: number;
  };
}

export const coPath = (projectId: string): string => `${PROJECTS}/${projectId}/change-orders`;

export async function raiseCO(
  as: Api,
  projectId: string,
  co: { number: string; title: string; costImpact: string; description?: string },
): Promise<ChangeOrderWire> {
  return expectStatus(await as.post<ChangeOrderWire>(coPath(projectId), { projectId, ...co }), 201, `raise ${co.number}`);
}

/** Sent, and with the client: past the firm's review, which rows about it take through the routes (J-12). */
export async function submitCO(as: Api, co: ChangeOrderWire): Promise<ChangeOrderWire> {
  const sent = expectStatus(
    await as.post<ChangeOrderWire>(`${coPath(co.projectId)}/${co.id}/submit`, { expectedVersion: co.version }),
    200,
    `submit ${co.number}`,
  );
  await pastReview(co.id);
  return { ...sent, state: 'pending_client' };
}

/**
 * Record the client's decision as `as`. An approval is recorded with the client's signed approval attached
 * (RPT-C-28), which `evidenceBy`, a login holding "Upload documents", attaches first; a rejection needs none.
 */
export async function decideCO(as: Api, co: ChangeOrderWire, decision: 'approve' | 'reject', evidenceBy?: Api): Promise<ChangeOrderWire> {
  let evidenceDocumentId: string | undefined;
  if (decision === 'approve') {
    if (evidenceBy === undefined) throw new Error(`approving ${co.number} needs the client's signed approval: pass who attaches it`);
    evidenceDocumentId = await attachSignedApproval(evidenceBy, co);
  }
  return expectStatus(
    await as.post<ChangeOrderWire>(`${coPath(co.projectId)}/${co.id}/decide`, {
      decision,
      signedBy: SIGNATORY,
      expectedVersion: co.version,
      ...(evidenceDocumentId === undefined ? {} : { evidenceDocumentId }),
    }),
    200,
    `decide ${co.number}`,
  );
}

/** Raise and send: a variation waiting for the client, at version 2. */
export async function waitingCO(as: Api, projectId: string, co: { number: string; title: string; costImpact: string }): Promise<ChangeOrderWire> {
  return submitCO(as, await raiseCO(as, projectId, co));
}

export async function listCOs(as: Api, projectId: string): Promise<ChangeOrderList> {
  return expectStatus(await as.get<ChangeOrderList>(coPath(projectId)), 200, `list change orders of ${projectId}`);
}

/**
 * The T-CO-001 data: VO-01 approved, VO-02 waiting, VO-03 draft, VO-04 declined. Raised and sent as `as`; the client's
 * decisions recorded by `recorder`, who holds `record_client_decision` (a director, RPT-C-28).
 */
export async function seedFourStates(as: Api, projectId: string, recorder: Api, uploader: Api): Promise<Record<'vo1' | 'vo2' | 'vo3' | 'vo4', ChangeOrderWire>> {
  const vo1 = await decideCO(recorder, await waitingCO(as, projectId, VO1), 'approve', uploader);
  const vo2 = await waitingCO(as, projectId, VO2);
  const vo3 = await raiseCO(as, projectId, VO3);
  const vo4 = await decideCO(recorder, await waitingCO(as, projectId, VO4), 'reject');
  return { vo1, vo2, vo3, vo4 };
}

const CO_COLUMNS = `id, project_id, number, title, description, cost_impact::text AS cost_impact, state,
  submitted_at::text AS submitted_at, decided_by, signed_by, decided_at::text AS decided_at, created_by::text AS created_by, version, review_sent_at::text AS review_sent_at`;

export async function coRow(id: string): Promise<Row> {
  return db.one(`SELECT ${CO_COLUMNS} FROM projects.change_orders WHERE id = $1`, [id]);
}

/** The one row with that number on the project (fails, saying how many, otherwise). */
export async function coByNumber(projectId: string, number: string): Promise<Row> {
  return db.one(`SELECT ${CO_COLUMNS} FROM projects.change_orders WHERE project_id = $1 AND number = $2`, [projectId, number]);
}

export async function coCount(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.change_orders WHERE project_id = $1`, [projectId]));
}

export async function coCountNumbered(projectId: string, number: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.change_orders WHERE project_id = $1 AND number = $2`, [projectId, number]));
}

/** A stored timestamp's calendar day, as UTC (what `.slice(0, 10)` prints) and as India's day. */
export async function daysOf(id: string, column: 'decided_at' | 'submitted_at'): Promise<{ utc: string; ist: string }> {
  const row = await db.one(
    `SELECT to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM projects.change_orders WHERE id = $1`,
    [id],
  );
  return { utc: String(row['utc']), ist: String(row['ist']) };
}

// ------------------------------------------------------------- portals --

/** A vendor-portal login: a vendor record, then the invitation. */
export async function vendorLogin(tenant: Tenant, testId: string): Promise<{ email: string; principalId: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode('VEN', testId, 40);
  const vendor = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name: uniqueName('Kanchan Glass and Aluminium Works', testId),
      code,
      gstin: gstin(`${testId}:${RUN}`),
      pan: pan(`${testId}:${RUN}`),
    }),
    201,
    `create vendor ${code}`,
  );
  return portalLogin(tenant, 'vendor', vendor.id, `Kanchan ${uniqueCode('V', testId)}`);
}

/** A client-portal login entitled to one project. */
export async function clientLogin(tenant: Tenant, projectId: string, testId: string): Promise<{ email: string; principalId: string }> {
  return portalLogin(tenant, 'client', projectId, `Nirmaan ${uniqueCode('C', testId)}`);
}

// ---------------------------------------------------------- own tenants --

/** The timeout for a `beforeAll` that provisions an `ownTenantOnce` tenant (as `tasks/_helpers.ts`). */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

/** A tenant of this spec's own, provisioned once per worker (as `tasks/_helpers.ts` `ownTenantOnce`). */
export function ownTenantOnce(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`variations ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

// ------------------------------------------------------------ the page --

export const pagePath = (projectId: string): string => `/projects/${projectId}/change-orders`;

/** A variation's card, by its number. */
export function card(page: Page, number: string): Locator {
  return page.locator('div.variation').filter({ has: page.locator('.vh b', { hasText: new RegExp(`^${number} · `) }) });
}

/** Every card's heading, in page order. */
export async function cardNumbers(page: Page): Promise<string[]> {
  const heads = await page.locator('div.variation .vh b').allTextContents();
  return heads.map((h) => h.split(' · ')[0] ?? h);
}

export function stat(page: Page, label: string): Locator {
  return page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

export function statValue(page: Page, label: string): Locator {
  return stat(page, label).locator('.v');
}

export function statDelta(page: Page, label: string): Locator {
  return stat(page, label).locator('.d');
}

/** A control inside a scope by its form name: every decide form repeats the same ids (CF-PRJ-28). */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The "Raise a variation" form. */
export function raiseForm(page: Page): Locator {
  return page.locator('#raise form');
}

export async function openRaise(page: Page, projectId: string): Promise<Locator> {
  // no `#raise`: a goto that differs from the current URL only by its hash is a
  // same-document jump and would not load the page again (after a crash page)
  await page.goto(`${pagePath(projectId)}?new=1`);
  const form = raiseForm(page);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Raise variation' }));
  return form;
}

export async function fillRaise(form: Locator, v: { number: string; title: string; costImpact: string; description?: string }): Promise<void> {
  await field(form, 'number').fill(v.number);
  await field(form, 'title').fill(v.title);
  await field(form, 'costImpact').fill(v.costImpact);
  if (v.description !== undefined) await field(form, 'description').fill(v.description);
}

/** A card's decide form, hydrated. */
export async function decideForm(page: Page, number: string): Promise<Locator> {
  // the card's form that records it: an uploader also sees the form attaching the client's signed approval (RPT-C-28)
  const form = card(page, number).locator('form').filter({ has: page.getByRole('button', { name: 'Record the decision' }) });
  await expect(form.getByRole('button', { name: 'Record the decision' })).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Record the decision' }));
  return form;
}

export async function fillDecision(form: Locator, decision: 'approve' | 'reject', signedBy: string): Promise<void> {
  await field(form, 'decision').selectOption(decision);
  await field(form, 'signedBy').fill(signedBy);
}

/** A card's send form, hydrated. */
export async function sendForm(page: Page, number: string): Promise<Locator> {
  const form = card(page, number).locator('form');
  await expect(form.getByRole('button', { name: 'Send for review' })).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Send for review' }));
  return form;
}

/**
 * CF-PRJ-12's symptom, as logged: the server action threw (the contract's
 * client validates the body before sending it, `packages/contracts/src/api/client.ts:152`)
 * and Next's error page replaced the page.
 */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/** Wait until a submitted form has answered: a notice in it, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(scope.locator('.notice').or(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).first()).toBeVisible();
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

/**
 * Submit a form and wait for the server action's answer (its POST response),
 * so an assertion that follows reads the answer, not the page before it.
 */
export async function submitAndWait(page: Page, button: Locator, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/projects/'));
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

/**
 * A Send or Decide confirmation: CF-RG-23. The message lives in the form's own
 * state, and the form unmounts when the card changes state
 * (`change-orders/page.tsx:156-160`), so it is never drawn. Called after the
 * card's new state is on screen, so "not drawn" is read from the settled page.
 * Page-wide in `main`, not in the card: a fix may draw it outside the form.
 */
export async function expectConfirmation(page: Page, text: string): Promise<void> {
  const shown = page.locator('main').getByText(text, { exact: true });
  await expectNotThrottled(page);
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(shown).toHaveCount(0);
    },
    fixed: async () => {
      await expect(shown).toHaveCount(1);
    },
  });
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
