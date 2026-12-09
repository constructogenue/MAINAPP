import { test, expect } from '../support/fixtures';
import { expectOwnBucket } from '../security/_helpers-b';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  SITEOPS,
  asApi,
  expectApiNotThrottled,
  imp,
  imprestsOf,
  iss,
  literalProject,
  makeProject,
  siteTenant,
  siteopsFingerprint,
  survey,
  testAddress,
  userOf,
  type ImprestWire,
} from './_helpers';

/**
 * T-SITE-050, 061, 080, 104: what the siteops routes answer across tenants and for moves the state forbids.
 *
 * Tenant T makes every call; tenant U owns the project, the issue, the imprest and the survey being reached for. U's rows
 * are fingerprinted before and after, so a 404 cannot hide a write.
 *
 * Plan deviations written once:
 * - Every siteops "not found" is `NOT_FOUND` "No such record." (the router's `notFoundImprest`): the specific sentences the
 *   plan quotes ("No such project or report.", "that project does not exist in this organisation") are the thrown errors'
 *   own text, which the router replaces.
 * - T-SITE-080: listing U's ledger is 200 with no rows (row-level security shows T nothing of U), not a 404.
 * - T-SITE-104: creating a survey on a project that is not the caller's is answered by `RecceRefused`, which the router maps
 *   to 409 CONFLICT (`routes.ts`), and the contract defines CONFLICT as an optimistic-lock failure or a duplicate. The test
 *   asserts the contract's NOT_FOUND.
 */

const tenantOf = siteTenant('api', ['admin', 'site', 'finance', 'engineer']);

interface Victim {
  readonly u: Tenant;
  readonly projectId: string;
  readonly issueId: string;
  readonly imprest: ImprestWire;
  readonly recceId: string;
}

let victimSeed: Omit<Victim, 'u'> | null = null;
const victimTenant = siteTenant('api-victim', ['admin', 'site', 'finance', 'engineer'], async (u) => {
  const project = await literalProject(u, 'VIC-01', 'Victim fit-out');
  const issueId = await iss(asApi(userOf(u, 'site')), project.id, 'Victim\'s issue', 'blocking');
  const imprest = await imp(u, project.id, 'requested', { purpose: 'Victim\'s cash' });
  const made = await survey(asApi(userOf(u, 'engineer')), project.id, '2026-09-20');
  victimSeed = { projectId: project.id, issueId, imprest, recceId: made.id };
});

async function victim(): Promise<Victim> {
  const u = await victimTenant();
  return { u, ...(victimSeed as Omit<Victim, 'u'>) };
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION * 2);
  await tenantOf();
  await victim();
});

const NOT_FOUND = { status: 404, code: 'NOT_FOUND', message: 'No such record.' };

async function answer(call: Promise<{ status: number; body: unknown }>): Promise<{ status: number; code: string; message: string }> {
  const r = await call;
  const body = r.body as { code?: string; message?: string };
  return { status: r.status, code: body.code ?? '', message: body.message ?? '' };
}

test('T-SITE-050 · Issues on another tenant\'s project or id are refused', async ({ testId }) => {
  const t = await tenantOf();
  const v = await victim();
  // the administrator sees every project of its own firm, so this answer is the tenant's and not the project scope's,
  // which answers a scoped login first (ADR-0018, asserted below)
  const site = asApi(userOf(t, 'admin'));
  await expectApiNotThrottled();
  // the per-test address is believed by the API (the server key is right): a refused call is charged to its own bucket
  await expectOwnBucket(testAddress());
  const before = await siteopsFingerprint(v.u, v.projectId);
  const nowhere = '00000000-0000-4000-8000-000000000050';
  expect(await answer(site.post(`${SITEOPS}/issues`, { projectId: v.projectId, title: 'Planted in U', severity: 'blocking' }))).toEqual(NOT_FOUND);
  expect(await answer(site.post(`${SITEOPS}/issues/${v.issueId}/resolve`, { resolution: 'Taken over' }))).toEqual(NOT_FOUND);
  // an id that exists nowhere is answered word for word the same
  expect(await answer(site.post(`${SITEOPS}/issues/${nowhere}/resolve`, { resolution: 'Taken over' }))).toEqual(NOT_FOUND);
  expect(await answer(site.post(`${SITEOPS}/issues`, { projectId: nowhere, title: 'Planted nowhere' }))).toEqual(NOT_FOUND);
  // a login that reaches only its own projects is refused the same project, in the scope's words
  expect(await answer(asApi(userOf(t, 'site')).post(`${SITEOPS}/issues`, { projectId: v.projectId, title: 'Planted in U', severity: 'blocking' }))).toEqual({
    status: 404,
    code: 'NOT_FOUND',
    message: 'Not here.',
  });
  // T's own list does not carry U's issue
  const listed = await site.get<{ items: Array<{ id: string }>; count: number }>(`${SITEOPS}/issues?projectId=${v.projectId}&status=all`);
  expect(listed.status).toBe(200);
  expect(listed.body.items).toEqual([]);
  expect(listed.body.count).toBe(0);
  expect(await siteopsFingerprint(v.u, v.projectId)).toBe(before);
});

