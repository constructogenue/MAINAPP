import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';
import { uniqueName } from '../support/ids';
import { TASKS, cleanupTasks, countTitled, raiseTask, roleId, taskRow, vendorLogin } from './_helpers';

/** T-TASK at the API: the redirect for a signed-out browser, validation and the vendor bearer. */

test.afterEach(async ({ tenant }, testInfo) => {
  await cleanupTasks(tenant, testInfo);
});

test('T-TASK-005 · Tasks signed out', async () => {
  const res = await fetch(`${ORIGIN.web}/tasks`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  const location = res.headers.get('location') ?? '';
  expect(new URL(location, ORIGIN.web).pathname + new URL(location, ORIGIN.web).search).toBe('/sign-in?next=%2Ftasks');
});

test('T-TASK-036 · E2 new: a date that does not exist', async ({ tenant, apiAs, testId }) => {
  const title = uniqueName('Confirm the glazing delivery', testId);
  const res = await apiAs('admin').post<{ code: string }>(TASKS, {
    title,
    assignedTo: await roleId(tenant, 'site'),
    dueDate: '2026-02-30',
  });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(await countTitled(tenant, title)).toBe(0);
});

test('T-TASK-039 · E4 new: a vendor-portal login', async ({ tenant, apiAsUser, testId }) => {
  const vendor = await vendorLogin(tenant, testId);
  const title = uniqueName('Share the revised shop drawings', testId);
  const res = await apiAsUser(vendor.email).post(TASKS, { title, assignedTo: await roleId(tenant, 'site') });
  expect(res.status).toBe(403);
  expect(await countTitled(tenant, title)).toBe(0);
});

test('T-TASK-048 · E4 edit: a vendor bearer', async ({ tenant, apiAs, apiAsUser, testId }) => {
  const vendor = await vendorLogin(tenant, testId);
  const site = await roleId(tenant, 'site');
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Check the false-ceiling grid levels', testId), assignedTo: site });
  const res = await apiAsUser(vendor.email).patch(`${TASKS}/${t.id}`, {
    title: t.title,
    assignedTo: site,
    priority: 'high',
    status: 'in_progress',
    notes: 'Vendor says done',
    expectedVersion: 1,
  });
  expect(res.status).toBe(403);
  const row = await taskRow(t.id);
  expect(row['version']).toBe(1);
  expect(row['priority']).toBe('medium');
});
