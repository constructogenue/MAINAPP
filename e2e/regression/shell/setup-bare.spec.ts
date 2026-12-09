import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { gstin, pan } from '../support/ids';
import { RUN } from '../support/env';
import {
  PROVISION,
  card,
  h1,
  open,
  ownTenantOnce,
  stat,
  userOf,
} from './_helpers';

/**
 * A new firm's first run: Getting started, and what Today offers a tenant that
 * holds only its provisioned administrator (the plan's `bare` fixture — no
 * invitation accepted, so "Invite your team" is not ticked).
 *
 * Two bare tenants: one that is only read (T-SHELL-142, 149, 150, 152, 162),
 * and one for T-SHELL-151, which saves the company details and so moves the
 * setup count the others assert on.
 */

test.describe.configure({ mode: 'default' });

const bare = ownTenantOnce('bare-read', ['admin'], async () => null);
const bareWrite = ownTenantOnce('bare-write', ['admin'], async () => null);

const STEPS = ['Company details', 'Add your projects', 'Add your vendors', 'Invite your team', 'Connect Tally', 'Review your tax settings'];

const DATE_LINE = () =>
  new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date());

test('T-SHELL-150 · Today: the Getting started tab', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await bare();
  const res = await api(userOf(tenant, 'admin')).get<{ done: number; total: number }>('/api/v1/today/setup');
  expect(res.status).toBe(200);
  expect({ done: res.body.done, total: res.body.total }).toEqual({ done: 0, total: 6 });
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const tabs = page.locator('main header.pgh nav.subtabs a');
  await expect(tabs).toHaveText(['Today', 'Getting started']);
  await expect(page.locator('main header.pgh p.ps')).toHaveText(`${DATE_LINE()} · 0 of 6 setup steps done`);
  await tabs.filter({ hasText: 'Getting started' }).click();
  await expect(page).toHaveURL(/\/\?tab=setup$/);
  const setup = page.locator('main section.card.setup');
  await expect(setup.locator('ol > li b')).toHaveText(STEPS);
  await expect(setup.locator('ol > li.done')).toHaveCount(0);
  await expect(page.locator('main .notice .t')).toHaveText('Four steps have no shortcut yet');
});

test('T-SHELL-151 · Getting started counts a step once it is done', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await bareWrite();
  const page = await asUser(userOf(tenant, 'admin'));
  // Settings › Company, through the form (the T-SET builder's fields: GSTIN and PAN)
  await open(page, '/settings/company');
  await page.locator('input[name="gstin"]').fill(gstin(`T-SHELL-151:${RUN}`));
  await page.locator('input[name="pan"]').fill(pan(`T-SHELL-151:${RUN}`));
  await page.getByRole('button', { name: 'Save these details' }).click();
  await expect(page.getByText('Saved. These print on every document raised from now on.')).toBeVisible();
  await open(page, '/?tab=setup');
  await expect(page.locator('main header.pgh p.ps')).toHaveText(`${DATE_LINE()} · 1 of 6 setup steps done`);
  const company = page.locator('main section.card.setup ol > li').filter({ has: page.locator('b', { hasText: /^Company details$/ }) });
  await expect(company).toHaveClass(/\bdone\b/);
  await expect(company.locator('.status')).toHaveText('Done');
  await page.reload();
  await expect(company).toHaveClass(/\bdone\b/);
  const res = await api(userOf(tenant, 'admin')).get<{ done: number }>('/api/v1/today/setup');
  expect(res.body.done).toBe(1);
});

