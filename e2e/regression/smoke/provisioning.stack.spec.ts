import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { freshTenant, provisionTenant, throttleWaits } from '../support/tenants';

/**
 * The provisioning ceiling is waited out, not failed on.
 *
 * The platform allows ten provisioning attempts a minute per API process
 * (`services/host/src/api/platform.ts:180-189`) and answers 409 "Too many
 * provisioning attempts" beyond it. The check is synchronous, so eleven
 * requests sent at once cannot all be accepted: at least one is refused and
 * must be retried once the window slides.
 *
 * One of the eleven goes through `freshTenant` under the default test timeout,
 * which proves the timeout it adds covers a throttled provisioning.
 *
 * In the `stack` project because it saturates the ceiling for a minute, which
 * would stall every other run's `freshTenant` meanwhile.
 */
test('eleven tenants asked for at once all land, one through freshTenant, after waiting out the ten-a-minute ceiling', async ({}, testInfo) => {
  const waitsBefore = throttleWaits();
  const made = await Promise.all([
    freshTenant(testInfo),
    ...Array.from({ length: 10 }, (_, i) => provisionTenant(`ceiling ${String(i)}`, ['admin'])),
  ]);
  expect(throttleWaits() - waitsBefore).toBeGreaterThanOrEqual(1);
  const ids = made.map((t) => t.id);
  expect(new Set(ids).size).toBe(11);
  const found = await db.value<string>(`SELECT count(*)::text FROM tenancy.tenants WHERE id = ANY($1::uuid[])`, [ids]);
  expect(found).toBe('11');
});
