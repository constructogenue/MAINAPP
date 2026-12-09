import { expect, type Locator, type Page } from '@playwright/test';
import { api, expectStatus, type Api } from '../support/api';
import { db, sqlFixture, orderVersion, grantsVersion, activeChainId } from '../support/db';
import { bug } from '../support/known-bugs';
import { RUN } from '../support/env';
import { gstin, idemKey, pan, uniqueCode, uniqueName } from '../support/ids';
import { provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-SET-001…133 (`/settings/**`), agent A's share.
 *
 * The pooled tenant (`rg-settings-…`) is shared with the `b-*` specs and
 * survives across `--reuse` runs, so:
 * - every name a test writes is unique per run (`uniqueName` / `uniqueCode`);
 * - rows that invite portal logins, edit singletons or read capped lists run on
 *   a tenant of the worker's own (`workerTenant`), so reruns neither spend the
 *   pool's invitation budget nor grow a list the pool's rows count;
 * - a count is never asserted as a literal in the pool: the page's number is
 *   compared with a DB count taken in the same test.
 *
 * Tests whose plan fixture is `own` or `bare` get a tenant per spec file and
 * worker (`ownTenantOnce`), provisioned in a hook with a long timeout because
 * the platform allows ten provisionings a minute for the whole stack.
 */

/** Next's own page for an uncaught server error. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
/** The page-level "API unreachable" state (`UnreachableState`); the apostrophe is curly. */
export const UNREACHABLE = /We can.t reach Construct-O-Genie right now/;
/** How long a hook that provisions may take (throttle waits included). */
export const PROVISION_TIMEOUT = 300_000;

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalIdOf(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

export async function roleId(tenant: Tenant, role: Role): Promise<string> {
  return principalIdOf(tenant, userOf(tenant, role));
}

export function adminApi(tenant: Tenant): Api {
  return api(userOf(tenant, 'admin'));
}

/**
 * A tenant of this spec's own, provisioned once per worker process. A worker
 * restarted after a failure provisions a fresh one; slugs carry a random part
 * (`slugOf` in support/tenants.ts), so the two never collide.
 */
export function ownTenantOnce(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`seta ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

/** The roles the worker tenant holds: what the forms and flows in `a-*` sign in as. */
export const WORKER_ROLES: readonly Role[] = ['admin', 'director', 'finance', 'proc', 'sales'];

/**
 * One tenant per worker process, shared by every `a-*` spec file that runs in
 * that worker (this module is loaded once per worker, so `made` is shared).
 *
 * Why it exists (plan deviation, written here once and cited beside each
 * test): the pooled tenant is the whole `settings` directory's, so the `b-*`
 * specs edit the same singletons at the same moment — the company profile,
 * the tax answers, a number series, a chain, a role's grants — and add to the
 * same tenant-wide counts and capped lookups (client access reads 200
 * projects, vendor access 200 vendors). A worker runs one spec file at a time,
 * so inside this tenant nothing races; every figure is compared with the DB in
 * the same test, because an earlier file in the same worker may have written.
 */
export const workerTenant = ownTenantOnce('worker', WORKER_ROLES);

// ------------------------------------------------------------ the page --

/** A settings card (`Section`), by the start of its heading (the h2 also carries the sub). */
export function card(page: Page, title: string | RegExp): Locator {
  const re = typeof title === 'string' ? new RegExp(`^${escapeRe(title)}`) : title;
  return page.locator('section.card').filter({ has: page.locator('h2.ct').filter({ hasText: re }) });
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The form holding a submit button of this name. */
export function formWith(scope: Locator, submit: string | RegExp): Locator {
  return scope.locator('form').filter({ has: scope.page().getByRole('button', { name: submit }) });
}

/** A control by its form name (ids repeat across a settings page's forms). */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The form's own success message (`Notice tone="neutral"`). */
export function saved(form: Locator): Locator {
  return form.locator('.notice[role="note"]');
}

/** The form's own refusal (`Notice tone="bad"`, role alert). */
export function refused(form: Locator): Locator {
  return form.getByRole('alert');
}

/** Wait until the form answered: its success, its refusal, or Next's error page. */
export async function answered(page: Page, form: Locator): Promise<void> {
  await expect(saved(form).or(refused(form)).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: Next's error page").toBe(0);
}

/** Every refusal notice on the page (Next's route announcer is also role alert, so it is excluded). */
export function alerts(page: Page): Locator {
  return page.locator('.notice[role="alert"]');
}

/** The page's Refusal (`Refusal` → a `Notice` titled by the error code). */
export function refusal(page: Page, title: 'Refused' | 'Not here'): Locator {
  return page.getByRole('alert').filter({ has: page.locator('strong.t', { hasText: new RegExp(`^${title}$`) }) });
}

/** The pager's count line (`Pager`). */
export function pagerCount(scope: Locator): Locator {
  return scope.locator('.pager .count');
}

/** The options of a select, as `[value, text]`. */
export async function optionsOf(select: Locator): Promise<Array<[string, string]>> {
  return select.locator('option').evaluateAll((els) => els.map((e) => [(e as HTMLOptionElement).value, (e.textContent ?? '').trim()] as [string, string]));
}

// ------------------------------------------------------------ invites --

export interface Invited {
  readonly url: string;
  readonly token: string;
  readonly email: string;
}

/** The token carried by an invitation URL (`…/?invite=<token>`). */
export function tokenOf(url: string): string {
  const token = new URL(url).searchParams.get('invite');
  if (token === null) throw new Error(`invite URL carries no token: ${url}`);
  return token;
}

/** Redeem an invitation as the invitee, through the API (`/invite/v1/accept`). */
export async function redeem(token: string, email: string): Promise<{ kind: string; email: string }> {
  return expectStatus(await api(email).post<{ kind: string; email: string }>('/invite/v1/accept', { token }), 201, `redeem ${email}`);
}

/**
 * A portal login in a tenant, made once and found again: invited and redeemed
 * through the API, and deliberately NOT linked to anything (`portalLogin`
 * links at once, which would pre-empt the Give access tests).
 */
export async function portalAccount(tenant: Tenant, kind: 'client' | 'vendor', local: string): Promise<{ email: string; principalId: string }> {
  const email = `${kind}.${local}.${tenant.slug}@regress.example`;
  const find = async () => db.maybe(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]);
  let row = await find();
  if (row === undefined) {
    const invited = await adminApi(tenant).post<{ url: string }>('/api/v1/identity/invites', { email, kind, displayName: `${kind} ${local}` });
    if (invited.status === 201) {
      const res = await api(email).post('/invite/v1/accept', { token: tokenOf(invited.body.url) });
      if (res.status !== 201) {
        row = await find();
        if (row === undefined) throw new Error(`redeem ${email}: ${String(res.status)} ${res.text.slice(0, 200)}`);
      }
    }
    row = await find();
    if (row === undefined) throw new Error(`portal login ${email} was not created: ${String(invited.status)} ${invited.text.slice(0, 200)}`);
  }
  return { email, principalId: String(row['id']) };
}

// ------------------------------------------------------------ records --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** A project, made through the API with a per-run unique code and name. */
export async function makeProject(tenant: Tenant, testId: string, base = 'Whitefield office fit-out'): Promise<ProjectRef> {
  const code = uniqueCode('WFD', `${testId}:${base}`, 32);
  const name = uniqueName(base, testId);
  const p = expectStatus(
    await adminApi(tenant).post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Prestige Estates Projects Limited' }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

export interface VendorRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** A vendor with a valid GSTIN and PAN, unique per run. */
export async function makeVendor(tenant: Tenant, testId: string, base = 'Sthambhika Structural Works', withTaxIds = true): Promise<VendorRef> {
  const code = uniqueCode('VEN', `${testId}:${base}`, 40);
  const name = uniqueName(base, testId);
  const seed = `${tenant.slug}:${testId}:${base}:${RUN}`;
  const v = expectStatus(
    await adminApi(tenant).post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name,
      code,
      ...(withTaxIds ? { gstin: gstin(seed), pan: pan(seed) } : {}),
    }),
    201,
    `create vendor ${code}`,
  );
  return { id: v.id, code, name };
}

export interface PurchaseOrder {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly version: number;
}

/** Raise a draft order as `who` (proc by default): ten units at ₹1,500.00 plus 18% GST. */
export async function raiseOrder(tenant: Tenant, testId: string, vendorId: string, projectId?: string, who: Role = 'proc', n = 0): Promise<PurchaseOrder> {
  return expectStatus(
    await api(userOf(tenant, who)).post<PurchaseOrder>(
      '/api/v1/purchase-orders',
      {
        vendorId,
        ...(projectId === undefined ? {} : { projectId }),
        lines: [
          { description: 'Gypsum false ceiling board, 12.5 mm', hsnSac: '6809', quantityWhole: 10, quantityMillionths: 0, unitRate: '150000', gstRate: 1800 },
        ],
      },
      { idempotencyKey: idemKey(`${testId}.po`, n) },
    ),
    201,
    'raise order',
  );
}

export async function submitOrder(tenant: Tenant, po: PurchaseOrder, who: Role = 'proc'): Promise<PurchaseOrder> {
  const r = expectStatus(
    await api(userOf(tenant, who)).post<{ id: string; state: string; version: number }>(`/api/v1/purchase-orders/${po.id}/submit`, { expectedVersion: po.version }),
    200,
    'submit order',
  );
  return { ...po, state: r.state, version: r.version };
}

/** The active chain's stages for an entity type, in order. */
export async function activeStages(tenant: Tenant, entityType: string): Promise<Array<{ name: string; approverRole: string }>> {
  const rows = await db.many(
    `SELECT s.name, s.approver_role FROM workflow.approval_stages s JOIN workflow.approval_chains c ON c.id = s.chain_id
      WHERE c.tenant_id = $1 AND c.entity_type = $2 AND c.is_active ORDER BY s.sequence`,
    [tenant.id, entityType],
  );
  return rows.map((r) => ({ name: String(r['name']), approverRole: String(r['approver_role'] ?? '') }));
}

/**
 * Approve an order through whatever purchase-order chain is active now — other
 * tests edit it — as the fixture user holding each stage's role.
 */
export async function approveThroughChain(tenant: Tenant, poId: string, requester: Role = 'proc'): Promise<void> {
  const stages = await activeStages(tenant, 'purchase_order');
  for (const stage of stages) {
    let role = (stage.approverRole === '' ? 'director' : stage.approverRole) as Role;
    if (role === requester) role = 'director';
    const who = tenant.users[role];
    if (who === undefined) throw new Error(`no fixture user for approver role "${stage.approverRole}"`);
    const r = expectStatus(
      await api(who).post<{ complete: boolean }>(`/api/v1/purchase-orders/${poId}/approve`, { remarks: 'Rates checked against the agreed schedule', expectedVersion: await orderVersion(poId) }),
      [200, 201],
      `approve ${poId} at "${stage.name}" as ${role}`,
    );
    if (r.complete) return;
  }
  const state = String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE id = $1`, [poId]));
  if (state !== 'approved') throw new Error(`order ${poId} is ${state} after every stage`);
}

