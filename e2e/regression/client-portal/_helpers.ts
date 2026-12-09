import { expect, type Locator, type Page } from '@playwright/test';
import { bug, isOpen } from '../support/known-bugs';
import { expectStatus, type Api, saveOverRead } from '../support/api';
import { attachSignedApproval } from '../support/evidence';
import { db, type Row, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { elementHydrated } from '../support/hydration';
import { email, gstin, pan, todayIST, uniqueCode, uniqueName, isoDate } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { asApi, expectApiNotThrottled, testAddress } from '../orders/_helpers';
import { moveTo, raiseCO, waitingCO, type ChangeOrderWire, type ProjectWire } from '../variations/_helpers';

/**
 * Module-local helpers for T-CP: the client portal (`apps/client-portal`, port
 * 3003, cookie `__Host-cog_client_session`) and `/api/v1/portal/client/*`.
 *
 * **Plan deviations written once, here.**
 *
 * - **Projects are made per test; logins are per worker.** The plan names one shared
 *   fixture (PA, PB, PC, CA, CB, CM, CU). The pooled `client-portal` tenant
 *   survives `--reuse` runs and is shared by every worker, so each test builds
 *   the projects, change orders and invoices it needs, with unique codes and names
 *   (`uniqueCode`, `uniqueName`); the client logins are personas reused per worker (next bullet).
 *   The login's DISPLAY name is the plan's literal ("Rukmini Menon"), so the
 *   bar's "Account menu for Rukmini Menon" and the signatory are the plan's.
 *   Project and invoice numbers are unique per project or tenant, so the
 *   number the screen prints is read from the API, never written as the plan's
 *   literal (`AND-01`, `INV/2026-27/0001`); change-order numbers are per
 *   project, so the plan's `CO-03` and so on are kept.
 * - **Client logins are reused, not minted per test** (`clientLogin`): the platform accepts 30 invitations per tenant per
 *   hour, far fewer than 58 rows need. A persona is invited and redeemed once per worker and then re-pointed at the projects
 *   each test builds. Tests share nothing else: every project, change order and invoice is the test's own.
 * - **Logins are made with the test's own rate-limit address** (`asApi`,
 *   `orders/_helpers.ts`): the invitation, the redemption and the link all
 *   carry `x-cog-browser-address` and the server key, instead of
 *   `support/tenants.ts` `portalLogin`, which calls from the runner's address.
 *   Personas are keyed by `TEST_PARALLEL_INDEX`, so a worker restarted after a failure finds its own. One run of this
 *   folder at a time: two concurrent runs would share a persona and re-point each other's links.
 * - **Setup roles.** Projects, change orders and links are made by `admin` (the plan names an admin for the staff API),
 *   who also sets the company profile (a GSTIN in state 27) and loads the provisional statutory values once per worker
 *   (`ensureInvoicing`),
 *   invoices, receipts and cancellations by `finance`, documents by `accountant` (the admin cannot upload), the design brief
 *   and deliverable of T-CP-054 by `designer`, and the staff screens of T-CP-056 and 057 are driven as `manager`. None of
 *   them is a role the plan's fixed branch refuses.
 * - **The seeded clients** (Elizabeth Kuriakose on ANU-01; Nandini Rathore, who the plan puts on SUK-01 but the seed links
 *   to LIP-01, CF-RG-78) are read-only, as the plan says: nothing here clicks Approve as them.
 * - **Money is printed with an ASCII hyphen** for a credit (`-₹25,000.00`), where the plan writes U+2212 (`−₹25,000.00`). The
 *   assertions use the product's actual output.
 * - **CF-PTL-07 is fixed** (2026-10-21, CF-RG-29): a decision through another
 *   project's URL is 404 "Not here.", for a foreign variation, wrong version or not.
 */

// ------------------------------------------------------------- constants --

export const CP = '/api/v1/portal/client';
/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
export const UNREACHABLE_TITLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved.';
export const CLIENT_NAME = 'Anantya Diagnostics Private Limited';
export const PA_NAME = 'Anantya Diagnostics — level 3 pathology lab fit-out';
/** What every portal screen draws when the layout's `whoami` is refused. */
export const WHOAMI_500_TITLE = 'The server could not answer';
/** A project's original value: ₹6,40,00,000.00. */
export const PA_ORIGINAL = '6400000000';

export const CO03 = { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' } as const; // +₹47,200.00
export const CO01 = { number: 'CO-01', title: 'Omission, client removed the terrace pergola', costImpact: '-1850000' } as const; // −₹18,500.00
export const CO02 = { number: 'CO-02', title: 'Specification change at no commercial effect', costImpact: '0' } as const;

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, mail: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, mail]));
}