test('T-SITE-061 · Forbidden imprest moves are refused in words', async ({ testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const requested = await imp(t, prj.id, 'requested', { purpose: 'Stays requested' });
  const sanctioned = await imp(t, prj.id, 'sanctioned', { purpose: 'Stays sanctioned' });
  const reconciled = await imp(t, prj.id, 'reconciled', { purpose: 'Stays reconciled' });
  const finance = asApi(userOf(t, 'finance'));
  const site = asApi(userOf(t, 'site'));
  await expectApiNotThrottled();
  await expectOwnBucket(testAddress());
  const before = JSON.stringify(await imprestsOf(t, prj.id));
  const conflict = (message: string): { status: number; code: string; message: string } => ({ status: 409, code: 'CONFLICT', message });
  // each with the order's current version, so the status rule and not the version check is what answers
  expect(
    await answer(site.post(`${SITEOPS}/imprest/${requested.id}/reconcile`, { amountReconciled: '100', expectedVersion: requested.version })),
  ).toEqual(conflict('only a sanctioned imprest can be reconciled; this one is requested'));
  expect(
    await answer(finance.post(`${SITEOPS}/imprest/${sanctioned.id}/sanction`, { amountSanctioned: '100', expectedVersion: sanctioned.version })),
  ).toEqual(conflict('this imprest is already sanctioned'));
  expect(
    await answer(site.post(`${SITEOPS}/imprest/${reconciled.id}/reconcile`, { amountReconciled: '100', expectedVersion: reconciled.version })),
  ).toEqual(conflict('only a sanctioned imprest can be reconciled; this one is reconciled'));
  expect(JSON.stringify(await imprestsOf(t, prj.id))).toBe(before);
});

test('T-SITE-080 · Imprest on another tenant\'s project or id is refused', async ({ testId }) => {
  const t = await tenantOf();
  const v = await victim();
  const finance = asApi(userOf(t, 'finance'));
  await expectApiNotThrottled();
  await expectOwnBucket(testAddress());
  const before = await siteopsFingerprint(v.u, v.projectId);
  const own = await makeProject(t, testId);
  expect(await answer(finance.post(`${SITEOPS}/imprest`, { projectId: v.projectId, purpose: 'Planted in U', amountRequested: '4000000' }))).toEqual(NOT_FOUND);
  expect(
    await answer(finance.post(`${SITEOPS}/imprest/${v.imprest.id}/sanction`, { amountSanctioned: '4000000', expectedVersion: v.imprest.version })),
  ).toEqual(NOT_FOUND);
  expect(
    await answer(finance.post(`${SITEOPS}/imprest/${v.imprest.id}/reconcile`, { amountReconciled: '100', expectedVersion: v.imprest.version })),
  ).toEqual(NOT_FOUND);
  // U's ledger, asked for by T: nothing of U's comes back
  const ledger = await finance.get<{ items: unknown[]; count: number }>(`${SITEOPS}/imprest/${v.projectId}`);
  expect(ledger.status).toBe(200);
  expect(ledger.body.items).toEqual([]);
  expect(ledger.body.count).toBe(0);
  expect(ledger.text).not.toContain('Victim');
  expect(await siteopsFingerprint(v.u, v.projectId)).toBe(before);
  expect((await imprestsOf(t, own.id))).toEqual([]);
});

test('T-SITE-104 · Surveys on another tenant\'s project are refused', { tag: ['@bug'] }, async () => {
  const t = await tenantOf();
  const v = await victim();
  // the administrator: this is about the answer to another tenant's project, which the scope answers first for a login
  // that reaches only its own projects (ADR-0018)
  const engineer = asApi(userOf(t, 'admin'));
  await expectApiNotThrottled();
  await expectOwnBucket(testAddress());
  const before = await siteopsFingerprint(v.u, v.projectId);
  // the contract's answer to a project that is not there for the caller is NOT_FOUND; `RecceRefused` and `MeasurementRefused`
  // are mapped to 409 CONFLICT (`services/siteops/src/api/routes.ts`, the `onError` handler), which `errors.ts` reserves
  // for a lost optimistic lock or a duplicate
  const recceAnswer = await answer(engineer.post(`${SITEOPS}/recces`, { projectId: v.projectId, recceOn: '2026-09-21' }));
  const measurementAnswer = await answer(
    engineer.post(`${SITEOPS}/measurements`, { projectId: v.projectId, description: 'Planted in U', quantityWhole: 1, quantityMillionths: 0, uom: 'sqm', signedByClient: 'Mr. R. Deshpande', measuredOn: '2026-09-21' }),
  );
  await bug('CF-RG-69', {
    symptom: async () => {
      expect(recceAnswer).toEqual({ status: 409, code: 'CONFLICT', message: 'that project does not exist in this organisation' });
      expect(measurementAnswer).toEqual({ status: 409, code: 'CONFLICT', message: 'that project or BOQ line does not exist in this organisation' });
    },
    fixed: async () => {
      expect(recceAnswer).toEqual(NOT_FOUND);
      expect(measurementAnswer).toEqual(NOT_FOUND);
    },
  });
  // U's survey, asked for by id, is not found; U's list is empty for T
  expect(await answer(engineer.get(`${SITEOPS}/recce/${v.recceId}`))).toEqual(NOT_FOUND);
  const listed = await engineer.get<{ items: unknown[]; count: number }>(`${SITEOPS}/recces/${v.projectId}`);
  expect(listed.status).toBe(200);
  expect(listed.body.items).toEqual([]);
  expect(listed.body.count).toBe(0);
  expect(await siteopsFingerprint(v.u, v.projectId)).toBe(before);
});
