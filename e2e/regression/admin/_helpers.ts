import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { expect, type Locator, type Page } from '@playwright/test';
import { DEMO_TENANTS, PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { api, expectStatus, type ApiResponse } from '../support/api';
import { db, grantsVersion } from '../support/db';
import { isOpen } from '../support/known-bugs';
import { RUN } from '../support/env';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-ADM (`apps/admin`, the platform back office, and
 * `/platform/v1`).
 *
 * Three things shape everything here:
 *
 * - **The lists are deployment-wide.** Organisations and provisioning events
 *   are every tenant on the stack, and the other modules' agents provision
 *   tenants of their own all the time. So a count is read from the database
 *   before and after the page renders, and the page's figure must be one of
 *   the values in that bracket; a "first line" is located by the number of
 *   newer events in the database, never assumed.
 * - **Provisioning is capped at 10 attempts a minute per API process**
 *   (`services/host/src/api/platform.ts:180-181`), shared with everyone.
 *   `provisionSlot()` waits for a quiet window and every create — UI or API —
 *   retries on "Too many provisioning attempts". Throttled attempts are not
 *   counted by the limiter, so a retry costs nothing.
 * - **The database is reused across runs**, and `principal_lookup.external_id`
 *   is unique deployment-wide. So every slug and every administrator address a
 *   test provisions carries `RUNTAG`.
 */

export const OPERATOR = PLATFORM_OPERATOR.email;

const [BHITARANG, SAMARACHANA] = DEMO_TENANTS as unknown as [DemoTenantShape, DemoTenantShape];
interface DemoTenantShape {
  readonly slug: string;
  readonly legalName: string;
  readonly appOrigin: string;
  readonly admin: { readonly email: string };
  readonly vendorPortal: { readonly email: string };
  readonly clientPortal: { readonly email: string };
}
export { BHITARANG, SAMARACHANA };

/** Seeded demo principals of Bhitarang (read-only use). */
export const SHALINI = BHITARANG.admin.email;
export const BIDISHA = BHITARANG.vendorPortal.email;
export const ELIZABETH = BHITARANG.clientPortal.email;

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = /We can.t reach Construct-O-Genie right now/;

export const PLATFORM_REFUSAL = 'This is the platform console.';
/** `tenancy.provision_tenant`'s one refusal detail, for a duplicate slug and a reused administrator alike. */
export const REFUSED_DETAIL = 'that slug or administrator is already in use';
export const REFUSED_MESSAGE = `That organisation could not be created: ${REFUSED_DETAIL}.`;
export const THROTTLED = 'Too many provisioning attempts. Try again shortly.';
export const SIGN_IN_REFUSED = 'That credential does not open this portal.';

/**
 * Six hex characters from `RUN`, which the runner sets once for every worker
 * of an invocation (seconds plus a random suffix, `support/env.ts`), so two
 * runs never share a slug or an administrator address. Six, not more: the
 * longest slug built from it (`rg-adm-intruder-client-<tag>`) must stay
 * inside the platform's 40 characters.
 */
export const RUNTAG = createHash('sha256').update(RUN).digest('hex').slice(0, 6);

export function slugFor(base: string): string {
  return `rg-adm-${base}-${RUNTAG}`;
}

/** An administrator address unique to the run, keeping the plan's domain. */
export function adminAddress(local: string, domain: string): string {
  return `${local}.${RUNTAG}@${domain}`;
}

export interface NewOrganisation {
  readonly slug: string;
  readonly legalName: string;
  readonly appOrigin: string;
  readonly adminEmail: string;
  readonly adminExternalId: string;
}

// ------------------------------------------------------------- database --

let operatorId: string | null = null;

/** The seeded platform principal's id, for `tenancy.list_tenants($1)` and `list_provisioning_events($1)`. */
export async function operatorPrincipalId(): Promise<string> {
  operatorId ??= String(await db.value(`SELECT id FROM tenancy.platform_principals WHERE external_id = $1`, [OPERATOR]));
  return operatorId;
}

export async function organisationCount(): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM tenancy.list_tenants($1)`, [await operatorPrincipalId()]));
}

export async function eventCount(): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM tenancy.list_provisioning_events($1)`, [await operatorPrincipalId()]));
}