// ------------------------------------------------------------ restore --

/**
 * The eleven modules the role tests save on sales and restore it to: the legacy's floor, which was sales' default until
 * N-06 (migration 0124) gave it Today and Sales only. A fixture these tests own, not today's default.
 */
export const SALES_FIXTURE_MODULES = [
  'dashboard',
  'crm',
  'design_build',
  'estimation',
  'boq',
  'inventory',
  'change_orders',
  'site_controls',
  'client_billing',
  'documents',
  'project_team',
] as const;

export async function restoreSales(tenant: Tenant): Promise<void> {
  expectStatus(
    await adminApi(tenant).put('/api/v1/identity/roles/sales/grants', { modules: [...SALES_FIXTURE_MODULES], actions: [], expectedGrantsVersion: await grantsVersion(tenant.id, 'sales') }),
    [200, 204],
    'restore sales grants',
  );
}

/** The provisional default chains (`DEFAULT_CHAINS`), for putting one back after a test. */
export const DEFAULT_CHAIN: Record<string, { name: string; stages: Array<{ name: string; sequence: number; approverRole: string; minApprovals: number; approvalCeilingPaise: null }> }> = {
  purchase_order: {
    name: 'Purchase order approval',
    stages: [{ name: 'Pending Approval', sequence: 1, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null }],
  },
  payment_request: {
    name: 'Payment approval',
    stages: [
      { name: 'Pending Procurement', sequence: 1, approverRole: 'proc', minApprovals: 1, approvalCeilingPaise: null },
      { name: 'Pending Finance', sequence: 2, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null },
    ],
  },
  change_order: {
    name: 'Variation internal review',
    stages: [{ name: 'Pending Internal Review', sequence: 1, approverRole: 'proc', minApprovals: 1, approvalCeilingPaise: null }],
  },
  boq_schedule: { name: 'BOQ approval', stages: [{ name: 'Draft', sequence: 1, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null }] },
  site_imprest: {
    name: 'Imprest sanction',
    stages: [{ name: 'Pending Approval', sequence: 1, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null }],
  },
};

