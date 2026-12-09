import { expect, test, type Locator, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { api, expectStatus, type Api } from '../support/api';
import { db, sqlFixture, type Row, orderVersion } from '../support/db';
import { RUN } from '../support/env';
import { bug, isOpen } from '../support/known-bugs';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { POOL_ROLES, PROVISION_WAIT_MS, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { formHydrated } from '../support/hydration';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-SET-134…266 (the `b-*` specs of `settings/`).
 *
 * The pooled tenant (`tenant`) is shared with the `a-*` specs and reused across
 * runs, so every name written here is unique per run, and every "nothing was
 * written" check asserts that the refused value did not land rather than that
 * a whole row is byte-for-byte unchanged.
 *
 * `bare` and `own` tenants are provisioned once per worker slot and per run
 * (remembered in a temp file keyed by the run and `TEST_PARALLEL_INDEX`, so a
 * worker restarted after a failure picks the same tenant up instead of
 * spending another of the stack's ten provisionings a minute).
 */

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = /We can.t reach Construct-O-Genie right now/;

export const PATH = {
  people: '/settings/people',
  roles: '/settings/roles',
  approvals: '/settings/approvals',
  modules: '/settings/modules',
  numbering: '/settings/number-series',
  company: '/settings/company',
  tax: '/settings/tax',
  terminology: '/settings/terminology',
  trades: '/settings/trade-packages',
  clientAccess: '/settings/client-access',
  vendorAccess: '/settings/vendor-access',
  inventory: '/settings/inventory',
  audit: '/settings/audit',
} as const;

export const NAVAPATH = 'navapath-interiors.example';

// ------------------------------------------------------------ identities --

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

function hash(seed: string, n = 6): string {
  return createHash('sha256').update(`${seed}:${RUN}`).digest('hex').slice(0, n);
}

/**
 * The test's id, made unique per `--repeat-each` execution: names and codes built from it must not collide
 * when the same test runs twice against one tenant (names, codes, emails and rate keys are unique per tenant).
 */
export function tid(testId: string): string {
  const r = test.info().repeatEachIndex;
  return r === 0 ? testId : `${testId}r${String(r)}`;
}

/** A role key the server accepts (`^[a-z][a-z0-9_]{1,30}$`), unique per test and run. */
export function roleKey(prefix: string, testId: string, salt = ''): string {
  return `${prefix}_${hash(`${testId}:${salt}`, 8)}`.slice(0, 31);
}

/** A trade code (`^[A-Z0-9][A-Z0-9_-]{0,15}$`), unique per test and run. */
export function tradeCode(prefix: string, testId: string, salt = ''): string {
  return `${prefix}-${hash(`${testId}:${salt}`, 6).toUpperCase()}`.slice(0, 16);
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

// --------------------------------------------------------------- tenants --

interface Remembered {
  readonly tenant: Tenant;
}

function slotFile(kind: string): string {
  const slot = process.env['TEST_PARALLEL_INDEX'] ?? '0';
  return join(tmpdir(), `cog-regress-settings-b-${RUN}-${kind}-p${slot}.json`);
}

async function stillThere(tenant: Tenant): Promise<boolean> {
  return (await db.maybe(`SELECT id FROM tenancy.tenants WHERE id = $1`, [tenant.id])) !== undefined;
}

const made = new Map<string, Promise<Tenant>>();

/**
 * One tenant of a kind per worker slot and per run, seeded once. Callers set a
 * long timeout first: provisioning waits out the platform's ceiling of ten a
 * minute, which other modules share.
 */
function slotTenant(
  kind: string,
  roles: readonly Role[],
  seed?: (t: Tenant) => Promise<void>,
  seedMs = 0,
): () => Promise<Tenant> {
  return () => {
    let p = made.get(kind);
    if (p === undefined) {
      p = (async () => {
        const file = slotFile(kind);
        if (existsSync(file)) {
          const earlier = JSON.parse(readFileSync(file, 'utf8')) as Remembered;
          if (await stillThere(earlier.tenant)) return earlier.tenant;
        }
        // Only the test that actually provisions pays for it, as `freshTenant` does: the platform's
        // ceiling (10 a minute, shared by every worker and run) can hold one provisioning for up to
        // PROVISION_WAIT_MS, then each role is an invitation redeemed (~2 s), then the seeding.
        const info = test.info();
        info.setTimeout(info.timeout + PROVISION_WAIT_MS + roles.length * 2_000 + seedMs);
        const slot = process.env['TEST_PARALLEL_INDEX'] ?? '0';
        const worker = process.env['TEST_WORKER_INDEX'] ?? '0';
        const tenant = await provisionTenant(`settings-b ${kind} p${slot} w${worker}`, roles);
        if (seed !== undefined) await seed(tenant);
        writeFileSync(file, JSON.stringify({ tenant } satisfies Remembered));
        return tenant;
      })();
      made.set(kind, p);
    }
    return p;
  };
}

/** Plan fixture `bare`: only the provisioned admin, no invitation ever accepted, nothing recorded. */
export const bareTenant = slotTenant('bare', ['admin']);

/**
 * A tenant with every fixture role, for `pool` rows that cannot share the
 * module's pooled tenant (review rule 5, and each use says why beside the
 * test): a figure counted across the whole tenant, a new record that must
 * appear in a list the page reads through a capped window (projects and
 * vendors 200, lists 50), or a firm-wide setting the `a-*` specs write at the
 * same time (a role's grants, a chain, a number series, the company record,
 * the tax answers). One per worker slot, so no two tests use it at once.
 */
export const mineTenant = slotTenant('mine', POOL_ROLES);

// audit: at least 105 since RPT-E-3, when the 51 locations and 3 trades seeded through the API, and the people who joined, went on
// the trail themselves (67 events before the top-up): topped up to 104, T-SET-134's sign-in the 105th, past two pages of 50
export const SEEDED = { clients: 51, vendors: 51, locations: 51, audit: 105, trades: 3 } as const;

/**
 * Plan fixture `own`, for the rows that need a list longer than a page, a
 * known count, or that switch modules and words for the whole firm:
 * 51 client logins, 51 vendor logins, 51 stock locations, exactly 55 audit
 * events and exactly 3 trades. Holds an admin and a director.
 */
export const ownTenant = slotTenant('own', ['admin', 'director'], async (tenant) => {
  await sqlSeedPrincipals(tenant, SEEDED.clients, 'client');
  await sqlSeedPrincipals(tenant, SEEDED.vendors, 'vendor');
  const admin = api(userOf(tenant, 'admin'));
  for (let i = 1; i <= SEEDED.locations; i += 1) {
    expectStatus(
      await admin.post('/api/v1/purchase-orders/stock/locations', { name: `Seeded store ${String(i).padStart(3, '0')}`, kind: 'store' }),
      201,
      `seed location ${String(i)}`,
    );
  }
  for (const [code, name] of [
    ['CIVIL', 'Civil & masonry'],
    ['ELEC', 'Electrical & lighting'],
    ['PLUMB', 'Plumbing & sanitary'],
  ] as const) {
    expectStatus(await admin.post('/api/v1/settings/trade-packages', { code, name, sortOrder: 0 }), [200, 201], `seed trade ${code}`);
  }
  const existing = Number(await db.value(`SELECT count(*)::int FROM workflow.audit_events WHERE tenant_id = $1`, [tenant.id]));
  // one short: the 105th is T-SET-134's own sign-in, which goes on the trail (RPT-E-3); a tenant this worker reused may hold more
  if (existing < SEEDED.audit - 1) await sqlSeedAuditEvents(tenant, SEEDED.audit - 1 - existing);
}, 60_000); // seeding: 51 locations and 3 trades through the API, one request each, and three SQL inserts

/**
 * A tenant for one execution of one test, which the test may use up (a load that adds nothing the second
 * time). Named by the test, the repeat and the worker, so `--repeat-each` and a restarted worker each get
 * their own; its timeout is extended as `freshTenant` extends it, for the platform's provisioning ceiling.
 */
export async function consumableTenant(testId: string, roles: readonly Role[] = ['admin']): Promise<Tenant> {
  const info = test.info();
  info.setTimeout(info.timeout + PROVISION_WAIT_MS + roles.length * 2_000);
  return provisionTenant(`settings-b ${testId} r${String(info.repeatEachIndex)} w${String(info.workerIndex)}`, roles);
}

/** Staff/portal logins in bulk: no route creates a principal except redeeming an invitation, capped at 30 an hour. */
export async function sqlSeedPrincipals(tenant: Tenant, n: number, kind: 'staff' | 'client' | 'vendor'): Promise<void> {
  await sqlFixture(
    'no route creates principals in bulk: invitations are capped at 50 created and 30 accepted per tenant per hour',
    tenant.id,
    `WITH t AS (SELECT $1::uuid AS tenant_id)
     INSERT INTO identity.principals (tenant_id, id, kind, email, roles)
     SELECT t.tenant_id, gen_random_uuid(), $2::text,
            'zz.seed.' || $2::text || '.' || lpad(g::text, 3, '0') || '@seed.${NAVAPATH}', '{}'
       FROM t, generate_series(1, $3::int) AS g
      WHERE t.tenant_id = $1`,
    [kind, n],
  );
}

/** Audit rows are written only as a side effect of an approval decision; 55 decisions are not a precondition worth building. */
export async function sqlSeedAuditEvents(tenant: Tenant, n: number): Promise<void> {
  if (n <= 0) return;
  const actor = await principalId(tenant, userOf(tenant, 'admin'));
  await sqlFixture(
    'no route writes an audit event: it is written only inside an approval decision',
    tenant.id,
    `WITH t AS (SELECT $1::uuid AS tenant_id)
     INSERT INTO workflow.audit_events (tenant_id, id, actor_id, actor_kind, action, entity_type, entity_id, occurred_at)
     SELECT t.tenant_id, gen_random_uuid(), $2::text, 'staff', 'purchase_order.approved', 'purchase_order',
            gen_random_uuid()::text, now() - make_interval(mins => g)
       FROM t, generate_series(1, $3::int) AS g
      WHERE t.tenant_id = $1`,
    [actor, n],
  );
}

// -------------------------------------------------------------- builders --

export async function makeProject(tenant: Tenant, testId: string, salt = ''): Promise<{ id: string; code: string; name: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode(`WFD${salt}`, `${testId}${salt}`, 32);
  const name = uniqueName(`Whitefield tech park fit-out ${salt}`.trim(), testId);
  const p = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Prestige Estates Projects Limited' }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

export async function makeVendor(tenant: Tenant, testId: string, salt = ''): Promise<{ id: string; code: string; name: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode(`VEN${salt}`, `${testId}${salt}`, 40);
  const name = uniqueName(`Sthambhika Structural Works ${salt}`.trim(), testId);
  const v = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name,
      code,
      gstin: gstin(`${testId}:${salt}:${RUN}`),
      pan: pan(`${testId}:${salt}:${RUN}`),
    }),
    201,
    `create vendor ${code}`,
  );
  return { id: v.id, code, name };
}

/** Mint an invitation through the API and redeem it as the invitee, without linking any subject. */
export async function inviteAndRedeem(
  tenant: Tenant,
  email: string,
  kind: 'staff' | 'client' | 'vendor',
  displayName?: string,
): Promise<string> {
  const admin = api(userOf(tenant, 'admin'));
  const invited = expectStatus(
    await admin.post<{ url: string }>('/api/v1/identity/invites', { email, kind, ...(displayName === undefined ? {} : { displayName }) }),
    201,
    `invite ${kind} ${email}`,
  );
  const token = new URL(invited.url).searchParams.get('invite');
  if (token === null) throw new Error(`invite URL carries no token: ${invited.url}`);
  expectStatus(await api(email).post('/invite/v1/accept', { token }), 201, `redeem ${email}`);
  return principalId(tenant, email);
}

/**
 * One client or vendor login per pooled tenant and worker slot, reused across
 * runs: the grant rows need a login to grant to, and minting one per test would
 * spend the tenant's 30 accepted invitations an hour.
 */
export async function sharedPortalLogin(tenant: Tenant, kind: 'client' | 'vendor'): Promise<{ email: string; id: string }> {
  const slot = process.env['TEST_PARALLEL_INDEX'] ?? '0';
  // an identity is unique across tenants ("identity already in use"), so the tenant's slug is in the address
  const email = `a.${kind}.grants.p${slot}.${tenant.slug}@${NAVAPATH}`;
  const found = await db.maybe(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]);
  if (found !== undefined) return { email, id: String(found['id']) };
  return { email, id: await inviteAndRedeem(tenant, email, kind) };
}

/**
 * A purchase order raised by proc, sent for approval, and approved at stage 1
 * by a holder of that stage's role: the only thing in the product that writes
 * an audit event. Idempotency-Key on the create, as the route requires.
 */
export async function approveAnOrder(tenant: Tenant, testId: string): Promise<{ orderId: string; approver: Role }> {
  const vendor = await makeVendor(tenant, testId, 'po');
  const proc = api(userOf(tenant, 'proc'));
  const order = expectStatus(
    await proc.post<{ id: string; version: number }>(
      '/api/v1/purchase-orders',
      {
        vendorId: vendor.id,
        lines: [{ description: 'Gypsum board 12.5 mm, 1800 x 1200', hsnSac: '6809', quantityWhole: 40, quantityMillionths: 0, unitRate: '42000', gstRate: 1800 }],
      },
      { idempotencyKey: `rg.${testId}.${RUN}.po` },
    ),
    201,
    'raise order',
  );
  expectStatus(await proc.post(`/api/v1/purchase-orders/${order.id}/submit`, { expectedVersion: order.version }), 200, 'submit order');
  const chains = expectStatus(
    await api(userOf(tenant, 'admin')).get<{ items: Array<{ entityType: string; stages: Array<{ approverRole: string }> }> }>('/api/v1/workflow/chains'),
    200,
    'read chains',
  );
  const role = chains.items.find((c) => c.entityType === 'purchase_order')?.stages[0]?.approverRole ?? '';
  const approver = (role === '' ? 'director' : role) as Role;
  expectStatus(await api(userOf(tenant, approver)).post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) }), 200, `approve as ${approver}`);
  return { orderId: order.id, approver };
}

