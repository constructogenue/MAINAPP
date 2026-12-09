import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { PROVISION_WAIT_MS } from '../support/tenants';
import { ownTenantOnce, requestExport, userOf, waitExported } from './_helpers';

/**
 * T-ADM-054: what the organisation is told when the operator exports its data
 * (RPT-C-18). The tenant's own side of an export: its audit trail, its
 * administrators' notifications, and Settings › Activity log.
 *
 * Plan deviation: the plan's `rg-adm-exp` is a tenant of this file's own
 * (`ownTenantOnce('export')`, provisioned once per worker through the support
 * `provisionTenant`), which nothing else exports — the pooled tenant is exported by four other tests every run,
 * so "exactly one mention" could never hold there. The API and database
 * assertions are also matched on THIS test's export id.
 */

const ownTenant = ownTenantOnce('export', ['admin']);

test('T-ADM-054 · The organisation is never told the operator exported its data', { tag: ['@bug'] }, async ({ asUser }) => {
  // its own tenant through the support `provisionTenant` (not paced: retries a throttle for up to
  // PROVISION_WAIT_MS, then switches the modules on), then the worker's export job (`waitExported`, up to 90 s)
  test.setTimeout(test.info().timeout + PROVISION_WAIT_MS + 2_000 + 90_000);
  const tenant = await ownTenant();
  const requested = await requestExport(tenant.id);
  const done = await waitExported(tenant.id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const exportId = requested.export.id;

  const admin = api(userOf(tenant, 'admin'));
  const audit = expectStatus(await admin.get<{ items: unknown[] }>('/api/v1/workflow/audit'), 200, 'audit');
  const inbox = expectStatus(await admin.get<{ items: Array<{ summary: string; entityId: string }> }>('/api/v1/notifications'), 200, 'notifications');
  // what names this export: its id anywhere in an audit event, or a notification about it
  const auditMentions = audit.items.filter((i) => JSON.stringify(i).includes(exportId));
  const inboxMentions = inbox.items.filter((n) => n.entityId === exportId || n.summary.includes(exportId));
  const row = await db.one(`SELECT tenant_id, state FROM jobs.tenant_exports WHERE id = $1`, [exportId]);
  const auditRows = Number(
    await db.value(
      `SELECT count(*)::int FROM workflow.audit_events WHERE tenant_id = $1 AND (entity_id::text = $2 OR strpos(row_to_json(audit_events)::text, $2) > 0)`,
      [tenant.id, exportId],
    ),
  );

  const page = await asUser(userOf(tenant, 'admin'), 'web');
  await page.goto('/settings/audit');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Activity log');
  const log = page.locator('main');

  await bug('RPT-C-18', {
    symptom: async () => {
      expect(row).toEqual({ tenant_id: tenant.id, state: 'exported' });
      expect(auditMentions).toEqual([]);
      expect(inboxMentions).toEqual([]);
      expect(auditRows).toBe(0);
      // the tenant is exported by nothing else, so the log's silence is about this export
      await expect(log.getByText(/export/i)).toHaveCount(0);
    },
    fixed: async () => {
      // two since RPT-E-3: the export asked for, and the operator taking its download link (`waitExported` reads it once done)
      expect(auditRows, 'audit events for this export').toBe(2);
      expect(auditMentions.length, 'the audit API returns them').toBe(2);
      expect(
        (await db.many(`SELECT action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id = $2 ORDER BY occurred_at`, [tenant.id, exportId])).map((r) => String(r['action'])),
      ).toEqual(['tenant_export.requested', 'tenant_export.fetched']);
      expect(inboxMentions.length, 'a notification to the administrator').toBe(1);
      await expect(log.getByText(/exported by the platform operator/i)).toHaveCount(1);
      // the inbox draws it, and its link leads to the log
      await page.goto('/notifications');
      await expect(page.locator('main').getByText('The platform operator is exporting your organisation’s data.')).toHaveCount(1);
      await page.locator('main').getByRole('link', { name: 'See the activity log' }).first().click();
      await expect(page).toHaveURL(/\/settings\/audit$/);
    },
  });
});
