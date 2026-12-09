import { test, expect } from '../support/fixtures';
import { request } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { PROJECTS, expectApiNotThrottled, istToday, principalId, project, projectRow, userOf } from './_helpers';

/**
 * T-PROJ rows asserted at the API and the database only: the state rule, the
 * read-only guard on a write, a site write on a closed project, and the team
 * routes' permission. Pooled tenant: each row creates its own project.
 */

test('T-PROJ-056 · API: illegal moves are refused', async ({ apiAs, tenant, testId }) => {
  const manager = apiAs('manager');
  const lead = await project(tenant, testId, 'lead', { label: 'lead' });
  const closed = await project(tenant, testId, 'closed', { label: 'closed' });
  const lost = await project(tenant, testId, 'lost', { label: 'lost' });
  for (const [p, to, from] of [
    [lead, 'in_progress', 'lead'],
    [lead, 'handed_over', 'lead'],
    [closed, 'won', 'closed'],
    [lost, 'in_progress', 'lost'],
  ] as const) {
    const before = await projectRow(p.id);
    const res = await manager.post<{ code: string; message: string }>(`${PROJECTS}/${p.id}/state`, { state: to });
    expect(res.status, `${from} → ${to}`).toBe(409);
    expect(res.body.code, `${from} → ${to}`).toBe('CONFLICT');
    expect(res.body.message, `${from} → ${to}`).toBe(`A project that is ${from.replace(/_/g, ' ')} cannot be moved to ${to.replace(/_/g, ' ')}.`);
    const after = await projectRow(p.id);
    expect(after['state'], `${from} → ${to}`).toBe(before['state']);
    expect(after['version'], `${from} → ${to}`).toBe(before['version']);
  }
  const before = await projectRow(lead.id);
  const unknown = await manager.post<{ code: string }>(`${PROJECTS}/${lead.id}/state`, { state: 'archived' });
  expect(unknown.status).toBe(400);
  expect(unknown.body.code).toBe('VALIDATION_FAILED');
  const after = await projectRow(lead.id);
  expect(after['state']).toBe('lead');
  expect(after['version']).toBe(before['version']);
});

test('T-PROJ-079 · A guarded write is refused on a handed-over project', async ({ apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'handed_over');
  const res = await apiAs('manager').post<{ code: string; message: string }>(`${PROJECTS}/${p.id}/boq`, {
    lines: [{ section: 'Partitions', itemNo: 1, description: 'Gypsum board partition, 12.5 mm, both sides', uom: 'sqm', quantityWhole: 40, quantityMillionths: 0, rate: '185000', costRate: '142000' }],
  });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('CONFLICT');
  expect(res.body.message).toBe(`${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`);
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE project_id = $1`, [p.id]))).toBe(0);
});

test('T-PROJ-082 · A daily report is filed on a closed project', { tag: ['@bug'] }, async ({ apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'closed');
  const res = await apiAs('site').post<{ code: string; message: string }>(`/api/v1/siteops/daily-reports`, {
    projectId: p.id,
    reportDate: await istToday(),
    notes: 'Snag walk with the client; ceiling access panels re-fixed',
  });
  const rows = Number(await db.value(`SELECT count(*)::int FROM siteops.daily_reports WHERE project_id = $1`, [p.id]));
  await expectApiNotThrottled();
  await bug('RPT-D-20', {
    symptom: async () => {
      expect(res.status, res.text).toBe(201);
      expect(rows).toBe(1);
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(409);
      expect(res.body.code).toBe('CONFLICT');
      expect(res.body.message).toBe(`${p.code} is closed and final: nothing on it can be raised or changed.`);
      expect(rows).toBe(0);
    },
  });
});

test('T-PROJ-087 · API: team add and remove need `manage_users`', async ({ tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const site = await principalId(tenant, userOf(tenant, 'site'));
  const team = `${PROJECTS}/${p.id}/team`;
  const members = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.project_members WHERE project_id = $1 AND principal_id = $2`, [p.id, site]));

  // 1. proc holds no manage_users
  const refused = await request<{ code: string; message: string }>(userOf(tenant, 'proc'), 'POST', team, { principalId: site });
  expect(refused.status).toBe(403);
  expect(refused.body.message).toBe('You cannot change project teams.');
  expect(await members()).toBe(0);
  // 2. the administrator does
  const added = await request<{ id: string }>(userOf(tenant, 'admin'), 'POST', team, { principalId: site });
  expect(added.status).toBe(201);
  expect(await members()).toBe(1);
  // 3. a principal id that is not one
  const bad = await request<{ code: string }>(userOf(tenant, 'admin'), 'POST', team, { principalId: 'nope' });
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe('VALIDATION_FAILED');
  // 4. remove, then remove again
  const removed = await request(userOf(tenant, 'admin'), 'DELETE', `${team}/${site}`);
  expect(removed.status).toBe(204);
  expect(await members()).toBe(0);
  const again = await request<{ code: string }>(userOf(tenant, 'admin'), 'DELETE', `${team}/${site}`);
  expect(again.status).toBe(404);
  expect(again.body.code).toBe('NOT_FOUND');
});
