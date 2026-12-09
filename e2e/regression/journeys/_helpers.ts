import type { Page } from '@playwright/test';
import { expectStatus, type Api } from '../support/api';
import { db, companyVersion, taxSetupVersion } from '../support/db';
import { RUN } from '../support/env';
import { pageHydrated } from '../support/hydration';
import { gstin, pan } from '../support/ids';
import {
  PROVISION_WAIT_MS,
  portalLogin,
  provisionTenant,
  type Role,
  type Tenant,
} from '../support/tenants';
import { PO, asApi, testAddress } from '../orders/_helpers';
import { createProject, moveTo, principalId, type ProjectWire } from '../projects/_helpers';

/**
 * Module-local helpers for T-JRN: the end-to-end journeys (`20-crm-projects-journeys.md`).
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** The plan names a pool tenant per journey (`rg-jrn-lead`, `rg-jrn-p2p`, …). The pool holds one tenant
 *   per module directory, shared by every worker and every run, and a journey counts whole-tenant figures (the
 *   pipeline's "n open", the weighted pipeline, "0 of 6 setup steps done"), so each journey provisions a tenant of its
 *   own in its `beforeAll` (`journeyTenant`), with only the roles its steps use. The slug carries the label, so a run's
 *   tenants are found by it (`rg-jrn-<label>-…`).
 * - **Serial.** Each journey is one `test.describe.serial` block in one spec file, as the plan says: a later row
 *   assumes the rows before it passed or reproduced their symptom, so a failed step skips the rest (and the failure
 *   is the one to read first).
 * - **Rate limits.** Every direct API call goes through `asApi` (`orders/_helpers.ts`): a browser address of the
 *   running test's own plus the server key, so a refusal-heavy step files its failures in a sign-in bucket nobody
 *   shares. The portal-login and invite setup in `support/tenants.ts` (`portalLogin`, `inviteStaff`) calls from the
 *   runner's own address; those calls all succeed, so they charge no sign-in bucket.
 * - **Modules.** `provisionTenant` switches every optional module on (`enableAllModules`) so the pool's tenants are
 *   ready for the design-build specs. A fresh tenant starts with all eleven off (the plan, `angles/03` §e). The
 *   first-run journey therefore switches them off again through Settings › Modules (`disableAllModules`), the call
 *   Settings makes, so that its tenant is what a customer's first day is.
 */

/** The timeout of a `beforeAll` that provisions a tenant: the ceiling's worst case plus a minute (as every module's `PROVISION`). */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

export const PROJECTS = '/api/v1/projects';

// one `principalId` and one `bugJoint` in the suite: the committed modules' (`projects/_helpers.ts`, `client-portal/_helpers.ts`)
export { bugJoint } from '../client-portal/_helpers';
export { asApi, principalId, testAddress };

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

/** The API as a role of the tenant, from the running test's own address. */
export function as(tenant: Tenant, role: Role): Api {
  return asApi(userOf(tenant, role));
}

/** The token on an invitation link (`…/?invite=<token>`). */
export function tokenOf(url: string): string {
  const token = new URL(url).searchParams.get('invite');
  if (token === null) throw new Error(`invite URL carries no token: ${url}`);
  return token;
}

/**
 * `POST /api/v1/projects/:id/team` as admin, from the running test's own address. Through the API, as a fixture: the screen is T-PROJ-069's.
 * (CF-PRJ-14), so it is called raw. Returns the member row's id.
 */
export async function addTeamMember(tenant: Tenant, projectId: string, memberEmail: string, designation: string): Promise<string> {
  const made = expectStatus(
    await as(tenant, 'admin').post<{ id: string }>(`${PROJECTS}/${projectId}/team`, { principalId: await principalId(tenant, memberEmail), designation }),
    201,
    `add ${memberEmail} to the team of ${projectId}`,
  );
  return made.id;
}

/** A tenant of the journey's own, with only the roles its steps use. Call from a `beforeAll` under `test.setTimeout(PROVISION)`. */
export async function journeyTenant(label: string, roles: readonly Role[]): Promise<Tenant> {
  return provisionTenant(`jrn ${label}`, roles);
}

