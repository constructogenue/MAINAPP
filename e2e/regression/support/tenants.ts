import { existsSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import type { TestInfo } from '@playwright/test';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { api, expectStatus } from './api';
import { db } from './db';
import { DB_NAME, ORIGIN, RUN, TENANTS_FILE } from './env';

/**
 * Tenants for tests that write (plan Part 1 §3).
 *
 * The seeded demo tenants are read-only. Every module directory under
 * `e2e/regression/` gets a tenant of its own, provisioned by the setup project
 * and recorded in `.tenants.json`; a test that breaks a whole tenant, or needs
 * an empty one, asks for a `freshTenant` of its own.
 *
 * Tenants are provisioned the way a customer's are: through `/platform/v1`, by
 * the platform operator. Role users are created the way a customer creates
 * them: the admin invites with the role, and the invitee redeems through
 * `/invite/v1/accept`.
 */

export const STAFF_ROLES = ['admin', 'director', 'finance', 'accountant', 'proc', 'manager', 'site', 'engineer', 'designer', 'sales'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
/** `zero` is a staff login holding no role at all. */
export type Role = StaffRole | 'zero';

export interface Tenant {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  /** Staff principals by role: each is the email the principal signs in with. */
  readonly users: Readonly<Partial<Record<Role, string>>>;
}

export interface TenantPool {
  readonly run: string;
  readonly tenants: Readonly<Record<string, Tenant>>;
}

const OPERATOR = PLATFORM_OPERATOR.email;

let provisioned = 0;
/**
 * A slug unique to this call: the label, the run, a per-process counter and a
 * random part — two provisionings with the same label (two `freshTenant`s in
 * one test, `--repeat-each`) must not collide, since a taken slug is a 409 that
 * is not the throttle.
 */
function slugOf(label: string): string {
  provisioned += 1;
  const h = createHash('sha256')
    .update(`${label}:${RUN}:${String(process.pid)}:${String(provisioned)}:${randomBytes(4).toString('hex')}`)
    .digest('hex')
    .slice(0, 8);
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return `rg-${base}-${h}`.replace(/^rg--/, 'rg-');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let throttled = 0;
/** How many times this process has waited out the provisioning ceiling (for the test that proves the wait). */
export function throttleWaits(): number {
  return throttled;
}

/**
 * The API-on-the-right-database comparison, on its own so its refusal can be
 * tested: the ids the API lists must all be tenants in `DB_NAME`.
 */
export function compareApiWithDb(apiIds: readonly string[], dbIds: readonly string[]): void {
  if (apiIds.length === 0) throw new Error('the API lists no tenants: the stack has not been seeded (run the runner with --up)');
  const inDb = new Set(dbIds);
  const missing = apiIds.filter((id) => !inDb.has(id));
  if (missing.length > 0) {
    throw new Error(
      `refusing to provision: the API lists ${String(apiIds.length)} tenants, of which ${String(apiIds.length - missing.length)} exist in ${DB_NAME}. ` +
        'The API is on a different database — bring the regression stack up with `pnpm test:regression -- --up`.',
    );
  }
}

let apiChecked: Promise<void> | null = null;

/**
 * Refuse to write through an API that is not on the regression database.
 *
 * The DB helper only proves which database IT is connected to; the API could
 * be a dev stack on the demo database `cog`, and provisioning through it would
 * put the pool's tenants — and their invited users — into the demo data. So
 * before the first write, the platform operator's view of the tenants (what
 * the API sees) must match `tenancy.tenants` in `DB_NAME` (what this suite
 * reads). Different databases have different tenant ids, so any mismatch means
 * the API is somewhere else.
 */
export function assertApiOnRegressDb(): Promise<void> {
  apiChecked ??= (async () => {
    const res = await api(OPERATOR).get<{ items: Array<{ id: string; slug: string }> }>('/platform/v1/tenants?limit=50');
    const ids = expectStatus(res, 200, 'list tenants as the platform operator').items.map((t) => t.id);
    const found = ids.length === 0 ? [] : await db.many(`SELECT id::text AS id FROM tenancy.tenants WHERE id = ANY($1::uuid[])`, [ids]);
    compareApiWithDb(ids, found.map((r) => String(r['id'])));
  })();
  return apiChecked;
}

/** Worst case for one provisioning under the ceiling: 40 attempts, 7 s apart. */
export const PROVISION_WAIT_MS = 40 * 7_000;

/** The pool's logins: every staff role, and one holding none. */
export const POOL_ROLES: readonly Role[] = [...STAFF_ROLES, 'zero'];

/**
 * Provision one tenant, waiting out the platform's ceiling on provisioning
 * attempts, which answers 409 "Too many provisioning attempts". The ceiling
 * is ten a minute per API process (`services/host/src/api/platform.ts:180-181`);
 * `provisionAttemptLimit` could change it, and the API's entrypoint does not
 * set it.
 */
export async function provisionTenant(label: string, roles: readonly Role[] = POOL_ROLES): Promise<Tenant> {
  await assertApiOnRegressDb();
  const slug = slugOf(label);
  const name = `${label} Interiors Private Limited · ${RUN}`;
  const adminEmail = `admin.${slug}@regress.example`;
  const operator = api(OPERATOR);
  let created: { tenantId: string } | null = null;
  for (let attempt = 0; attempt < 40 && created === null; attempt += 1) {
    const res = await operator.post<{ tenantId: string; code?: string; message?: string }>('/platform/v1/tenants', {
      slug,
      legalName: name,
      appOrigin: ORIGIN.web,
      adminEmail,
      adminExternalId: adminEmail,
    });
    if (res.status === 201) created = res.body;
    else if (res.status === 409 && /too many provisioning/i.test(res.text)) {
      throttled += 1;
      await sleep(7_000);
    }
    else throw new Error(`provisioning ${slug} failed: ${String(res.status)} ${res.text.slice(0, 300)}`);
  }
  if (created === null) throw new Error(`provisioning ${slug}: still throttled after 40 attempts`);
  // and it landed where this suite reads — not merely somewhere the API writes
  const landed = await db.maybe(`SELECT slug FROM tenancy.tenants WHERE id = $1`, [created.tenantId]);
  if (landed?.['slug'] !== slug) throw new Error(`provisioned ${slug}, but it is not in ${DB_NAME}: the API is on another database`);

  const users: Partial<Record<Role, string>> = { admin: adminEmail };
  // The director first, as nobody holds its powers yet, so the administrator may be the one to give them. After that a role
  // with a power over payments is a director's to give (`services/host/src/api/people.ts`).
  let inviter = api(adminEmail);
  for (const role of [...roles].sort((a, b) => Number(b === 'director') - Number(a === 'director'))) {
    if (role === 'admin') continue;
    const email = `${role}.${slug}@regress.example`;
    users[role] = await inviteStaff(inviter, email, role === 'zero' ? [] : [role], `${role} ${slug}`);
    if (role === 'director') inviter = api(email);
  }
  await enableAllModules(adminEmail);
  return { id: created.tenantId, slug, name, users };
}

/** Invite a staff principal with roles and redeem the invitation as them. Returns their credential. */
export async function inviteStaff(admin: ReturnType<typeof api>, email: string, roles: readonly string[], displayName: string): Promise<string> {
  const body = { email, kind: 'staff', roles: [...roles], displayName };
  let answer = await admin.post<{ url: string }>('/api/v1/identity/invites', body);
  // A role with a power over payments above the inviter's is a director's to give, in a tenant that has one
  // (`services/host/src/api/people.ts`): the setups that say "the administrator" mean "the firm".
  if (answer.status === 403 && answer.text.includes('above your own')) {
    const director = await db.maybe(
      `SELECT p.email FROM identity.principals p
        WHERE p.tenant_id = (SELECT a.tenant_id FROM identity.principals a WHERE a.email = $1 LIMIT 1) AND 'director' = ANY(p.roles) AND p.disabled_at IS NULL
        ORDER BY p.created_at LIMIT 1`,
      [admin.credential],
    );
    if (director) answer = await api(String(director['email'])).post<{ url: string }>('/api/v1/identity/invites', body);
  }
  const invited = expectStatus(answer, 201, `invite ${email}`);
  await redeem(invited.url, email);
  return email;
}

/**
 * A vendor- or client-portal login, invited, redeemed and linked to the one
 * vendor or project it may see — through the same routes the seed uses
 * (`scripts/seed-demo.mjs`, portal logins).
 */
export async function portalLogin(
  tenant: Tenant,
  kind: 'vendor' | 'client',
  subjectId: string,
  label: string,
): Promise<{ email: string; principalId: string }> {
  const adminEmail = tenant.users.admin;
  if (adminEmail === undefined) throw new Error(`tenant ${tenant.slug} has no admin`);
  const admin = api(adminEmail);
  const email = `${kind}.${label.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${tenant.slug}@regress.example`;
  const invited = expectStatus(
    await admin.post<{ url: string }>('/api/v1/identity/invites', { email, kind, displayName: label }),
    201,
    `invite ${kind} ${email}`,
  );
  const accepted = await redeem(invited.url, email);
  if (accepted.kind !== kind) throw new Error(`redeemed a ${kind} invitation as ${accepted.kind}`);
  // accept answers {kind, email} only, so the id is read back (read-only helper)
  const principalId = String(
    await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]),
  );
  const path =
    kind === 'client'
      ? `/api/v1/settings/client-accounts/${principalId}/projects`
      : `/api/v1/settings/vendor-accounts/${principalId}/vendors`;
  const body = kind === 'client' ? { projectId: subjectId } : { vendorId: subjectId };
  expectStatus(await admin.post(path, body), [200, 201, 204], `link ${kind} ${email} to ${subjectId}`);
  return { email, principalId };
}

async function redeem(url: string, email: string): Promise<{ kind: string; email: string }> {
  const token = new URL(url).searchParams.get('invite');
  if (token === null) throw new Error(`invite URL carries no token: ${url}`);
  return expectStatus(await api(email).post<{ kind: string; email: string }>('/invite/v1/accept', { token }), 201, `redeem ${email}`);
}

/** Switch every optional module on: a new tenant starts with the design-build workflows off. */
export async function enableAllModules(adminEmail: string): Promise<void> {
  const admin = api(adminEmail);
  // moduleListResponse: `{ items: ModuleState[] }` (packages/contracts/src/api/tenancy.ts)
  const list = expectStatus(await admin.get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
  for (const m of list.items) {
    if (!m.enabled) expectStatus(await admin.put(`/api/v1/settings/modules/${m.key}`, { enabled: true }), 200, `enable ${m.key}`);
  }
}

let cached: TenantPool | null = null;

export function readPool(): TenantPool {
  if (cached === null) {
    if (!existsSync(TENANTS_FILE)) throw new Error(`${TENANTS_FILE} is missing: run the "setup" project first`);
    cached = JSON.parse(readFileSync(TENANTS_FILE, 'utf8')) as TenantPool;
  }
  return cached;
}

/** The module a spec belongs to: its first directory under `e2e/regression/`. */
export function moduleOf(testInfo: TestInfo): string {
  const rel = testInfo.file.replace(/\\/g, '/').split('/e2e/regression/')[1] ?? '';
  const dir = rel.split('/')[0] ?? '';
  if (dir === '' || dir.endsWith('.ts')) throw new Error(`spec is not inside a module directory: ${testInfo.file}`);
  return dir;
}

/** The tenant this spec's module writes to. */
export function tenantFor(testInfo: TestInfo): Tenant {
  const mod = moduleOf(testInfo);
  const tenant = readPool().tenants[mod];
  if (tenant === undefined) throw new Error(`no pooled tenant for module "${mod}" — is the directory new since setup ran?`);
  return tenant;
}

/**
 * A tenant of this test's own, provisioned now: for a test that breaks a whole
 * tenant (a lead merge, a completed task, an out-of-year voucher) or needs one
 * that is empty. Only the roles asked for are created.
 */
export async function freshTenant(testInfo: TestInfo, roles: readonly Role[] = ['admin']): Promise<Tenant> {
  // The ceiling is shared by every worker and every concurrent run, so a
  // provisioning can legitimately wait up to PROVISION_WAIT_MS; the test is
  // given that time on top of its own, plus the invites (~1 s per role), so a
  // throttle shows up as a wait, never as a test timeout.
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS + roles.length * 2_000);
  const label = `${moduleOf(testInfo)} ${testInfo.title.split(' ')[0] ?? 'fresh'}`;
  return provisionTenant(label, roles);
}
