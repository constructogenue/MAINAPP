import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, alerts, card, formWith, makeProject, optionsOf, portalAccount, refusal, saved, userOf, workerTenant, type ProjectRef, UNREACHABLE } from './_helpers-a';
import { elementHydrated, formHydrated } from '../support/hydration';
import { rerouteActionsToDead } from '../support/dead-api';

/**
 * T-SET-118–122: Client access (CTL-302, CTL-303).
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`). The
 * Project choice is read through a window of 200 projects, and the pooled
 * tenant gains projects on every run of every settings spec (review rule 5);
 * the `b-*` client-grant rows (247–252) also grant and revoke on the pool's
 * logins at the same moment. The client login is made once per tenant and
 * starts every row with no project linked.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;
let client: { email: string; principalId: string };

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
  client = await portalAccount(tenant, 'client', 'seta');
});

/** Unlink every project from the client login, through the API. */
async function unlinkAll(): Promise<void> {
  const links = await db.many(`SELECT subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, client.principalId]);
  for (const l of links) {
    expectStatus(
      await api(userOf(tenant, 'admin')).del(`/api/v1/settings/client-accounts/${client.principalId}/projects/${String(l['subject_id'])}`),
      [200, 204],
      'unlink a project',
    );
  }
}

async function grant(project: ProjectRef): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).post(`/api/v1/settings/client-accounts/${client.principalId}/projects`, { projectId: project.id }),
    [200, 201, 204],
    'grant a project',
  );
}

async function links(): Promise<Array<Record<string, unknown>>> {
  return db.many(`SELECT subject_kind, subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, client.principalId]);
}

function clientRow(page: Page): Locator {
  return card(page, /^Client logins — /).locator('tbody tr', { hasText: client.email });
}

test('T-SET-118 · Client access: give a project', async ({ asUser, testId }) => {
  await unlinkAll();
  const project = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/client-access');
  const form = formWith(clientRow(page), 'Give access');
  await formHydrated(form);
  await form.locator('select[name="projectId"]').selectOption({ label: project.name });
  await form.getByRole('button', { name: 'Give access' }).click();
  await expect(saved(form)).toHaveText('Done. They see it on their next request.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const canSee = clientRow(page).locator('td[data-label="Can see"]');
    await expect(canSee, pass).toHaveText(`${project.name} Revoke ${project.name}`);
    await expect(canSee.getByRole('button', { name: `Revoke ${project.name}` }), pass).toHaveCount(1);
  }
  expect(await links()).toEqual([{ subject_kind: 'client', subject_id: project.id }]);
});

test('T-SET-119 · Client access: the client portal shows the project', async ({ asUser, testId }) => {
  await unlinkAll();
  const project = await makeProject(tenant, testId);
  await grant(project);
  const portal = await asUser(client.email, 'client-portal');
  await portal.goto('/');
  await expectNotThrottled(portal);
  const listed = card(portal, 'Projects').getByRole('link');
  await expect(listed).toHaveCount(1);
  await expect(listed.locator('b')).toHaveText(project.name);
  await listed.click();
  await expect(portal).toHaveURL(new RegExp(`/projects/${project.id}$`));
  await expect(portal.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Progress' })).toHaveAttribute('aria-current', 'page');
});

test('T-SET-120 · Client access: projects already given are still offered', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await unlinkAll();
  const project = await makeProject(tenant, testId);
  await grant(project);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/client-access');
  await expect(clientRow(page).locator('td[data-label="Can see"]')).toContainText(project.name);
  const offered = (await optionsOf(clientRow(page).locator('select[name="projectId"]'))).map(([value]) => value);
  await expectNotThrottled(page);
  await bug('CF-MNY-16', {
    symptom: async () => {
      expect(offered.filter((v) => v === project.id)).toEqual([project.id]);
    },
    fixed: async () => {
      expect(offered).not.toContain(project.id);
    },
  });
});

