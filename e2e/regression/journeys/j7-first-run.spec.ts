import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { gstin, pan } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import { fillNewProject, newProjectForm, readMenu, success } from '../projects/_helpers';
import { card, tileTitles } from '../shell/_helpers';
import { PATH, field } from '../settings/_helpers-b';
import { followInvitation, inviteThroughPeople } from './_helpers-j5j6j7';
import { PROVISION, asApi, disableAllModules, istToday, journeyTenant, open, userOf } from './_helpers';

/**
 * T-JRN-078 to 085: J7, the first run of a new tenant, in a tenant of its own (`journeyTenant('firstrun')`, the administrator
 * only: nobody is invited into it, since a redeemed invitation would already count toward "Invite your team"). One serial block.
 *
 * Plan deviations written once:
 * - **Modules.** `provisionTenant` (`support/tenants.ts`) switches every optional module on, so the pool's tenants are ready
 *   for the design-build specs; a customer's first day has all eleven off. `beforeAll` switches them off through the route
 *   Settings › Modules writes (`disableAllModules`). Neither that nor the provisioning touches a setup step: T-JRN-078 reads
 *   the counter from `/api/v1/today/setup` first and finds `done: 0, total: 6`, and then the page.
 * - **T-JRN-082's address.** The step's button ("Add") links to `/projects?new=1` (`setup.tsx`, `STEP.projects.href`), without the
 *   plan's `#new-project` fragment; the form is open on arrival all the same, which is what the row asserts.
 * - **The buttons' words.** The plan's "Start" is "Enter" on Company details and "Add" on Add your projects (`setup.tsx`); only
 *   Connect Tally reads "Start".
 * - **T-JRN-078's tiles.** See the comment at the assertion: the first tile reads "—", not ₹0.00.
 * - **T-JRN-084's fixed branch.** "Redemption works and the step completes" is driven the way a customer does it: the link
 *   opened in a browser with no session, signed in with the invitee's address (T-JRN-073). The step then reads done and the
 *   counter goes up by one.
 * - **T-JRN-085** asserts the cause the plan names, "admin lacks `create_po`", in its symptom, and in its fixed branch that
 *   the administrator holds it now (N-05), from the administrator's entitlements.
 */

