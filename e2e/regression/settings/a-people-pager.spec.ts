import { test, expect } from '../support/fixtures';
import { sqlFixture } from '../support/db';
import { RUN } from '../support/env';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, card, ownTenantOnce, pagerCount, principalIdOf, userOf } from './_helpers-a';

/**
 * T-SET-067/068: the People and invitations pagers, in a tenant of their own.
 * A pager needs 51 rows and the API allows 50 invitations and 30 acceptances an
 * hour, so the rows are written by SQL builders, named as such (plan preamble).
 */

test.describe.configure({ mode: 'default' });

/** 51 staff principals nobody invited: the People pager's second page. */
async function sqlSeedPrincipals(tenant: Tenant, n: number): Promise<void> {
  await sqlFixture(
    'a pager needs 51 people and invitations are capped at 30 accepted an hour',
    tenant.id,
    `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, display_name)
     SELECT s.tenant_id, gen_random_uuid(), 'staff', 'seed.' || lpad(g::text, 2, '0') || '.' || $3 || '@pager.regress.example',
            'seed.' || lpad(g::text, 2, '0') || '.' || $3 || '@pager.regress.example', 'Seeded colleague ' || lpad(g::text, 2, '0')
       FROM (SELECT $1::uuid AS tenant_id) s CROSS JOIN generate_series(1, $2::int) g WHERE s.tenant_id = $1`,
    [n, RUN],
  );
}

/** 51 outstanding invitations: the invitations pager's second page. */
async function sqlSeedInvites(tenant: Tenant, n: number): Promise<void> {
  const admin = await principalIdOf(tenant, userOf(tenant, 'admin'));
  await sqlFixture(
    'a pager needs 51 invitations and the API mints 50 an hour',
    tenant.id,
    `INSERT INTO identity.invites (tenant_id, id, email, token_hash, expires_at, created_by, kind, display_name)
     SELECT s.tenant_id, gen_random_uuid(), 'invitee.' || lpad(g::text, 2, '0') || '.' || $3 || '@pager.regress.example',
            sha256(convert_to('pager:' || g || ':' || $3, 'UTF8')), now() + interval '7 days', $4::uuid, 'staff', 'Seeded invitee ' || lpad(g::text, 2, '0')
       FROM (SELECT $1::uuid AS tenant_id) s CROSS JOIN generate_series(1, $2::int) g WHERE s.tenant_id = $1`,
    [n, RUN, admin],
  );
}

const own = ownTenantOnce('pagers', ['admin'], async (tenant) => {
  await sqlSeedPrincipals(tenant, 51);
  await sqlSeedInvites(tenant, 51);
});
let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
});

test('T-SET-067 · L5 people: the pager', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/people');
  const people = card(page, /^People — /);
  await expect(people.locator('h2.ct')).toHaveText('People — 52 active of 52');
  await expect(pagerCount(people)).toHaveText('Showing 1–50 of 52 people');
  await expect(people.locator('tbody tr')).toHaveCount(50);
  await people.getByRole('link', { name: 'Next page' }).click();
  await expect(pagerCount(card(page, /^People — /))).toHaveText('Showing 51–52 of 52 people');
  await expect(card(page, /^People — /).locator('tbody tr')).toHaveCount(2);
  await card(page, /^People — /).getByRole('link', { name: 'Previous page' }).click();
  await expect(pagerCount(card(page, /^People — /))).toHaveText('Showing 1–50 of 52 people');
  await expect(card(page, /^People — /).locator('tbody tr')).toHaveCount(50);
});

test('T-SET-068 · L5 invitations: a pager of its own', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/people');
  const invites = card(page, 'Outstanding invitations');
  await expect(pagerCount(invites)).toHaveText('Showing 1–50 of 51 invitations');
  await invites.getByRole('link', { name: 'Next page' }).click();
  await expect(page).toHaveURL(/[?&]icursor=/);
  expect(new URL(page.url()).searchParams.get('cursor')).toBeNull();
  await expect(pagerCount(card(page, 'Outstanding invitations'))).toHaveText('Showing 51–51 of 51 invitations');
  await expect(pagerCount(card(page, /^People — /))).toHaveText('Showing 1–50 of 52 people');
});
