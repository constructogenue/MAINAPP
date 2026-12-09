import type { Page, Response } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { ORIGIN } from '../support/env';
import { GREETING, anonContext, closeContexts, submitCredential, userOf } from './_helpers';

/**
 * T-AUTH: where the staff app sends someone after sign-in. `proxy.ts` carries
 * the path in `next`; `signIn` keeps it only if `/^\/(?!\/)[^\s]*$/` accepts
 * it (`apps/web/app/actions/session.ts`), otherwise Today.
 */

test.afterEach(async () => {
  await closeContexts();
});

/** Stub every request to example.org, so a redirect there is seen without touching the network. */
async function stubExampleOrg(page: Page): Promise<() => number> {
  let hits = 0;
  await page.route('http://example.org/**', async (route) => {
    hits += 1;
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title><h1>not the product</h1>' });
  });
  await page.route('https://example.org/**', async (route) => {
    hits += 1;
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title><h1>not the product</h1>' });
  });
  return () => hits;
}

async function expectToday(page: Page): Promise<void> {
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
}

/** Where the action told the browser to go: `x-action-redirect`, without the mode Next appends after `;`. */
async function actionRedirect(res: Response | null): Promise<string> {
  if (res === null) throw new Error('the sign-in action answered nothing the browser kept');
  return ((await res.headerValue('x-action-redirect')) ?? '').split(';')[0] ?? '';
}

test('T-AUTH-055 · `next` with a backslash is an open redirect', { tag: ['@bug'] }, async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  const hits = await stubExampleOrg(page);
  await page.goto('/sign-in?next=%2F%5Cexample.org%2Fphish');
  const res = await submitCredential(page, userOf(tenant, 'admin'));
  const redirect = await actionRedirect(res);
  await bug(['N-14', 'RPT-C-11'], {
    symptom: async () => {
      expect(redirect).toBe('/\\example.org/phish');
      await expect(page).toHaveURL('http://example.org/phish');
      expect(hits()).toBe(1);
    },
    fixed: async () => {
      expect(redirect).toBe('/');
      await expectToday(page);
      expect(hits()).toBe(0);
    },
  });
});

test('T-AUTH-056 · `next=//host` is refused', async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  const hits = await stubExampleOrg(page);
  await page.goto('/sign-in?next=%2F%2Fexample.org%2Fphish');
  await submitCredential(page, userOf(tenant, 'admin'));
  await expectToday(page);
  await page.reload();
  await expectToday(page);
  expect(hits()).toBe(0);
});

test('T-AUTH-057 · An absolute or `javascript:` `next` is refused', async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  const hits = await stubExampleOrg(page);
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    void d.dismiss();
  });
  for (const next of ['https%3A%2F%2Fexample.org', 'javascript%3Aalert(1)']) {
    await page.context().clearCookies();
    await page.goto(`/sign-in?next=${next}`);
    await submitCredential(page, userOf(tenant, 'admin'));
    await expectToday(page);
    await page.reload();
    await expectToday(page);
  }
  expect(dialogs).toBe(0);
  expect(hits()).toBe(0);
});

test('T-AUTH-058 · A `next` holding whitespace is refused', async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in?next=%2Ftasks%20x');
  await expect(page.locator('input[type="hidden"][name="next"]')).toHaveValue('/tasks x');
  await submitCredential(page, userOf(tenant, 'admin'));
  await expectToday(page);
  expect(page.url()).toBe(`${ORIGIN.web}/`);
  await page.reload();
  await expectToday(page);
});