/** Every integer from `a` to `b`: the values a deployment-wide count may have had while the page rendered. */
export function bracket(a: number, b: number): number[] {
  const out: number[] = [];
  for (let n = Math.min(a, b); n <= Math.max(a, b); n += 1) out.push(n);
  return out;
}

export async function tenantBySlug(slug: string): Promise<{ id: string; status: string } | undefined> {
  const row = await db.maybe(`SELECT id, status FROM tenancy.tenants WHERE slug = $1`, [slug]);
  return row === undefined ? undefined : { id: String(row['id']), status: String(row['status']) };
}

export async function tenantRowCount(slug: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM tenancy.tenants WHERE slug = $1`, [slug]));
}

export async function eventsFor(slug: string): Promise<Array<{ outcome: string; detail: string }>> {
  const rows = await db.many(`SELECT outcome, detail FROM tenancy.provisioning_events WHERE slug = $1 ORDER BY occurred_at`, [slug]);
  return rows.map((r) => ({ outcome: String(r['outcome']), detail: String(r['detail']) }));
}

/** The directory row the console reads, with its instants as the API's `::text` gives them. */
export async function directoryRow(tenantId: string): Promise<{ plan: string | null; lastActive: string | null; legalName: string; appOrigin: string | null }> {
  const r = await db.one(
    `SELECT plan, legal_name, app_origin, last_active_at::text AS last_active FROM tenancy.tenant_directory WHERE tenant_id = $1`,
    [tenantId],
  );
  return {
    plan: r['plan'] === null ? null : String(r['plan']),
    lastActive: r['last_active'] === null ? null : String(r['last_active']),
    legalName: String(r['legal_name']),
    appOrigin: r['app_origin'] === null ? null : String(r['app_origin']),
  };
}

/**
 * The calendar day the console prints for an instant column, as SQL.
 *
 * CF-RG-03: the console prints `slice(0, 10)` of the instant's `::text` in the
 * database's UTC session — the UTC day, which is not India's between 18:30 and
 * 24:00 UTC. While CF-RG-03 is open the expected day is the UTC one (what the
 * product does); once it is closed, the IST one (what it should do).
 */
export function consoleDay(column: string): string {
  return isOpen('CF-RG-03')
    ? `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`
    : `to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;
}

export async function planOf(tenantId: string): Promise<string | null> {
  return (await directoryRow(tenantId)).plan;
}

// -------------------------------------------------------- provisioning --

/**
 * Wait for a quiet provisioning window before an attempt.
 *
 * The limiter is inside the API process and cannot be read, so the database's
 * own record of recent attempts stands in for it (throttled attempts are not
 * recorded, and not counted either). Up to 90 s: that is how long the window
 * can take to drain when the other modules are provisioning their tenants.
 */
export async function provisionSlot(): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const recent = Number(
      await db.value(`SELECT count(*)::int FROM tenancy.provisioning_events WHERE occurred_at > now() - interval '60 seconds'`),
    );
    if (recent <= 6 || Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 3_000));
  }
}

/**
 * `POST /platform/v1/tenants` as the operator, retried while throttled. Any
 * other answer — 201, a 409 refusal, a 400 — is returned for the test to judge.
 */
export async function provisionViaApi(org: NewOrganisation): Promise<ApiResponse<{ tenantId?: string; principalId?: string; slug?: string; code?: string; message?: string }>> {
  const operator = api(OPERATOR);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await provisionSlot();
    const res = await operator.post<{ tenantId?: string; principalId?: string; slug?: string; code?: string; message?: string }>('/platform/v1/tenants', org);
    if (res.status === 409 && res.text.includes(THROTTLED)) {
      // throttled by someone else's attempts: not counted, so waiting and retrying is free
      await new Promise((r) => setTimeout(r, 7_000));
      continue;
    }
    return res;
  }
  throw new Error(`provisioning ${org.slug}: still throttled after 20 attempts`);
}