test.describe.serial('J7 · the first run of a new tenant', () => {
  let t: Tenant;

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    t = await journeyTenant('firstrun', ['admin']);
    await disableAllModules(t);
  });

  // the page prints the server's India day, so the expected line is built from the database clock (`istToday`), never from the
  // runner's own clock, which can be a different day for the hours between 18:30 and 24:00 UTC
  const DATE_LINE = async (): Promise<string> =>
    new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${await istToday()}T00:00:00Z`));
  const subLine = (page: Page): Locator => page.locator('main header.pgh p.ps');
  const setupStep = (page: Page, name: string): Locator => page.locator('main section.card.setup ol > li').filter({ has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
  const stepsDone = async (): Promise<{ done: number; total: number }> => {
    const res = await asApi(userOf(t, 'admin')).get<{ done: number; total: number }>('/api/v1/today/setup');
    expect(res.status).toBe(200);
    return { done: res.body.done, total: res.body.total };
  };

  test('T-JRN-078 · J7.1 First run: a new tenant\'s administrator lands on Getting started', async ({ asUser }) => {
    expect(await stepsDone()).toEqual({ done: 0, total: 6 });
    const page = await asUser(userOf(t, 'admin'));
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      else await open(page, '/');
      await expect(page.locator('main header.pgh nav.subtabs a')).toHaveText(['Today', 'Getting started']);
      await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 0 of 6 setup steps done`);
      const tiles = await tileTitles(page);
      expect(tiles).toEqual(['Margin at risk', 'Payables this week', 'Overdue receivables', 'Unsigned variations']);
      // Plan deviation: the plan says every tile reads ₹0.00. "Margin at risk" has no figure to show before any project has a
      // BOQ: it reads "—" and says why, so it is the one tile asserted by its words.
      await expect(card(page, 'Margin at risk')).toContainText('No project has a BOQ yet, so there is no cost budget to measure approved orders against.');
      await expect(card(page, 'Margin at risk')).not.toContainText('₹');
      for (const title of tiles.slice(1)) await expect(card(page, title)).toContainText('₹0.00');
    }
    await page.locator('main header.pgh nav.subtabs a').filter({ hasText: 'Getting started' }).click();
    await expect(page).toHaveURL(/\/\?tab=setup$/);
    await expect(page.locator('main section.card.setup ol > li b')).toHaveText([
      'Company details',
      'Add your projects',
      'Add your vendors',
      'Invite your team',
      'Connect Tally',
      'Review your tax settings',
    ]);
    await expect(page.locator('main section.card.setup ol > li.done')).toHaveCount(0);
    await expectNotThrottled(page);
  });

  test('T-JRN-079 · J7.2 Company details count as a step', async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    await open(page, '/?tab=setup');
    await setupStep(page, 'Company details').getByRole('link', { name: 'Enter' }).click();
    await expect(page).toHaveURL(/\/settings\/company$/);
    const form = page.locator('main form').filter({ has: page.locator('input[name="gstin"]') });
    await formHydrated(form);
    const g = gstin(`jrn:firstrun:${t.slug}`, '29');
    const p = pan(`jrn:firstrun:${t.slug}`, 'C');
    const address = '4th Floor, Koramangala Industrial Layout, Bengaluru 560095';
    await field(form, 'gstin').fill(g);
    await field(form, 'pan').fill(p);
    await field(form, 'address').fill(address);
    await page.getByRole('button', { name: 'Save these details' }).click();
    await expect(page.getByText('Saved. These print on every document raised from now on.')).toBeVisible();
    const stored = await db.one(`SELECT gstin, pan, address FROM tenancy.company_profile WHERE tenant_id = $1`, [t.id]);
    expect([stored['gstin'], stored['pan'], stored['address']]).toEqual([g, p, address]);

    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      else await open(page, '/?tab=setup');
      await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 1 of 6 setup steps done`);
      await expect(setupStep(page, 'Company details')).toHaveClass(/\bdone\b/);
    }
    expect(await stepsDone()).toEqual({ done: 1, total: 6 });
    await expectNotThrottled(page);
  });

  test('T-JRN-080 · J7.3 Company promises a signatory field it lacks', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    await open(page, PATH.company);
    await expect(page.locator('main header.pgh h1.pt')).toHaveText('Company');
    await expect(page.locator('main form').filter({ has: page.locator('input[name="gstin"]') })).toHaveCount(1);
    await expectNotThrottled(page);
    await bug('N-17', {
      symptom: async () => {
        await expect(subLine(page)).toHaveText('The firm’s legal identity — name, address, PAN, the signatory.');
        await expect(page.locator('main form').getByLabel(/signator/i)).toHaveCount(0);
        await expect(page.locator('main form [name*="signator" i]')).toHaveCount(0);
      },
      fixed: async () => {
        await expect(page.locator('main form').getByLabel(/signator/i)).toHaveCount(1);
      },
    });
  });

  test('T-JRN-081 · J7.4 "Connect Tally › Start" opens Company', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    await open(page, '/?tab=setup');
    await setupStep(page, 'Connect Tally').getByRole('link', { name: 'Start' }).click();
    await expectNotThrottled(page);
    await bug('N-17', {
      symptom: async () => {
        await expect(page).toHaveURL(/\/settings\/company$/);
        await expect(page.locator('main header.pgh h1.pt')).toHaveText('Company');
      },
      fixed: async () => {
        await expect(page).not.toHaveURL(/\/settings\/company$/);
        await expect(page.locator('main')).toContainText('Tally');
      },
    });
  });

  test('T-JRN-082 · J7.5 Add your projects: the form opens and the first project counts', async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    await open(page, '/?tab=setup');
    await setupStep(page, 'Add your projects').getByRole('link', { name: 'Add' }).click();
    await expect(page).toHaveURL(/\/projects\?new=1$/);
    const form = newProjectForm(page);
    await expect(form).toBeVisible();
    await formHydrated(field(form, 'code'));
    await fillNewProject(form, { code: 'NAV-01', name: 'Navapath studio fit-out', clientName: 'Meher Holdings LLP' });
    await form.getByRole('button', { name: 'Create project' }).click();
    await expect(success(form)).toHaveText('NAV-01 created.');
    await expect(page).toHaveURL(/\/projects/);
    const stored = await db.one(`SELECT state, client_name, name FROM projects.projects WHERE tenant_id = $1 AND code = 'NAV-01'`, [t.id]);
    expect([stored['state'], stored['client_name'], stored['name']]).toEqual(['lead', 'Meher Holdings LLP', 'Navapath studio fit-out']);

    // the list shows it, and Getting started counts it, straight away and after a reload
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      await expect(page.locator('main table').getByText('NAV-01', { exact: true })).toHaveCount(1);
    }
    await open(page, '/?tab=setup');
    await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 2 of 6 setup steps done`);
    await expect(setupStep(page, 'Add your projects')).toHaveClass(/\bdone\b/);
    expect(await stepsDone()).toEqual({ done: 2, total: 6 });
    await expectNotThrottled(page);
  });

  test('T-JRN-083 · J7.6 Inside the first project, optional workflows are off', async ({ asUser }) => {
    const modules = expectStatus(await asApi(userOf(t, 'admin')).get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
    expect(modules.items).toHaveLength(11);
    expect(modules.items.filter((m) => m.enabled)).toEqual([]);
    const project = await db.one(`SELECT id::text AS id FROM projects.projects WHERE tenant_id = $1 AND code = 'NAV-01'`, [t.id]);
    const page = await asUser(userOf(t, 'admin'));
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      else await open(page, `/projects/${String(project['id'])}`);
      expect(await readMenu(page)).toEqual([
        '◂ All projects',
        'Overview',
        'Design (Drawings, Documents)', // the project's documents are a page of their own under Design (N-16)
        'Build (BOQ, Takeoff, Site, Recce, Measurements & imprest)', // per-project imprest sits under Build (N-18)
        'Procurement (Orders, Stock)',
        'Commercial (Variations, Bills, Client billing)',
        'People (Team)',
        'Reports',
      ]);
    }
    await expectNotThrottled(page);
  });

  test('T-JRN-084 · J7.7 The invite step can never complete', { tag: ['@bug'] }, async ({ asUser, browser, testId }) => {
    const colleague = `farhan.qureshi@${t.slug}.example`;
    const page = await asUser(userOf(t, 'admin'));
    const link = await inviteThroughPeople(page, colleague, 'Farhan Qureshi');
    const invite = async (): Promise<unknown> => (await db.one(`SELECT accepted_at FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [t.id, colleague]))['accepted_at'];
    expect(await invite()).toBeNull();
    // an invitation that is sent is not a team: the step waits for a person who has joined
    await open(page, '/?tab=setup');
    await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 2 of 6 setup steps done`);
    await expect(setupStep(page, 'Invite your team')).not.toHaveClass(/\bdone\b/);
    await page.reload();
    await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 2 of 6 setup steps done`);
    await followInvitation(browser, testId, link, colleague, async (_visitor, refused, landedOn) => {
      await bug('CF-NEW-03', {
        symptom: async () => {
          expect(landedOn).toMatch(/\/sign-in\?next=/);
          expect(refused).toBe(true);
          expect(await invite()).toBeNull();
          await page.reload();
          await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 2 of 6 setup steps done`);
          await expect(setupStep(page, 'Invite your team')).not.toHaveClass(/\bdone\b/);
          expect(await stepsDone()).toEqual({ done: 2, total: 6 });
        },
        fixed: async () => {
          expect(refused).toBe(false);
          expect(await invite()).not.toBeNull();
          await page.reload();
          await expect(subLine(page)).toHaveText(`${await DATE_LINE()} · 3 of 6 setup steps done`);
          await expect(setupStep(page, 'Invite your team')).toHaveClass(/\bdone\b/);
        },
      });
    });
  });

  test('T-JRN-085 · J7.8 "Raise an order" is a dead end for the firm\'s only user', { tag: ['@bug'] }, async ({ asUser }) => {
    const entitlements = expectStatus(await asApi(userOf(t, 'admin')).get<{ actions: string[] }>('/api/v1/identity/me/entitlements'), 200, 'entitlements');
    const page = await asUser(userOf(t, 'admin'));
    await open(page, '/');
    await page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }).click();
    await expect(page).toHaveURL(/\/purchase-orders\?new=1$/);
    await expectNotThrottled(page);
    await bug('N-05', {
      symptom: async () => {
        // the cause: the administrator does not hold the permission the page needs
        expect(entitlements.actions).not.toContain('create_po');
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
        const held = await asApi(userOf(t, 'admin')).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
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
});