/** The staff API as a role of the tenant, filed under the running test's own rate-limit address. */
export function staff(tenant: Tenant, role: Role): Api {
  return asApi(userOf(tenant, role));
}

/** A client login's API (the same address). */
export function asClient(credential: string): Api {
  return asApi(credential);
}

export { expectApiNotThrottled, testAddress };

// -------------------------------------------------------- the tenant's setup --

let configured: Promise<void> | null = null;

/**
 * The company profile (GSTIN in state 27, Maharashtra) and the provisional
 * statutory values an invoice needs, set once per worker. Both are idempotent
 * (`PUT` replaces with the same values, the catalogue loads only what is
 * missing); two workers racing the catalogue can see a 409 or a unique
 * violation, so a failed attempt is retried after the other has finished.
 */
export function ensureInvoicing(tenant: Tenant): Promise<void> {
  configured ??= (async () => {
    const admin = staff(tenant, 'admin');
    const seed = `${tenant.slug}:company`;
    // another worker can save this tenant's profile between the read and the save: read again and save again
    expectStatus(
      await saveOverRead(() => companyVersion(tenant.id), (expectedVersion) =>
        admin.put('/api/v1/settings/company', { expectedVersion, gstin: gstin(seed, '27'), pan: pan(seed, 'C'), cin: '', tan: '' }),
      ),
      200,
      'company profile',
    );
    let last = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const loaded = await admin.post('/api/v1/settings/tax/statutory-values', {});
      last = loaded.status;
      if (last === 200 || last === 201 || last === 409) return;
      await new Promise((r) => setTimeout(r, 1_500));
    }
    throw new Error(`load statutory values: still ${String(last)} after 5 attempts`);
  })();
  // a rejected attempt is not kept: the next test in the worker tries again
  configured.catch(() => {
    configured = null;
  });
  return configured;
}

// ------------------------------------------------------------- projects --

export interface Proj {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
}

/**
 * A project of this test's own, in progress. `original` is the plan's
 * ₹6,40,00,000 unless `null` (a project with no value, PC).
 */
export async function makeProject(
  tenant: Tenant,
  testId: string,
  o: { suffix?: string; original?: string | null; clientName?: string; name?: string; prefix?: string } = {},
): Promise<Proj> {
  const admin = staff(tenant, 'admin');
  const key = `${testId}${o.suffix ?? ''}`;
  const code = uniqueCode(o.prefix ?? 'AND', key, 32);
  const name = uniqueName(o.name ?? PA_NAME, key);
  const clientName = o.clientName ?? CLIENT_NAME;
  const original = o.original === undefined ? PA_ORIGINAL : o.original;
  const created = expectStatus(
    await admin.post<ProjectWire>('/api/v1/projects', { code, name, clientName, ...(original === null ? {} : { originalValue: original }) }),
    201,
    `create project ${code}`,
  );
  await moveTo(admin, created, 'in_progress');
  // ADR-0018: the scoped logins work on it as members
  await teamUp(created.id);
  return { id: created.id, code, name, clientName };
}

export async function setProjectState(tenant: Tenant, project: Proj, to: string): Promise<void> {
  const admin = staff(tenant, 'admin');
  const current = expectStatus(await admin.get<ProjectWire>(`/api/v1/projects/${project.id}`), 200, 'read project');
  await moveTo(admin, current, to);
}

// ---------------------------------------------------------- client logins --

export interface ClientLogin {
  readonly email: string;
  readonly principalId: string;
  readonly name: string;
}

/**
 * A client-portal login, made as a customer makes one: the admin invites
 * `kind: 'client'`, the invitee redeems, the admin links the projects. The
 * login's display name is the plan's literal.
 *
 * Plan deviation (the invitation ceiling): the platform allows 30 accepted
 * invitations per tenant per hour (`invitesAcceptedPerTenant`,
 * `services/host/src/rate-limit.ts:52`), and the plan's 58 rows each want a
 * login. So a persona (Rukmini Menon, the procurement login, a login linked to
 * nothing) is invited and redeemed ONCE per worker, under an address
 * `<persona>.w<worker>@<domain>` that later runs find already in the database,
 * and each test then sets exactly the links it needs: every other link is
 * revoked and the wanted ones granted, through the settings routes. A test that
 * changes the login itself (the disabled one) asks for `fresh`, a login of its own.
 */