/** Rows of a table, as an exact count: `SELECT count(*)::int … WHERE tenant_id = $1 …`. */
export async function countOf(sql: string, params: readonly unknown[]): Promise<number> {
  return Number(await db.value(sql, params));
}

/** The principal ids of finance and zero-role: nothing either sends may carry their name. */
export async function outsiderIds(tenant: Tenant): Promise<string[]> {
  return [await roleId(tenant, 'finance'), await roleId(tenant, 'zero')];
}

export async function linksOf(tenant: Tenant, principal: string, kind: 'client' | 'vendor', subjectId: string): Promise<number> {
  return Number(
    await db.value(
      `SELECT count(*)::int FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2 AND subject_kind = $3 AND subject_id = $4`,
      [tenant.id, principal, kind, subjectId],
    ),
  );
}

// ------------------------------------------------------------- the page --

/** A `Section` card by the start of its h2 (a sub, when there is one, follows the title inside the h2). */
export function section(page: Page, title: string, exact = false): Locator {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}${exact ? '\\s*$' : ''}`);
  return page.locator('section.card').filter({ has: page.locator('h2.ct').filter({ hasText: re }) });
}

/** The form (inside `scope`) whose submit button reads `submitLabel` now; pinned by position so it survives the pending label. */
export async function formBy(scope: Locator, submitLabel: string): Promise<Locator> {
  // Only `Form` components (they carry `.actions`): a row's bare revoke/retire
  // forms appear and vanish as access is granted, and would shift the position.
  const forms = scope.locator('form:has(> .actions)');
  await expect(forms.first()).toBeAttached();
  const labels = await forms.evaluateAll((fs) => fs.map((f) => (f.querySelector(':scope > .actions button[type=submit]')?.textContent ?? '').trim()));
  const i = labels.indexOf(submitLabel);
  if (i < 0) throw new Error(`no form with a "${submitLabel}" button here; found: ${labels.join(' | ')}`);
  return forms.nth(i);
}

export function submitOf(form: Locator): Locator {
  return form.locator(':scope > .actions button[type=submit]');
}

/** A control inside a scope by its form name (several forms on one page reuse the same ids). */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The refusal banner inside a form (`Notice tone="bad"`). */
export function alertIn(form: Locator): Locator {
  return form.getByRole('alert');
}

/** The success notice inside a form (`Notice tone="neutral"`, `role="note"`). */
export function okIn(form: Locator): Locator {
  return form.locator('.notice[role="note"]');
}

/** Wait until a submitted form has answered: its banner, its success notice, or Next's error page. */
export async function waitAnswered(page: Page, form: Locator): Promise<void> {
  await expect(alertIn(form).or(okIn(form)).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

/** Fail, naming the crash, if the server action threw and Next replaced the page (the log's root cause 3). */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(
    await page.getByText(ERROR_PAGE).count(),
    "the server action threw: the page was replaced by Next's error page (root cause 3: the contract refused the body before it was sent)",
  ).toBe(0);
}

export async function expectAnswered(page: Page, form: Locator): Promise<void> {
  await waitAnswered(page, form);
  await expectNoCrash(page);
}

/** Switch off the browser's own checks, so a value reaches the server action (the plan's "forced"). */
export async function force(form: Locator): Promise<void> {
  await formHydrated(form);
  await form.evaluate((f) => {
    f.setAttribute('novalidate', '');
    for (const el of Array.from(f.querySelectorAll('[required]'))) el.removeAttribute('required');
  });
}

/** Make a `type=number` (or `type=email`) input plain text, so words can be typed into it. */
export async function forceText(input: Locator, value: string): Promise<void> {
  await formHydrated(input);
  await input.evaluate((el, v) => {
    const i = el as HTMLInputElement;
    i.type = 'text';
    i.value = v;
  }, value);
  expect(await input.evaluate((el) => [(el as HTMLInputElement).type, (el as HTMLInputElement).value])).toEqual(['text', value]);
}

/** Rewrite the value of an option (or a radio) in place, as a person with the developer tools would. */
export async function tamperValue(el: Locator, value: string): Promise<void> {
  await formHydrated(el);
  await el.evaluate((node, v) => {
    (node as HTMLInputElement | HTMLOptionElement).value = v;
  }, value);
}

/** Hold every server-action POST to `path` for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, path: string, ms = 1_000): Promise<void> {
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

/** Count the server-action POSTs the page sends from now on (E7: "saves once" means one request). */
export function countActions(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) n += 1;
  });
  return () => n;
}

/** Double-click a submit and hold its answer, asserting the pending state and that one request went. */
export async function doubleSubmit(page: Page, form: Locator, path: string, pendingLabel: string): Promise<() => number> {
  const sent = countActions(page);
  await holdActions(page, path, 1_000);
  await submitOf(form).dblclick();
  const pending = form.getByRole('button', { name: pendingLabel });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  await expectAnswered(page, form);
  // proves a NEGATIVE: that no second request follows once the first has answered
  await page.waitForTimeout(1_500);
  return sent;
}

// ------------------------------------------------------------ N-01 (E4) --

/**
 * The drawn half of an E4 row. Plainly (outside `bug()`): nothing. Symptom
 * (N-01): the form is drawn and its submit is offered; pressing it is refused
 * by the server. Fixed: the page is a Refusal titled `fixedTitle` ("Refused"
 * for an action not held, "Not here" for a module off) and no form is drawn.
 */
export async function n01(
  page: Page,
  path: string,
  submitLabel: string,
  fixedTitle: 'Refused' | 'Not here',
  press?: (form: Locator) => Promise<void>,
  /** How many such forms the page (or `within`) draws today. */
  drawnToday = 1,
  /**
   * Count inside one part of the page — the test's own row — rather than across
   * a list the pool's other specs are adding rows to at the same time.
   */
  within?: (p: Page) => Locator,
): Promise<void> {
  await page.goto(path);
  await expectNoCrash(page);
  const where = within === undefined ? page.locator('body') : within(page);
  const submit = where.locator('form > .actions button[type=submit]').filter({ hasText: new RegExp(`^${submitLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });
  await expect(submit.first().or(page.getByText(fixedTitle, { exact: true })).first()).toBeVisible();
  const drawn = await submit.count();
  await bug('N-01', {
    symptom: async () => {
      expect(drawn, `the "${submitLabel}" form is drawn for a login that may not use it`).toBe(drawnToday);
      if (press !== undefined) {
        await press(page.locator('form:has(> .actions)').filter({ has: page.getByRole('button', { name: submitLabel, exact: true }) }).first());
      }
    },
    fixed: async () => {
      await expect(page.getByText(fixedTitle, { exact: true }).first()).toBeVisible();
      expect(drawn).toBe(0);
    },
  });
}

