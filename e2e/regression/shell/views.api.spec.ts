import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';

/** Saved views at the API: the firm-wide switch is the server's to refuse. */

test('T-SHELL-185 · E4 view: procurement forces a firm view', async ({ apiAs, tenant, testId }) => {
  const name = uniqueName('Firm view by proc', testId);
  const res = await apiAs('proc').post('/api/v1/shell/views', { listKey: 'leads', name, shared: true, criteria: {}, columns: null });
  expect(res.status).toBe(403);
  const rows = await db.many(`SELECT id FROM workflow.saved_views WHERE tenant_id = $1 AND name = $2`, [tenant.id, name]);
  expect(rows).toEqual([]);
});