export async function restoreChain(tenant: Tenant, entityType: string): Promise<void> {
  const chain = DEFAULT_CHAIN[entityType];
  if (chain === undefined) throw new Error(`no default chain for ${entityType}`);
  expectStatus(await adminApi(tenant).put(`/api/v1/workflow/chains/${entityType}`, { ...chain, expectedChainId: await activeChainId(tenant.id, entityType) }), [200, 201, 204], `restore ${entityType} chain`);
}

/** The active chain row and its stages, as the DB holds them. */
export async function activeChain(tenant: Tenant, entityType: string): Promise<{ id: string; name: string; stages: Array<Record<string, unknown>> }> {
  const chain = await db.one(`SELECT id, name FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2 AND is_active`, [tenant.id, entityType]);
  const stages = await db.many(
    `SELECT name, sequence, approver_role, min_approvals, approval_ceiling_paise::text AS ceiling FROM workflow.approval_stages WHERE tenant_id = $1 AND chain_id = $2 ORDER BY sequence`,
    [tenant.id, chain['id']],
  );
  return { id: String(chain['id']), name: String(chain['name']), stages };
}

// ------------------------------------------------------------ dates --

export interface PlantedDays {
  readonly utc: string;
  readonly ist: string;
}

/**
 * CF-RG-17, made deterministic. The settings screens cut a timestamp's UTC text
 * with `.slice(0, 10)`, which differs from the IST day only between 18:30 and
 * 24:00 UTC. So the symptom could be told apart from the fix only in that
 * window. Instead, this moves `column` of the tenant's rows that `where`
 * selects to 20:00 UTC on today + `dayOffset` — 01:30 IST on the next day — so
 * the two days always differ. No route sets these timestamps, hence the fixture.
 * `where` may use `$2…` for `params`; `$1` is the tenant.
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

/** The day a screen prints for a planted instant: the UTC day while CF-RG-17 is open, the IST day once fixed. */
export async function expectPlantedDay(check: (day: string) => Promise<void>, days: PlantedDays): Promise<void> {
  await bug('CF-RG-17', {
    symptom: () => check(days.utc),
    fixed: () => check(days.ist),
  });
}