/** The server's "today" in India, from the database clock (never the browser's). */
export async function istToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

// ------------------------------------------------------------ builders --

/**
 * `companySetup()`: the company's GSTIN (state 29, valid check digit), PAN and address, the tax set-up answered and the
 * provisional statutory values loaded, as admin through Settings' own routes.
 */
export async function companySetup(tenant: Tenant, state = '29'): Promise<{ gstin: string; pan: string }> {
  const admin = as(tenant, 'admin');
  const seed = `jrn:${tenant.slug}`;
  const company = { gstin: gstin(seed, state), pan: pan(seed, 'C') };
  expectStatus(
    await admin.put('/api/v1/settings/company', {
      expectedVersion: await companyVersion(tenant.id),
      ...company,
      tan: 'BLRS12345A',
      address: '4th Floor, Koramangala Industrial Layout, Bengaluru 560095',
      phone: '+91 80 4000 1234',
      email: `accounts@${tenant.slug}.example`,
    }),
    200,
    'save the company registration',
  );
  expectStatus(
    await admin.put('/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }),
    200,
    'answer the tax set-up',
  );
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), 200, 'load the provisional statutory values');
  return company;
}

export interface NewProjectAt {
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
  readonly originalValue?: string;
  /** Default `in_progress`. */
  readonly state?: 'lead' | 'won' | 'in_progress' | 'handed_over' | 'closed' | 'lost';
}

/** `project(state, over)`: created as admin, then moved along the legal path. */
export async function projectAt(tenant: Tenant, p: NewProjectAt): Promise<ProjectWire> {
  const admin = as(tenant, 'admin');
  const made = await createProject(admin, {
    code: p.code,
    name: p.name,
    clientName: p.clientName,
    ...(p.originalValue === undefined ? {} : { originalValue: p.originalValue }),
  });
  return (await moveTo(admin, made.id, p.state ?? 'in_progress')) ?? made;
}

export interface VendorRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly gstin: string;
}

/** A vendor of the journey's own (state 29, a firm's PAN), made as admin. */
export async function makeVendor(tenant: Tenant, code: string, name: string): Promise<VendorRef> {
  const g = gstin(`jrn:${code}:${tenant.slug}:${RUN}`, '29', 'F');
  const made = expectStatus(
    await as(tenant, 'admin').post<{ id: string }>(`${PO}/vendors`, {
      name,
      code,
      gstin: g,
      pan: pan(`jrn:${code}:${tenant.slug}:${RUN}`, 'F'),
      address: '12, Peenya Industrial Area, Bengaluru 560058',
    }),
    201,
    `create vendor ${code}`,
  );
  return { id: made.id, code, name, gstin: g };
}

/** `vendorWithLogin()`: VEN-01 "Prakashvahini Electrical Contracts", and a vendor-portal login linked to it. */
export async function vendorWithLogin(tenant: Tenant): Promise<{ vendor: VendorRef; email: string; principalId: string }> {
  const vendor = await makeVendor(tenant, 'VEN-01', 'Prakashvahini Electrical Contracts');
  const login = await portalLogin(tenant, 'vendor', vendor.id, 'Prakashvahini');
  return { vendor, ...login };
}

/** `clientAccess(project)`: a client-portal login given the project (Settings › Client access). */
export async function clientAccess(tenant: Tenant, projectId: string, label: string): Promise<{ email: string; principalId: string }> {
  return portalLogin(tenant, 'client', projectId, label);
}

/** Switch the eleven optional modules off, as a customer's first day has them (see the header). */
export async function disableAllModules(tenant: Tenant): Promise<void> {
  const admin = as(tenant, 'admin');
  const list = expectStatus(await admin.get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
  for (const m of list.items) {
    if (m.enabled) expectStatus(await admin.put(`/api/v1/settings/modules/${m.key}`, { enabled: false }), 200, `disable ${m.key}`);
  }
}

// ------------------------------------------------------------ the page --

/** Go to a staff page and wait until its frame is React's (a click before hydration is lost). */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}