/** Press a drawn form's submit and expect the server's refusal banner (not a crash, not a success). */
export async function pressRefused(page: Page, form: Locator, message?: string | RegExp): Promise<void> {
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toHaveCount(0);
  await expect(alertIn(form)).toContainText(message ?? 'Nothing was saved.');
}

// ------------------------------------------------- root cause 3 (CF-PRJ-12) --

/**
 * A value the contract refuses crashes the page instead of being refused
 * (`packages/contracts/src/api/client.ts:152` parses the body before its try
 * block). Review rule 6: such a row is
 * `bug('CF-PRJ-12')`. Symptom: Next's error page, and nothing written.
 * Fixed: a refusal naming the field, the page still there, the input kept
 * (once CF-CRM-09, the form reset, is closed too), and nothing written.
 */
export async function crashInstance(
  page: Page,
  form: Locator,
  o: {
    readonly refusal: string | RegExp;
    readonly unchanged: () => Promise<void>;
    readonly kept?: () => Promise<void>;
  },
): Promise<void> {
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(crashed, "Next's error page replaces the settings page").toBe(true);
      await o.unchanged();
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText(o.refusal, { ignoreCase: true });
      if (o.kept !== undefined && !isOpen('CF-CRM-09')) await o.kept();
      await o.unchanged();
    },
  });
}