/** An organisation that must exist for the test (created through the API if an earlier test did not). */
export async function ensureOrganisation(org: NewOrganisation): Promise<string> {
  const found = await tenantBySlug(org.slug);
  if (found !== undefined) return found.id;
  const res = await provisionViaApi(org);
  return String(expectStatus(res, 201, `provision ${org.slug}`).tenantId);
}

/**
 * At least `n` organisations on the deployment, for the paging rows. The plan
 * has `global-setup` pad with `rg-pad-nn` tenants; the shared setup does not,
 * so this module pads for itself, through the support provisioner.
 */
export async function ensureOrganisations(n: number): Promise<void> {
  let count = await organisationCount();
  for (let i = 0; count < n && i < 60; i += 1) {
    await provisionTenant(`admin pad ${String(i)} ${RUNTAG}`, ['admin']);
    count = await organisationCount();
  }
  if (count < n) throw new Error(`could not reach ${String(n)} organisations (have ${String(count)})`);
}

// ---------------------------------------------------------------- page --

function section(page: Page, title: RegExp): Locator {
  return page.locator('section.card').filter({ has: page.locator('h2.ct', { hasText: title }) });
}

export const orgSection = (page: Page): Locator => section(page, /^Organisations/);
export const planSection = (page: Page): Locator => section(page, /^Plan/);
export const newOrgSection = (page: Page): Locator => section(page, /^New organisation/);
export const eventsSection = (page: Page): Locator => section(page, /^Provisioning events/);

export const planForm = (page: Page): Locator => planSection(page).locator('form');
export const provisionForm = (page: Page): Locator => page.locator('#new-organisation form');

export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** The table row whose sub line starts with the slug. */
export function orgRow(page: Page, slug: string): Locator {
  return orgSection(page)
    .locator('tbody tr')
    .filter({ has: page.locator('td[data-p="1"] span.sub', { hasText: new RegExp(`^${slug} ·`) }) });
}

export function pagerCount(scope: Locator): Locator {
  return scope.locator('.pager .count');
}

export function nextLink(scope: Locator): Locator {
  return scope.locator('.pager a[aria-label="Next page"]');
}

export function prevLink(scope: Locator): Locator {
  return scope.locator('.pager a[aria-label="Previous page"]');
}

/** Follow the Organisations "Next page" link until `found` holds, or fail at the last page. */
async function pageOrganisationsUntil(page: Page, found: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (await found()) return;
    const next = nextLink(orgSection(page));
    const href = (await next.count()) === 0 ? null : await next.getAttribute('href');
    if (href === null) throw new Error(`${what} is on no Organisations page`);
    // navigate to the link's own href: waiting on a URL pattern after a click
    // resolves at once from page 2 on, and reads the page being left
    await page.goto(href);
  }
  throw new Error(`${what}: gave up after 40 pages`);
}

/** Page the Organisations table until the row for `slug` is shown; returns it. */
export async function findOrgRow(page: Page, slug: string): Promise<Locator> {
  await pageOrganisationsUntil(page, async () => (await orgRow(page, slug).count()) === 1, `organisation ${slug}`);
  return orgRow(page, slug);
}

/**
 * Open `/` on the Organisations page whose Plan picker offers `tenantId`
 * (CF-PTL-14: the picker offers only the organisations on the current table
 * page, and a pooled tenant is well past page 1).
 */
export async function openPlanFor(page: Page, tenantId: string): Promise<Locator> {
  await page.goto('/');
  const option = field(planForm(page), 'tenantId').locator(`option[value="${tenantId}"]`);
  await pageOrganisationsUntil(page, async () => (await option.count()) === 1, `the Plan option for ${tenantId}`);
  return planForm(page);
}

