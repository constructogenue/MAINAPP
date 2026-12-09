import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import {
  OPERATOR,
  THROTTLED,
  adminAddress,
  eventsFor,
  fillOrganisation,
  provisionForm,
  slugFor,
  tenantRowCount,
  type NewOrganisation,
} from './_helpers';

/**
 * T-ADM-046: the platform's ceiling of 10 provisioning attempts a minute per
 * API process (`services/host/src/api/platform.ts:180-181`). In the `stack`
 * project, run last and alone: it exhausts the ceiling for everyone.
 *
 * The limiter counts invalid bodies too (it runs before parsing, `:249`), so
 * the ten are invalid and create nothing. It is unreadable from outside, so the
 * test first waits for a minute with no recorded attempt; if one of the ten is
 * nevertheless throttled, somebody else is provisioning, and the test says so
 * rather than passing on someone else's attempts.
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('T-ADM-046 · The 11th provisioning attempt in a minute is refused (stack project)', async ({ asUser }) => {
  // waiting for an empty window (≤ 90 s), ten attempts, the refusal, then the 61 s the window takes to drain
  test.setTimeout(240_000);
  const email = adminAddress('pooja.hegde', 'gyarahvi-interiors.example');
  const org: NewOrganisation = {
    slug: slugFor('eleventh'),
    legalName: 'Gyarahvi Interiors Private Limited',
    appOrigin: 'https://gyarahvi-interiors.example',
    adminEmail: email,
    adminExternalId: email,
  };

  // wait for a window with no recorded attempt (throttled or invalid ones leave no record)
  const quietBy = Date.now() + 90_000;
  while (Number(await db.value(`SELECT count(*)::int FROM tenancy.provisioning_events WHERE occurred_at > now() - interval '61 seconds'`)) > 0) {
    if (Date.now() > quietBy) throw new Error('no quiet provisioning minute in 90 s: another run is provisioning');
    await sleep(3_000);
  }

  const operator = api(OPERATOR);
  for (let i = 0; i < 10; i += 1) {
    const res = await operator.post<{ code: string; message: string }>('/platform/v1/tenants', { slug: 'x', legalName: '' });
    expect(res.body.message, `attempt ${String(i + 1)} was throttled: another client is provisioning`).not.toBe(THROTTLED);
    expect(res.status, `attempt ${String(i + 1)}`).toBe(400);
  }

  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  const form = provisionForm(page);
  await fillOrganisation(form, org);
  await form.getByRole('button', { name: 'Create organisation' }).click();
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText(new RegExp(`^Too many provisioning attempts\\. Try again shortly\\. \\(CONFLICT, request [0-9a-f-]{36}\\)$`));
  expect(await tenantRowCount(org.slug)).toBe(0);
  expect(await eventsFor(org.slug)).toEqual([]);

  const direct = await operator.post<{ code: string; message: string }>('/platform/v1/tenants', org);
  expect(direct.status).toBe(409);
  expect(direct.body).toMatchObject({ code: 'CONFLICT', message: THROTTLED });

  await sleep(61_000); // the window drains: an attempt a minute later is allowed again
  const again = await operator.post<{ slug: string }>('/platform/v1/tenants', org);
  expect(again.status).toBe(201);
  expect(again.body.slug).toBe(org.slug);
  expect(await tenantRowCount(org.slug)).toBe(1);
  expect(await eventsFor(org.slug)).toEqual([{ outcome: 'created', detail: '' }]);
});
