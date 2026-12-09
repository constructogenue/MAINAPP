import { test } from '../support/fixtures';
import { expectOwnBucket, smoke } from './_helpers-c';

/** T-NFR (5), part c: the accessibility smoke of the staff web app's screens (T-NFR-303 to T-NFR-368). The checks and the known findings are in `_helpers-c.ts`; each row passes the IDs its plan Status lists. */

test('T-NFR-303 · a11y smoke: web /', async ({ browser, testId }) => {
  // the one test that proves the per-test address is charged to its own bucket (a wrong server key would file it under the runner's)
  await smoke(browser, testId, 'web', '/', {}, async (_page, address) => {
    await expectOwnBucket(address);
  });
});

test('T-NFR-304 · a11y smoke: web /approvals', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/approvals', { bugs: ['CF-RG-94'] });
});

test('T-NFR-305 · a11y smoke: web /crm', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/crm', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-306 · a11y smoke: web /crm/[leadId]', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/crm/[leadId]', { bugs: ['CF-RG-93'] });
});

test('T-NFR-307 · a11y smoke: web /crm/board', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/crm/board');
});

test('T-NFR-308 · a11y smoke: web /documents', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/documents', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-309 · a11y smoke: web /estimation', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/estimation', { bugs: ['CF-RG-96'] });
});

test('T-NFR-310 · a11y smoke: web /inventory', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/inventory', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-311 · a11y smoke: web /money/bills', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/money/bills', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-312 · a11y smoke: web /money/client-billing', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/money/client-billing', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-313 · a11y smoke: web /money/payments', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/money/payments', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-314 · a11y smoke: web /money/tds', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/money/tds');
});

test('T-NFR-315 · a11y smoke: web /notifications', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/notifications');
});

test('T-NFR-316 · a11y smoke: web /preferences', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/preferences');
});

test('T-NFR-317 · a11y smoke: web /projects', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-318 · a11y smoke: web /projects/[projectId]', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]');
});

test('T-NFR-319 · a11y smoke: web /projects/[projectId]/bills', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/bills', { bugs: ['CF-RG-96'] });
});

test('T-NFR-320 · a11y smoke: web /projects/[projectId]/boq', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/boq', { bugs: ['CF-RG-94'] });
});

test('T-NFR-321 · a11y smoke: web /projects/[projectId]/boq/[itemId]', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/boq/[itemId]', { bugs: ['CF-RG-92'] });
});

test('T-NFR-322 · a11y smoke: web /projects/[projectId]/brief', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/brief');
});

test('T-NFR-323 · a11y smoke: web /projects/[projectId]/change-orders', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/change-orders');
});

test('T-NFR-324 · a11y smoke: web /projects/[projectId]/client-actions', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/client-actions');
});

test('T-NFR-325 · a11y smoke: web /projects/[projectId]/client-billing', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/client-billing', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-326 · a11y smoke: web /projects/[projectId]/commercials', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/commercials');
});

test('T-NFR-327 · a11y smoke: web /projects/[projectId]/design', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/design');
});

test('T-NFR-328 · a11y smoke: web /projects/[projectId]/documents', { tag: ['@bug'] }, async ({ browser, testId }) => {
  // The newest seeded project holds CO-01's signed approval (`scripts/seed-demo.mjs`), so this vault has a row, and it is
  // what shows CF-RG-94. A seed that filed nothing there would read here as that defect being gone.
  await smoke(browser, testId, 'web', '/projects/[projectId]/documents', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-329 · a11y smoke: web /projects/[projectId]/drawings', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/drawings');
});

test('T-NFR-330 · a11y smoke: web /projects/[projectId]/handover', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/handover');
});

test('T-NFR-331 · a11y smoke: web /projects/[projectId]/joinery', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/joinery');
});

test('T-NFR-332 · a11y smoke: web /projects/[projectId]/milestones', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/milestones', { bugs: ['CF-RG-93'] });
});

test('T-NFR-333 · a11y smoke: web /projects/[projectId]/orders', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/orders', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-334 · a11y smoke: web /projects/[projectId]/procurement', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/procurement');
});

test('T-NFR-335 · a11y smoke: web /projects/[projectId]/recce', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/recce');
});

test('T-NFR-336 · a11y smoke: web /projects/[projectId]/reports', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/reports');
});

test('T-NFR-337 · a11y smoke: web /projects/[projectId]/selections', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/selections', { bugs: ['CF-RG-93'] });
});

test('T-NFR-338 · a11y smoke: web /projects/[projectId]/site', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/site');
});

test('T-NFR-339 · a11y smoke: web /projects/[projectId]/stock', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/stock');
});

test('T-NFR-340 · a11y smoke: web /projects/[projectId]/takeoff', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/takeoff');
});

test('T-NFR-341 · a11y smoke: web /projects/[projectId]/team', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/team');
});

test('T-NFR-342 · a11y smoke: web /projects/[projectId]/timesheets', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/timesheets');
});

test('T-NFR-343 · a11y smoke: web /projects/[projectId]/warranty', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/projects/[projectId]/warranty');
});

test('T-NFR-344 · a11y smoke: web /purchase-orders', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/purchase-orders', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-345 · a11y smoke: web /purchase-orders/[id]', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/purchase-orders/[id]');
});

test('T-NFR-346 · a11y smoke: web /reports', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/reports');
});

test('T-NFR-347 · a11y smoke: web /retention', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/retention', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-348 · a11y smoke: web /settings', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings');
});

test('T-NFR-349 · a11y smoke: web /settings/approvals', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/approvals', { bugs: ['CF-RG-93'] });
});

test('T-NFR-350 · a11y smoke: web /settings/audit', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/audit');
});

test('T-NFR-351 · a11y smoke: web /settings/client-access', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/client-access');
});

test('T-NFR-352 · a11y smoke: web /settings/company', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/company');
});

test('T-NFR-353 · a11y smoke: web /settings/inventory', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/inventory');
});

test('T-NFR-354 · a11y smoke: web /settings/modules', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/modules');
});

test('T-NFR-355 · a11y smoke: web /settings/number-series', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/number-series', { bugs: ['CF-RG-93'] });
});

test('T-NFR-356 · a11y smoke: web /settings/people', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/people');
});

test('T-NFR-357 · a11y smoke: web /settings/roles', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/roles');
});

test('T-NFR-358 · a11y smoke: web /settings/tax', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/tax');
});

test('T-NFR-359 · a11y smoke: web /settings/terminology', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/terminology');
});

test('T-NFR-360 · a11y smoke: web /settings/trade-packages', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/trade-packages', { bugs: ['CF-RG-93'] });
});

test('T-NFR-361 · a11y smoke: web /settings/vendor-access', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/settings/vendor-access', { bugs: ['CF-RG-95'] });
});

test('T-NFR-362 · a11y smoke: web /sign-in', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/sign-in', { signedOut: true });
});

test('T-NFR-363 · a11y smoke: web /site-controls', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/site-controls');
});

test('T-NFR-364 · a11y smoke: web /site-reports', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/site-reports', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-365 · a11y smoke: web /tasks', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/tasks');
});

test('T-NFR-366 · a11y smoke: web /vendors', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/vendors', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});

test('T-NFR-367 · a11y smoke: web /vendors/[vendorId]', async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/vendors/[vendorId]');
});

test('T-NFR-368 · a11y smoke: web /vendors/rate-contracts', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'web', '/vendors/rate-contracts', { bugs: ['CF-RG-94', 'CF-RG-96'] });
});