/** Read a table row's four cells as the operator sees them. */
export async function rowCells(row: Locator): Promise<{ legalName: string; sub: string; plan: string; planTitle: string | null; tally: string; lastActive: string }> {
  const first = row.locator('td[data-p="1"]');
  const legalName = await first.evaluate((td) => (td.childNodes[0]?.textContent ?? '').trim());
  const sub = (await first.locator('span.sub').innerText()).trim();
  const planCell = row.locator('td[data-p="2"]');
  const absent = planCell.locator('span.muted[title]');
  const planTitle = (await absent.count()) === 1 ? await absent.getAttribute('title') : null;
  return {
    legalName,
    sub,
    plan: (await planCell.innerText()).trim(),
    planTitle,
    tally: (await row.locator('td[data-p="3"]').innerText()).trim(),
    lastActive: (await row.locator('td[data-p="4"]').innerText()).trim(),
  };
}

export async function fillOrganisation(form: Locator, org: NewOrganisation): Promise<void> {
  await field(form, 'slug').fill(org.slug);
  await field(form, 'legalName').fill(org.legalName);
  await field(form, 'appOrigin').fill(org.appOrigin);
  await field(form, 'adminEmail').fill(org.adminEmail);
  await field(form, 'adminExternalId').fill(org.adminExternalId);
}

export async function formValues(form: Locator, names: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const n of names) out[n] = await field(form, n).inputValue();
  return out;
}

export const ORG_FIELDS = ['slug', 'legalName', 'appOrigin', 'adminEmail', 'adminExternalId'] as const;

/** Wait until a submitted form has answered: its success notice, its refusal banner, or Next's error page. */
export async function waitAnswered(page: Page, form: Locator): Promise<void> {
  await expect(form.getByRole('note').or(form.getByRole('alert')).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

/**
 * Create an organisation through the New organisation form, retrying while the
 * platform throttles (the refused form is wiped, CF-PTL-12, so it is refilled).
 * Returns the form, answered with anything but the throttle.
 */
export async function createThroughForm(page: Page, org: NewOrganisation, beforeSubmit?: () => Promise<void>): Promise<Locator> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await provisionSlot();
    // a test that reads the page before its attempt reads it again after a throttle reload
    if (beforeSubmit !== undefined) await beforeSubmit();
    const form = provisionForm(page);
    await fillOrganisation(form, org);
    await form.getByRole('button', { name: 'Create organisation' }).click();
    await waitAnswered(page, form);
    const alert = form.getByRole('alert');
    if ((await alert.count()) === 1 && (await alert.innerText()).includes(THROTTLED)) {
      // throttled by other modules' provisioning: not counted by the limiter, so retrying is free
      await new Promise((r) => setTimeout(r, 7_000));
      await page.reload();
      continue;
    }
    return form;
  }
  throw new Error(`creating ${org.slug} through the form: still throttled after 12 attempts`);
}

/** The Provisioning events list's lines, in order: "<slug> — created|refused", the small text and the date. */
export async function eventLines(page: Page): Promise<Array<{ head: string; small: string; date: string }>> {
  // the loading skeleton draws the same heading and no events: this line is only on the page once it has been read
  await expect(eventsSection(page).locator('h2.ct .sub')).toHaveText('every attempt is recorded');
  return eventsSection(page)
    .locator('ul.list > li')
    .evaluateAll((lis) =>
      lis.map((li) => {
        const div = li.querySelector('div');
        const small = div?.querySelector('small')?.textContent ?? '';
        const whole = div?.textContent ?? '';
        return {
          head: whole.slice(0, whole.length - small.length).trim(),
          small: small.trim(),
          date: (li.querySelector('span.muted')?.textContent ?? '').trim(),
        };
      }),
    );
}

/** How many events are newer than the latest one for `slug`: the index its line must have on page 1. */
export async function eventsNewerThan(slug: string): Promise<number> {
  return Number(
    await db.value(
      `SELECT count(*)::int FROM tenancy.provisioning_events
        WHERE occurred_at > (SELECT max(occurred_at) FROM tenancy.provisioning_events WHERE slug = $1)`,
      [slug],
    ),
  );
}

// ------------------------------------------------------------- routing --

/** Hold every POST of this page for `ms`, so a pending state can be seen. */
export async function holdPosts(page: Page, ms = 1_500): Promise<void> {
  await page.route('**/*', async (route) => {
    if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  });
}