/**
 * An E8 row whose prescribed trigger is a value the contract refuses: today the
 * page crashes (CF-PRJ-12), so there is no refusal to watch the form reset on.
 * Symptom: the error page, and nothing written. Fixed: the refusal is shown and
 * nothing is written — and then the E8 question itself, CF-CRM-09: the typed
 * values are wiped (its symptom) or survive (its fix).
 */
export async function crashThenReset(
  page: Page,
  form: Locator,
  o: {
    readonly refusal: string | RegExp;
    readonly unchanged: () => Promise<void>;
    readonly read: () => Promise<unknown>;
    readonly reset: unknown;
    readonly typed: unknown;
  },
): Promise<void> {
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(crashed, "Next's error page replaces the settings page").toBe(true);
      await o.unchanged();
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText(o.refusal, { ignoreCase: true });
      await o.unchanged();
      const now = await o.read();
      await bug('CF-CRM-09', {
        symptom: async () => {
          expect(now).toEqual(o.reset);
        },
        fixed: async () => {
          expect(now).toEqual(o.typed);
        },
      });
    },
  });
}

/** The side navigation's link texts, in order (`aside nav[aria-label=Main]`). */
export async function mainNav(page: Page): Promise<string[]> {
  // attached, not visible: a login entitled to nothing gets an empty nav, which the browser draws as hidden
  await expect(page.locator('nav.side-nav[aria-label="Main"]')).toBeAttached();
  return (await page.locator('nav.side-nav[aria-label="Main"] .nav-t').allTextContents()).map((t) => t.trim());
}

export type { Api, Row };