export async function clientLogin(
  tenant: Tenant,
  projects: readonly Proj[],
  testId: string,
  o: { name?: string; local?: string; domain?: string; fresh?: boolean } = {},
): Promise<ClientLogin> {
  const admin = staff(tenant, 'admin');
  const name = o.name ?? 'Rukmini Menon';
  const local = o.local ?? 'rukmini.menon';
  const domain = o.domain ?? 'anantya-diagnostics.example';
  const worker = process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '0';
  const mail = o.fresh === true ? email(local, testId, domain) : `${local}.w${worker}@${domain}`;
  const existing = await db.maybe(`SELECT id::text AS id, kind, display_name FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, mail]);
  let id: string;
  if (existing === undefined) {
    const invited = expectStatus(await admin.post<{ url: string }>('/api/v1/identity/invites', { email: mail, kind: 'client', displayName: name }), 201, `invite ${mail}`);
    const token = new URL(invited.url).searchParams.get('invite');
    if (token === null) throw new Error(`invite URL carries no token: ${invited.url}`);
    const accepted = expectStatus(await asApi(mail).post<{ kind: string }>('/invite/v1/accept', { token }), 201, `redeem ${mail}`);
    if (accepted.kind !== 'client') throw new Error(`redeemed a client invitation as ${accepted.kind}`);
    id = await principalId(tenant, mail);
  } else {
    expect([existing['kind'], existing['display_name']], `the stored persona ${mail}`).toEqual(['client', name]);
    id = String(existing['id']);
  }
  const wanted = projects.map((p) => p.id);
  const have = await linkedProjects(tenant, id);
  for (const stale of have.filter((h) => !wanted.includes(h))) {
    expectStatus(await admin.del(`/api/v1/settings/client-accounts/${id}/projects/${stale}`), 200, `revoke ${stale}`);
  }
  for (const w of wanted.filter((x) => !have.includes(x))) await linkProject(tenant, id, w);
  return { email: mail, principalId: id, name };
}

export async function linkProject(tenant: Tenant, principal: string, projectId: string): Promise<void> {
  expectStatus(await staff(tenant, 'admin').post(`/api/v1/settings/client-accounts/${principal}/projects`, { projectId }), 200, `link ${projectId}`);
}

export async function linkedProjects(tenant: Tenant, principal: string): Promise<string[]> {
  const rows = await db.many(
    `SELECT subject_id::text AS id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2 ORDER BY 1`,
    [tenant.id, principal],
  );
  return rows.map((r) => String(r['id']));
}

// -------------------------------------------------------- change orders --

export type { ChangeOrderWire };
export { raiseCO, waitingCO };

export const decidePath = (projectId: string, changeOrderId: string): string => `${CP}/projects/${projectId}/variations/${changeOrderId}/decide`;

export interface CoRow {
  readonly state: string;
  readonly version: number;
  /** Who recorded the decision: a principal id (RPT-C-28). */
  readonly decidedBy: string | null;
  /** The signatory named on it, as typed. */
  readonly signedBy: string | null;
  readonly decidedAt: string | null;
  readonly costImpact: string;
  readonly projectId: string;
}

export async function coRow(tenantId: string, id: string): Promise<CoRow> {
  const r: Row = await db.one(
    `SELECT state, version, decided_by, signed_by, decided_at::text AS decided_at, cost_impact::text AS cost_impact, project_id::text AS project_id
       FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return {
    state: String(r['state']),
    version: Number(r['version']),
    decidedBy: r['decided_by'] === null ? null : String(r['decided_by']),
    signedBy: r['signed_by'] === null ? null : String(r['signed_by']),
    decidedAt: r['decided_at'] === null ? null : String(r['decided_at']),
    costImpact: String(r['cost_impact']),
    projectId: String(r['project_id']),
  };
}

export async function coCount(tenantId: string, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2`, [tenantId, projectId]));
}

/**
 * The staff route's own decision (`POST /api/v1/projects/:id/change-orders/:co/decide`): what the plan calls "decided
 * through the staff decide route". `as` holds `record_client_decision` (a director, RPT-C-28); an approval names the
 * client's signed approval, which `evidenceBy`, a login holding "Upload documents", attaches first.
 */
export async function staffDecide(as: Api, co: ChangeOrderWire, decision: 'approve' | 'reject', signedBy: string, evidenceBy?: Api): Promise<ChangeOrderWire> {
  let evidenceDocumentId: string | undefined;
  if (decision === 'approve') {
    if (evidenceBy === undefined) throw new Error(`approving ${co.number} needs the client's signed approval: pass who attaches it`);
    evidenceDocumentId = await attachSignedApproval(evidenceBy, co);
  }
  return expectStatus(
    await as.post<ChangeOrderWire>(`/api/v1/projects/${co.projectId}/change-orders/${co.id}/decide`, {
      decision,
      signedBy,
      expectedVersion: co.version,
      ...(evidenceDocumentId === undefined ? {} : { evidenceDocumentId }),
    }),
    200,
    `staff decide ${co.number}`,
  );
}

