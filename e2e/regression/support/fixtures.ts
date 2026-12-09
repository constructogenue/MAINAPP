import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { api, type Api } from './api';
import { pageAs } from './auth';
import type { AppName } from './env';
import { tenantFor, type Role, type Tenant } from './tenants';

/**
 * The suite's `test`: Playwright's, plus what every regression test needs.
 *
 * - `tenant` — this module's pooled tenant (plan Part 1 §3).
 * - `as(role, app?)` — a page signed in as that role of the tenant; contexts
 *   are closed after the test.
 * - `asUser(credential, app?, { dead? })` — a page signed in as any principal
 *   (a portal login, a seeded demo user, the operator), optionally on the
 *   app's dead-API copy (plan §6).
 * - `apiAs(role)` / `apiAsUser(credential)` — the API as that principal.
 * - `testId` — the plan ID, taken from the title (`T-CRM-001 · …`).
 */

interface RegressionFixtures {
  tenant: Tenant;
  as: (role: Role, app?: AppName) => Promise<Page>;
  asUser: (credential: string, app?: AppName, options?: { dead?: boolean }) => Promise<Page>;
  apiAs: (role: Role) => Api;
  apiAsUser: (credential: string | null) => Api;
  testId: string;
}

export const test = base.extend<RegressionFixtures>({
  tenant: async ({}, use, testInfo) => {
    await use(tenantFor(testInfo));
  },
  testId: async ({}, use, testInfo) => {
    const m = /^(T-[A-Z]+-\d{3})\b/.exec(testInfo.title);
    if (m === null || m[1] === undefined) throw new Error(`test title must start with its plan ID (T-XXX-nnn): "${testInfo.title}"`);
    await use(m[1]);
  },
  asUser: async ({ browser }, use) => {
    const opened: BrowserContext[] = [];
    await use(async (credential, app = 'web', options = {}) => {
      const { context, page } = await pageAs(browser, app, credential, options);
      opened.push(context);
      return page;
    });
    for (const c of opened) await c.close();
  },
  as: async ({ tenant, asUser }, use) => {
    await use(async (role, app = 'web') => {
      const credential = tenant.users[role];
      if (credential === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
      return asUser(credential, app);
    });
  },
  apiAs: async ({ tenant }, use) => {
    await use((role) => {
      const credential = tenant.users[role];
      if (credential === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
      return api(credential);
    });
  },
  apiAsUser: async ({}, use) => {
    await use((credential) => api(credential));
  },
});

export { expect };