/**
 * Prove that no server-action POST leaves the page within `ms`. The wait is
 * the assertion: a browser-refused submit sends nothing, so there is no event
 * to wait for instead.
 */
export async function expectNoPost(page: Page, act: () => Promise<void>, ms = 2_000): Promise<void> {
  let posted = false;
  const listener = (req: { method(): string }): void => {
    if (req.method() === 'POST') posted = true;
  };
  page.on('request', listener);
  await act();
  await page.waitForTimeout(ms); // proving absence: nothing to wait for but time
  page.off('request', listener);
  expect(posted, 'a POST left the page although the browser should have refused the submit').toBe(false);
}

// ------------------------------------------------------------- exports --

export interface ExportView {
  readonly export: {
    readonly id: string;
    readonly state: 'queued' | 'exporting' | 'exported' | 'failed';
    readonly checksum: string | null;
    readonly sizeBytes: string | null;
    readonly tables: Record<string, number> | null;
  };
  readonly download: { readonly url: string } | null;
}

export async function requestExport(tenantId: string): Promise<ExportView> {
  return expectStatus(await api(OPERATOR).post<ExportView>(`/platform/v1/tenants/${tenantId}/exports`), 202, `export ${tenantId}`);
}

/**
 * Poll the export until the worker has finished it. The job is asynchronous
 * by design (pg-boss); 90 s covers a worker busy with the other modules' renders.
 */
export async function waitExported(tenantId: string, exportId: string): Promise<ExportView> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const view = expectStatus(await api(OPERATOR).get<ExportView>(`/platform/v1/tenants/${tenantId}/exports/${exportId}`), 200, `read export ${exportId}`);
    if (view.export.state === 'exported' || view.export.state === 'failed' || Date.now() > deadline) return view;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

export async function download(url: string): Promise<{ bytes: Buffer; disposition: string | null; status: number }> {
  const res = await fetch(url);
  return { bytes: Buffer.from(await res.arrayBuffer()), disposition: res.headers.get('content-disposition'), status: res.status };
}

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
}

/** Read a zip (no zip64, stored or deflated), for opening an export. */
export function readZip(buf: Buffer): ZipEntry[] {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('zip: no end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('zip: malformed central directory');
    const method = buf.readUInt16LE(at + 10);
    const packedSize = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(start, start + packedSize);
    out.push({ name, data: method === 8 ? inflateRawSync(packed) : Buffer.from(packed) });
  }
  return out;
}

export type JsonRow = Record<string, unknown>;

export function tableRows(entries: readonly ZipEntry[], name: string): JsonRow[] {
  const entry = entries.find((e) => e.name === `${name}.json`);
  if (entry === undefined) throw new Error(`the export has no ${name}.json`);
  return JSON.parse(entry.data.toString('utf8')) as JsonRow[];
}

// ------------------------------------------------------------ builders --

export async function makeVendor(tenant: Tenant, testId: string, suffix = ''): Promise<{ id: string; code: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode(`VEN${suffix}`, `${testId}${suffix}`, 40);
  const v = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name: uniqueName(`Lepankar Paints and Coatings${suffix}`, testId),
      code,
      gstin: gstin(`${testId}:${suffix}:${RUN}`),
      pan: pan(`${testId}:${suffix}:${RUN}`),
    }),
    201,
    `create vendor ${code}`,
  );
  return { id: v.id, code };
}

export async function makeProject(tenant: Tenant, testId: string, suffix = ''): Promise<{ id: string; code: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode(`HSR${suffix}`, `${testId}${suffix}`, 32);
  const p = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', {
      code,
      name: uniqueName('HSR Layout clinic fit-out', `${testId}${suffix}`),
      clientName: 'Anuvanshik Lifesciences Private Limited',
    }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code };
}

