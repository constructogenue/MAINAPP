import { portalLogin, freshTenant } from '../support/tenants';
import { test, expect } from '../support/fixtures';
import { db, sqlFixture, suspendTenantDirectly } from '../support/db';
import { bug } from '../support/known-bugs';
import { email, isoDate, todayIST } from '../support/ids';
import {
  RS,
  cx,
  disablePrincipal,
  expectRefusal,
  inviteStaffLogin,
  makePo,
  makeProject,
  makeVendor,
  mutWorld,
  setup,
  userOf,
} from './_helpers-c';

/**
 * T-SEC part c, offboarding (268, 269, 271, 272): what a disabled person and a suspended organisation can
 * still do. Nobody can disable a person through a route (RPT-C-4), so a disabled login is a row set by
 * `sqlFixture`; the logins disabled here are the tests' own, never the pool's or the world's.
 */

const DOMAIN = 'navapath-interiors.example';
const DISABLED = 'That account is disabled.';

async function siteReports(tenantId: string, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*) FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2`, [tenantId, projectId]));
}

test('T-SEC-268 · Disabled staff principal is refused on every staff route', async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const admin = setup(userOf(tenant, 'admin'));
  const site = await inviteStaffLogin(tenant, email('leaver.site', testId, DOMAIN), ['site']);
  const project = await makeProject(admin, `SEC-268-${testId.slice(-3)}-${Date.now().toString(36)}`.slice(0, 30), 'Hebbal clinic fit-out');
  const report = (day: string, notes: string) => ({ projectId: project.id, reportDate: day, notes, manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 4 }] });

  // while enabled the same call writes: this is what the refusal below must prevent
  const live = await as(site).post('/api/v1/siteops/daily-reports', report(todayIST(), 'Ceiling grid complete on level 3'));
  expect(live.status).toBe(201);
  expect((await as(site).get('/api/v1/shell/counts')).status).toBe(200);
  expect(await siteReports(tenant.id, project.id)).toBe(1);

  await disablePrincipal(tenant.id, site);

  expectRefusal(await as(site).get('/api/v1/shell/counts'), 403, 'FORBIDDEN', DISABLED, 'GET /shell/counts');
  expectRefusal(await as(site).post('/api/v1/siteops/daily-reports', report(isoDate(-1), 'Written after the account was disabled')), 403, 'FORBIDDEN', DISABLED, 'POST /siteops/daily-reports');
  // nothing was written: the live call above wrote exactly one, and a second would show
  expect(await siteReports(tenant.id, project.id)).toBe(1);
  expect(await db.value(`SELECT count(*) FROM siteops.daily_reports WHERE tenant_id = $1 AND notes = $2`, [tenant.id, 'Written after the account was disabled'])).toBe('0');
});

test('T-SEC-269 · Disabled vendor and client principals are refused on portal routes', async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const admin = setup(userOf(tenant, 'admin'));
  const code = `SEC269${Date.now().toString(36)}`.toUpperCase().slice(0, 30);
  const project = await makeProject(admin, `SEC-269-${Date.now().toString(36)}`.slice(0, 30), 'Yelahanka showroom fit-out');
  const vendor = await makeVendor(setup(userOf(tenant, 'proc')), code);
  const po = await makePo(tenant, vendor.id, project.id);
  const vendorLogin = await portalLogin(tenant, 'vendor', vendor.id, `leaver vendor ${testId}`);
  const clientLogin = await portalLogin(tenant, 'client', project.id, `leaver client ${testId}`);

  // enabled: each sees its own data, so "no data" after is a change
  const orders = await as(vendorLogin.email).get<{ items: Array<{ number: string }>; count: number }>('/api/v1/portal/vendor/orders');
  expect(orders.status).toBe(200);
  expect(orders.body.items.map((o) => o.number)).toEqual([po.number]);
  const projects = await as(clientLogin.email).get<{ items: Array<{ id: string }>; count: number }>('/api/v1/portal/client/projects');
  expect(projects.status).toBe(200);
  expect(projects.body.items.map((p) => p.id)).toEqual([project.id]);

  await disablePrincipal(tenant.id, vendorLogin.email);
  await disablePrincipal(tenant.id, clientLogin.email);

  const vendorAfter = await as(vendorLogin.email).get('/api/v1/portal/vendor/orders');
  const clientAfter = await as(clientLogin.email).get('/api/v1/portal/client/projects');
  expectRefusal(vendorAfter, 403, 'FORBIDDEN', DISABLED, 'the disabled vendor login');
  expectRefusal(clientAfter, 403, 'FORBIDDEN', DISABLED, 'the disabled client login');
  // no data: neither body carries the order or the project
  expect(vendorAfter.text).not.toContain(po.number);
  expect(clientAfter.text).not.toContain(project.id);
  // and still no data on a second ask (nothing was cached into an answer)
  expectRefusal(await as(vendorLogin.email).get('/api/v1/portal/vendor/orders'), 403, 'FORBIDDEN', DISABLED, 'the disabled vendor login, again');
});

test('T-SEC-271 · A disabled principal\'s idempotent replay still returns the cached 2xx', { tag: ['@bug'] }, async ({ testId }) => {
  const tenant = await mutWorld();
  const { as } = cx();
  const admin = setup(userOf(tenant, 'admin'));
  const site = await inviteStaffLogin(tenant, email('leaver.replay', testId, DOMAIN), ['site']);
  const project = await makeProject(admin, `SEC-271-${Date.now().toString(36)}`.slice(0, 30), 'Marathahalli warehouse fit-out');
  const purpose = `Cash for sundry site expenses · ${testId}`;
  const key = `${testId}-${Date.now().toString(36)}-replay`;
  const body = { projectId: project.id, purpose, amountRequested: RS(10_000) };
  const count = async () => Number(await db.value(`SELECT count(*) FROM siteops.imprest_requests WHERE tenant_id = $1 AND purpose = $2`, [tenant.id, purpose]));

  const first = await as(site).post<{ id: string }>('/api/v1/siteops/imprest', body, { idempotencyKey: key });
  expect(first.status).toBe(201);
  expect(await count()).toBe(1);

  await disablePrincipal(tenant.id, site);
  // a different key proves the account IS refused: only the replay gets through
  expectRefusal(await as(site).post('/api/v1/siteops/imprest', body, { idempotencyKey: `${key}-new` }), 403, 'FORBIDDEN', DISABLED, 'a new request by the disabled login');
  const replay = await as(site).post<{ id: string }>('/api/v1/siteops/imprest', body, { idempotencyKey: key });
  expect(await count(), 'the replay is not a second write').toBe(1);

  const symptom = async (): Promise<void> => {
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
  };
  const fixed = async (): Promise<void> => {
    expectRefusal(replay, 403, 'FORBIDDEN', DISABLED, 'the disabled login replaying its request');
  };
  // CF-RG-46 (pass 01 AUTH-14, was suspect S-34): the idempotency middleware answers the replay from its cache
  // before the staff gate sees the disabled account
  await bug('CF-RG-46', { symptom, fixed });
});

test('T-SEC-272 · Suspended tenant keeps full access', { tag: ['@bug'] }, async ({}, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const { as } = cx();
  const admin = as(userOf(tenant, 'admin'));
  const lead = (name: string) => ({ clientName: name, stage: 'lead', estimatedValue: RS(250_000), probabilityPct: 10 });
  const leadCount = async (name: string) => Number(await db.value(`SELECT count(*) FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, name]));

  // active: the same two calls succeed, so a refusal below is the suspension and nothing else
  expect((await admin.get('/api/v1/shell/counts')).status).toBe(200);
  const before = 'Anuvanshik Lifesciences before suspension';
  expect((await admin.post('/api/v1/projects/leads', lead(before))).status).toBe(201);
  expect(await leadCount(before)).toBe(1);

  await suspendTenantDirectly('no API or screen sets a tenant status (RPT-C-19): suspend it directly', tenant.id);
  expect(await db.value(`SELECT status FROM tenancy.tenants WHERE id = $1`, [tenant.id])).toBe('suspended');

  const after = 'Vishwakarma Software after suspension';
  const counts = await admin.get('/api/v1/shell/counts');
  const created = await admin.post('/api/v1/projects/leads', lead(after));

  await bug('RPT-C-19', {
    symptom: async () => {
      expect(counts.status).toBe(200);
      expect(created.status).toBe(201);
      expect(await leadCount(after)).toBe(1);
    },
    fixed: async () => {
      expectRefusal(counts, 403, 'TENANT_INACTIVE', 'This organisation is not currently active.', 'GET /shell/counts');
      expectRefusal(created, 403, 'TENANT_INACTIVE', 'This organisation is not currently active.', 'POST /projects/leads');
      expect(await leadCount(after)).toBe(0);
    },
  });
});