test('T-SHELL-149 · A new firm\'s only user cannot raise the order Today offers', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await bare();
  const me = await api(userOf(tenant, 'admin')).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.status).toBe(200);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  await page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }).click();
  await expect(page).toHaveURL(/\/purchase-orders\?new=1$/);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-05', {
    symptom: async () => {
      // the cause: the administrator does not hold the permission the page needs
      expect(me.body.actions).not.toContain('create_po');
      const empty = page.locator('main .empty');
      await expect(empty.locator('.es-h')).toHaveText('No orders yet');
      await expect(empty.locator('p').first()).toHaveText('Raise the first one here, or from any project’s BOQ.');
      await expect(page.locator('#raise-order')).toHaveCount(0);
      await expect(page.locator('main').getByRole('button', { name: /Raise|New order/ })).toHaveCount(0);
    },
    fixed: async () => {
      // N-05's Expected: "can raise an order, or is told how to become able to". Holding the grant since the fix, a
      // firm with no vendor yet is told the step before the form (register one): that is how it becomes able to
      // the grant is held now, and this firm has no vendor: exactly the step before the form, which leads to Vendors,
      // straight away and after a reload
      const held = await api(userOf(tenant, 'admin')).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
      expect(held.body.actions).toContain('create_po');
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        const raiseSection = page.locator('#raise-order');
        await expect(raiseSection.locator('p').first(), pass).toHaveText('No active vendor is registered. Register one first.');
        await expect(raiseSection.getByRole('link', { name: 'Register one first.' }), pass).toHaveAttribute('href', '/vendors');
      }
    },
  });
});

test('T-SHELL-152 · "Connect Tally › Start" opens Company, which has no signatory field', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await bare();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/?tab=setup');
  const tally = page.locator('main section.card.setup ol > li').filter({ has: page.locator('b', { hasText: /^Connect Tally$/ }) });
  await tally.getByRole('link', { name: 'Start' }).click();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-17', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/settings\/company$/);
      await expect(page.locator('main header.pgh p.ps')).toHaveText('The firm’s legal identity — name, address, PAN, the signatory.');
      await expect(page.locator('main form').getByLabel(/signator/i)).toHaveCount(0);
      await expect(page.locator('main form [name*="signator" i]')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page).not.toHaveURL(/\/settings\/company$/);
      await expect(page.locator('main')).toContainText('Tally');
      await open(page, '/settings/company');
      await expect(page.locator('main form').getByLabel(/signator/i)).toHaveCount(1);
    },
  });
});

test('T-SHELL-162 · Today: Spend by trade package, and Pipeline', async ({ asUser }) => {
  // Plan deviation (fixture): "Spend by trade package" is in its empty state only
  // in a tenant with no order at all, so the row runs on the read-only bare tenant.
  test.setTimeout(PROVISION);
  const { tenant } = await bare();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const spend = card(page, 'Spend by trade package');
  await expect(spend.locator('.card-b')).toContainText('No order raised in');
  // Plan deviation (label): the plan calls the empty state's link "Orders"; it reads
  // "Raise an order" (`page.tsx`, SpendByTrade) and goes to the Orders list
  await spend.locator('.card-b').getByRole('link', { name: 'Raise an order' }).click();
  await expect(page).toHaveURL(/\/purchase-orders$/);
  await open(page, '/');
  await card(page, 'Pipeline').locator('.card-h').getByRole('link', { name: 'Sales' }).click();
  await expect(page).toHaveURL(/\/crm$/);
});

test('T-SHELL-142 · L1 approvals: nothing waiting', async ({ asUser }) => {
  // Plan deviation (fixture and role): a tenant with no pending order at all; the
  // bare tenant holds only its administrator (the plan says director; both reach
  // the queue through `purchase_orders`), and inviting a director would tick
  // "Invite your team" for T-SHELL-150.
  test.setTimeout(PROVISION);
  const { tenant } = await bare();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/approvals');
  await expect(h1(page)).toHaveText('Approvals');
  await expect(page.locator('main .empty .es-h')).toHaveText('Nothing is waiting');
  await expect(stat(page, 'Waiting for approval').locator('.v')).toHaveText('0');
  await expect(stat(page, 'Oldest waiting').locator('.v')).toHaveText('Nothing');
  await expect(stat(page, 'Who they wait on').locator('.v')).toHaveText('Nobody');
});