// ---------------------------------------------------------------- invoices --

export interface InvoiceWire {
  readonly id: string;
  readonly number: string;
  readonly total: string;
  readonly taxable: string;
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  readonly roundOff: string;
}

export async function raiseInvoice(
  tenant: Tenant,
  project: Proj,
  o: { taxable: string; place?: string; description?: string; invoiceDate?: string; clientGstin?: string | null },
): Promise<InvoiceWire> {
  await ensureInvoicing(tenant);
  const date = o.invoiceDate ?? todayIST();
  const res = await staff(tenant, 'finance').post<InvoiceWire>('/api/v1/money/client-invoices', {
    projectId: project.id,
    invoiceDate: date,
    expectedOn: isoDate(30, date),
    certifiedOn: null,
    description: o.description ?? 'RA bill 1, false ceiling and partitions',
    taxableAmount: o.taxable,
    placeOfSupply: o.place ?? '27',
    clientGstin: o.clientGstin ?? null,
  });
  return expectStatus(res, 201, 'raise the invoice');
}

export async function receive(tenant: Tenant, invoice: InvoiceWire, amount: string): Promise<void> {
  expectStatus(
    await staff(tenant, 'finance').post(`/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: todayIST(), amount, reference: 'UTR HDFC0004455667' }),
    201,
    'record the receipt',
  );
}

export async function cancelInvoice(tenant: Tenant, invoice: InvoiceWire, reason: string): Promise<void> {
  expectStatus(await staff(tenant, 'finance').post(`/api/v1/money/client-invoices/${invoice.id}/cancel`, { reason }), 200, 'cancel the invoice');
}

export interface PortalBilling {
  readonly invoices: Array<{
    id: string; number: string; invoiceDate: string; expectedOn: string; description: string;
    taxable: string; cgst: string; sgst: string; igst: string; roundOff: string; total: string;
    received: string; balance: string; provisional: boolean; state: string;
  }>;
  readonly invoiced: string;
  readonly received: string;
  readonly balance: string;
}

export interface PortalProject {
  id: string; code?: string; name: string; clientName: string; contractValue: string | null;
  drawingsIssued: number; reportedDays: number; lastReportOn: string | null; measurementsRecorded: number;
}

export interface PortalVariation {
  id: string; number: string; title: string; description: string; costImpact: string; state: string;
  decidedBy: string | null; decidedAt: string | null; version: number;
}

// -------------------------------------------------------------- own tenants --

/** A tenant of this spec's own, provisioned once per worker (`rg-cp-x`, the cross-tenant rows). */
export function ownTenantOnce(label: string, roles: readonly Role[]): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  const worker = process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '0';
  const tenantLabel = `client-portal ${label} p${worker}`;
  return () => {
    made ??= (async () => {
      // keyed on the parallel slot, like the personas: a worker restarted after a failure finds its tenant in this run
      // (`provisionTenant` names it `<label> Interiors Private Limited · <RUN>`) instead of spending the provisioning ceiling again
      const name = `${tenantLabel} Interiors Private Limited · ${RUN}`;
      const found = await db.maybe(`SELECT id::text AS id, slug FROM tenancy.tenants WHERE legal_name = $1`, [name]);
      if (found === undefined) return provisionTenant(tenantLabel, roles);
      const slug = String(found['slug']);
      return { id: String(found['id']), slug, name, users: Object.fromEntries(roles.map((r) => [r, `${r}.${slug}@regress.example`])) } as Tenant;
    })();
    return made;
  };
}

// ------------------------------------------------------------------ the UI --

export const projectUrl = (projectId: string, tab: '' | 'variations' | 'documents' | 'billing' = ''): string =>
  `/projects/${projectId}${tab === '' ? '' : `/${tab}`}`;

/** Open a page and check it is not the sign-in throttle. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expectNotThrottled(page);
}

export function stat(page: Page, label: string): Locator {
  return page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

export const statValue = (page: Page, label: string): Locator => stat(page, label).locator('.v');
export const statNote = (page: Page, label: string): Locator => stat(page, label).locator('.n');

/** A pending variation's card, by its number. */
export function card(page: Page, number: string): Locator {
  return page.locator('div.variation').filter({ has: page.locator('.vh b', { hasText: new RegExp(`^${number} — `) }) });
}

/** A row of the Decided table, by its number. */
export function decidedRow(page: Page, number: string): Locator {
  return page.locator('table.tbl tbody tr').filter({ has: page.getByText(new RegExp(`^${number}(?: — |$)`)) });
}

export const approveButton = (scope: Locator, number: string): Locator => scope.getByRole('button', { name: `Approve ${number}`, exact: true });
export const declineButton = (scope: Locator): Locator => scope.getByRole('button', { name: 'Decline', exact: true });
export const signatory = (scope: Locator): Locator => scope.getByLabel('Your name, as on the agreement');
export const pagerText = async (page: Page): Promise<string> => (await page.locator('.pager .count').innerText()).replace(/\s+/g, ' ').trim();

/** A card's decision form, once React owns it (the form carries no idempotency key, so the button is the signal). */
export async function readyCard(page: Page, number: string): Promise<Locator> {
  const c = card(page, number);
  await expect(c).toHaveCount(1);
  await elementHydrated(approveButton(c, number));
  return c;
}

/** The text of every notice on the card. */
export async function noticesOf(scope: Locator): Promise<string[]> {
  return (await scope.locator('.notice').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
}

/**
 * Click a decision button and wait for the server action's first POST to answer,
 * so what is read next is the answer, not the page before it. Returns that
 * response's HTTP status (a server action answers 200 with its state in the
 * body, a refusal included). `countPosts` counts POSTs when a test needs that.
 */
export async function pressDecision(page: Page, button: Locator): Promise<{ status: number }> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/projects/'));
  await button.click();
  const response = await answered;
  return { status: response.status() };
}

export function countPosts(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') n += 1;
  });
  return () => n;
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByText(ERROR_PAGE).first()).toBeVisible();
}

/** The refusal Notice's full text: title, message and the "(CODE · request …)" disclosure. */
export async function refusalText(page: Page): Promise<string> {
  return (await page.locator('.notice.bad').first().innerText()).replace(/\s+/g, ' ').trim();
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}


/**
 * The success notice of a decision ("Approved and recorded." / "Rejected and recorded."), asserted once the card has moved
 * to Decided. The text lives in the decision form's own state, and the form unmounts with its card (`actions.ts:52-53`,
 * `forms.tsx:50-51`): CF-RG-23. Latent behind CF-PTL-01, so the symptom is unobserved today and is written from the source.
 */
export async function expectSuccessNotice(page: Page, text: string): Promise<void> {
  const shown = page.locator('.p-body').getByText(text, { exact: true });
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
 * The Decided row's day: the portal prints `decidedAt.slice(0, 10)`, the UTC day (CF-RG-77). The two days are equal on a
 * decision taken between 05:30 and 24:00 IST, and then both branches read the same.
 */
export async function expectDecidedDay(page: Page, tenantId: string, changeOrderId: string, number: string): Promise<void> {
  const r = await db.one(
    `SELECT to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(decided_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`,
    [tenantId, changeOrderId],
  );
  const cell = decidedRow(page, number).locator('td').last();
  await bug('CF-RG-77', {
    symptom: async () => {
      await expect(cell).toHaveText(String(r['utc']));
    },
    fixed: async () => {
      await expect(cell).toHaveText(String(r['ist']));
    },
  });
}

/**
 * One answer several open IDs bear on (rule 24): while ALL of them are open, `today` (the exact wrong figure); as soon as ANY
 * is closed, only `shared`, what every fix gives, and the wording or figure that waits for the other fix is not asserted;
 * with every ID closed, `fixed` (default `shared`).
 */
export async function bugJoint(
  ids: readonly string[],
  o: { today: () => Promise<void>; shared: () => Promise<void>; fixed?: () => Promise<void> },
): Promise<void> {
  await bug(ids, {
    symptom: async () => {
      if (ids.every((id) => isOpen(id))) await o.today();
      else await o.shared();
    },
    // every ID closed: the full outcome where it is known, otherwise what the fixes share
    fixed: o.fixed ?? o.shared,
  });
}