/** A draft order of one line, raised by the tenant's proc user. Returns its id and server-computed taxable paise. */
export async function makePurchaseOrder(
  tenant: Tenant,
  vendorId: string,
  projectId: string,
  key: string,
  line: { description: string; quantityWhole: number; unitRate: string },
): Promise<{ id: string; number: string; taxable: string }> {
  const proc = api(userOf(tenant, 'proc'));
  const po = expectStatus(
    await proc.post<{ id: string; number: string; taxable: string }>(
      '/api/v1/purchase-orders',
      { vendorId, projectId, lines: [{ description: line.description, hsnSac: '3208', quantityWhole: line.quantityWhole, quantityMillionths: 0, unitRate: line.unitRate, gstRate: 1800 }] },
      { idempotencyKey: `rg.adm.${key}.${RUN}.${RUNTAG}` },
    ),
    201,
    `raise order ${key}`,
  );
  return po;
}

/** A vendor-portal login in the tenant: a vendor record, then the invitation, redeemed and linked. */
export async function vendorLogin(tenant: Tenant, testId: string): Promise<{ email: string; principalId: string }> {
  const vendor = await makeVendor(tenant, testId, 'V');
  return portalLogin(tenant, 'vendor', vendor.id, `Lepankar ${uniqueCode('V', testId)}`);
}

/** A client-portal login in the tenant, linked to a fresh project. */
export async function clientLogin(tenant: Tenant, testId: string): Promise<{ email: string; principalId: string }> {
  const project = await makeProject(tenant, testId, 'C');
  return portalLogin(tenant, 'client', project.id, `Anuvanshik ${uniqueCode('C', testId)}`);
}

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

/** A one-page PDF, synthetic, so the vault's signature check accepts it. */
function syntheticPdf(title: string): Buffer {
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/**
 * Store one document in the tenant's vault as its administrator. The
 * administrator role does not hold `upload_document` by default, so it is lent
 * for the one upload and put back, as the seed's `lendUpload` does.
 */
export async function uploadDocument(tenant: Tenant, entity: { entityType: string; entityId: string; projectId?: string }, fileName: string): Promise<{ id: string; objectKey: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const roles = expectStatus(await admin.get<{ items: Array<{ key: string; modules: string[]; actions: string[] }> }>('/api/v1/identity/roles'), 200, 'read roles');
  const role = roles.items.find((r) => r.key === 'admin');
  if (role === undefined) throw new Error('the tenant has no administrator role');
  const lent = !role.actions.includes('upload_document');
  if (lent) {
    expectStatus(await admin.put('/api/v1/identity/roles/admin/grants', { modules: role.modules, actions: [...role.actions, 'upload_document'], expectedGrantsVersion: await grantsVersion(tenant.id, 'admin') }), [200, 204], 'lend upload_document');
  }
  try {
    const bytes = syntheticPdf(fileName);
    const form = expectStatus(
      await admin.post<{ objectKey: string; url: string; fields: Record<string, string> }>('/api/v1/workflow/documents/uploads', {
        fileName,
        contentType: 'application/pdf',
        sizeBytes: bytes.length,
      }),
      [200, 201],
      'start upload',
    );
    const body = new FormData();
    for (const [name, value] of Object.entries(form.fields)) body.append(name, value);
    body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
    const stored = await fetch(form.url, { method: 'POST', body });
    if (!stored.ok) throw new Error(`storage refused the upload: ${String(stored.status)} ${(await stored.text()).slice(0, 200)}`);
    const doc = expectStatus(
      await admin.post<{ id: string; objectKey: string }>('/api/v1/workflow/documents', {
        objectKey: form.objectKey,
        entityType: entity.entityType,
        entityId: entity.entityId,
        fileName,
        ...(entity.projectId === undefined ? {} : { projectId: entity.projectId }),
      }),
      [200, 201],
      'register document',
    );
    return doc;
  } finally {
    if (lent) expectStatus(await admin.put('/api/v1/identity/roles/admin/grants', { modules: role.modules, actions: role.actions, expectedGrantsVersion: await grantsVersion(tenant.id, 'admin') }), [200, 204], 'restore grants');
  }
}

/**
 * A tenant of this spec's own, provisioned once per worker, for a test that
 * breaks a whole tenant (a suspended one) or must not share its plan with the
 * UI plan tests. The worker index keeps the slug unique after a restart.
 */
export function ownTenantOnce(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`admin ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')} ${RUNTAG}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}