test('T-SET-121 · Client access: revoke', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await unlinkAll();
  const project = await makeProject(tenant, testId);
  await grant(project);
  const page = await asUser(userOf(tenant, 'admin'));
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.goto('/settings/client-access');
  await clientRow(page).getByRole('button', { name: `Revoke ${project.name}` }).click();
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(clientRow(page).locator('td[data-label="Can see"]'), pass).toHaveText('Nothing — a login scoped to no project');
  }
  expect(dialogs, 'no confirmation is asked').toEqual([]);
  expect(await links()).toEqual([]);
  // the client's portal no longer lists it
  const whoami = await api(client.email).get<{ code?: string }>('/api/v1/portal/whoami');
  const portal = await asUser(client.email, 'client-portal');
  await portal.goto('/');
  await expectNotThrottled(portal);
  await bug('CF-RG-15', {
    // a client login scoped to no project: whoami runs clientProjectSummary(tx, '') (portal.ts:259) and answers 500
    symptom: async () => {
      expect(whoami.status).toBe(500);
      expect(whoami.body.code).toBe('INTERNAL');
      await expect(portal.locator('.notice[role="alert"] strong.t')).toHaveText('The server could not answer');
      await expect(portal.locator('.empty b.es-h')).toHaveCount(0);
    },
    fixed: async () => {
      expect(whoami.status).toBe(200);
      await expect(portal.locator('.empty b.es-h')).toHaveText('No project is linked to this account');
      await portal.reload();
      await expect(portal.locator('.empty b.es-h')).toHaveText('No project is linked to this account');
    },
  });
});

test('T-SET-122 · Client access: a refused revoke looks like success', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await unlinkAll();
  const project = await makeProject(tenant, testId);
  await grant(project);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await a.goto('/settings/client-access');
  await b.goto('/settings/client-access');
  await clientRow(a).getByRole('button', { name: `Revoke ${project.name}` }).click();
  await expect(clientRow(a).locator('td[data-label="Can see"]')).toHaveText('Nothing — a login scoped to no project');
  const answered = b.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/client-access');
  await clientRow(b).getByRole('button', { name: `Revoke ${project.name}` }).click();
  await answered;
  await expect(clientRow(b).locator('td[data-label="Can see"]')).toHaveText('Nothing — a login scoped to no project');
  // The replayed DELETE answers 200: removing a link already gone is idempotent (the plan
  // was corrected), so the stale tab has no refusal to discard.
  const replay = await api(userOf(tenant, 'admin')).del(`/api/v1/settings/client-accounts/${client.principalId}/projects/${project.id}`);
  expect(replay.status).toBe(200);
  expect(await links()).toEqual([]);

  // The refusal CF-MNY-17 describes, by the other path its log names: a login without `manage_users`
  // (finance reaches the page while N-01 is open) presses Revoke, and the API refuses it.
  if (isOpen('N-01')) {
    await grant(project);
    const finance = await asUser(userOf(tenant, 'finance'));
    await finance.goto('/settings/client-access');
    const refusedPost = finance.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/client-access');
    await clientRow(finance).getByRole('button', { name: `Revoke ${project.name}` }).click();
    await refusedPost;
    const direct = await api(userOf(tenant, 'finance')).del(`/api/v1/settings/client-accounts/${client.principalId}/projects/${project.id}`);
    expect(direct.status).toBe(403);
    expect(await links()).toEqual([{ subject_kind: 'client', subject_id: project.id }]);
    await expectNotThrottled(finance);
    await bug('CF-MNY-17', {
      symptom: async () => {
        // the row simply re-renders: the access is still there, and nothing says the revoke was refused
        await expect(clientRow(finance).getByRole('button', { name: `Revoke ${project.name}` })).toHaveCount(1);
        await expect(alerts(finance)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(alerts(finance)).toHaveCount(1);
      },
    });
  } else {
    // N-01 closed: finance is refused the whole page, so the refusal comes from
    // elsewhere. The admin's Revoke is answered by the dead-API copy
    // (`rerouteActionsToDead`), so the API call behind it fails. Today's action
    // ignores that and revalidates, and the whole page is redrawn: by the dead
    // copy, as its unreachable state. A fixed action returns its refusal to the
    // form, and the page stays. The access stays in place either way.
    await grant(project);
    const admin = await asUser(userOf(tenant, 'admin'));
    await admin.goto('/settings/client-access');
    const revoke = clientRow(admin).getByRole('button', { name: `Revoke ${project.name}` });
    await elementHydrated(revoke);
    await rerouteActionsToDead(admin, 'web');
    const sent = admin.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/client-access');
    await revoke.click();
    await sent;
    expect((await links()).length).toBe(1);
    await expectNotThrottled(admin);
    await bug('CF-MNY-17', {
      symptom: async () => {
        // the answer was discarded: the page was redrawn, with nothing said on the form
        await expect(admin.getByText(UNREACHABLE)).toBeVisible();
        await expect(alerts(admin)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(alerts(admin)).toHaveCount(1);
        await expect(revoke).toHaveCount(1);
      },
    });
  }
});
