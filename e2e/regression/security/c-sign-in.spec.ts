import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { APPS } from '../../routes';
import { ORIGIN } from '../support/env';
import { expectNotThrottled } from '../support/throttle';
import { GREETING, addressFor, anonContext, closeContexts, credentialField, identityProviderControl, submitCredential } from '../auth/_helpers';
import { readWorld } from './_helpers-c';

/**
 * T-SEC part c, the sign-in form (273, 274, 275). A valid credential signs in without counting a failure, and
 * every web context carries an address of its own for its sign-ins (`docs/ARCHITECTURE.md` §12 row 45).
 */

test.afterEach(async () => {
  await closeContexts();
});

/** Stub every request to example.org, so a redirect there is seen without touching the network. */
async function stubExampleOrg(page: Page): Promise<() => number> {
  let hits = 0;
  for (const scheme of ['http', 'https']) {
    await page.route(`${scheme}://example.org/**`, async (route) => {
      hits += 1;
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title><h1>not the product</h1>' });
    });
  }
  return () => hits;
}

/** Wait for the sign-in to leave the sign-in page (or the origin), and say where the browser is. */
async function landing(page: Page): Promise<{ host: string; path: string }> {
  const web = new URL(ORIGIN.web);
  await page.waitForURL((u) => !(u.host === web.host && u.pathname === '/sign-in'), { timeout: 15_000 });
  const u = new URL(page.url());
  return { host: u.host, path: `${u.pathname}${u.search}` };
}

async function expectToday(page: Page): Promise<void> {
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
}

test('T-SEC-273 · Open redirect after sign-in: backslash forms of `next` leave the origin', { tag: ['@bug'] }, async ({ browser, testId }) => {
  const w = await readWorld();
  // each form in a signed-out context of its own
  // the fourth is on this origin as written, and its parsed path is `//example.org`: another site once followed
  const forms = ['%2F%5Cexample.org%2Fphish', '%2F%5C%5Cexample.org', '%2F%09%2Fexample.org', '%2F..%2F%2Fexample.org'] as const;
  const landed: Array<{ host: string; path: string; hits: number }> = [];
  const reloaded: Array<{ host: string; path: string }> = [];
  for (const [i, next] of forms.entries()) {
    const { page } = await anonContext(browser, 'web', { forwardedFor: addressFor(testId, i) });
    const hits = await stubExampleOrg(page);
    await page.goto(`/sign-in?next=${next}`);
    await submitCredential(page, w.admin);
    const where = await landing(page);
    landed.push({ ...where, hits: hits() });
    await expectNotThrottled(page);
    // and the same place after a reload
    await page.reload();
    const u = new URL(page.url());
    reloaded.push({ host: u.host, path: `${u.pathname}${u.search}` });
  }
  // a reload leaves where the browser is as it was, in both branches
  for (const [i, l] of landed.entries()) expect(reloaded[i], `form ${String(i)} after a reload`).toEqual({ host: l.host, path: l.path });

  await bug('RPT-C-11', {
    symptom: async () => {
      // the first two are paths the sign-in's check lets through and the browser reads as another host
      expect(landed[0]).toEqual({ host: 'example.org', path: '/phish', hits: 1 });
      expect(landed[1]).toEqual({ host: 'example.org', path: '/', hits: 1 });
      // the third holds whitespace, which the check refuses: Today
      expect(landed[2]).toEqual({ host: new URL(ORIGIN.web).host, path: '/', hits: 0 });
    },
    fixed: async () => {
      for (const l of landed) expect(l).toEqual({ host: new URL(ORIGIN.web).host, path: '/', hits: 0 });
    },
  });
});

test('T-SEC-274 · Sign-in `next`: protocol-relative and absolute URLs are refused; same-origin paths with query are kept', async ({ browser, testId }) => {
  const w = await readWorld();
  const kept = `/projects/${w.projectX.id}/boq?sort=amount%3Adesc`;
  const cases: Array<{ next: string; lands: string }> = [
    { next: '%2F%2Fexample.org', lands: `${ORIGIN.web}/` },
    { next: 'https%3A%2F%2Fexample.org', lands: `${ORIGIN.web}/` },
    { next: encodeURIComponent(kept), lands: `${ORIGIN.web}${kept}` },
  ];
  for (const [i, c] of cases.entries()) {
    const { page } = await anonContext(browser, 'web', { forwardedFor: addressFor(testId, i) });
    const hits = await stubExampleOrg(page);
    await page.goto(`/sign-in?next=${c.next}`);
    await submitCredential(page, w.admin);
    await landing(page);
    await expectNotThrottled(page);
    for (const pass of ['straight away', 'after a reload']) {
      if (pass === 'after a reload') await page.reload();
      await expect(page, `${c.next} ${pass}`).toHaveURL(c.lands);
    }
    if (i < 2) await expectToday(page);
    else await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    expect(hits(), `${c.next}: nothing was fetched from example.org`).toBe(0);
  }
});

test('T-SEC-275 · Sign-in credential field invites the browser to save the shared key', { tag: ['@bug'] }, async ({ browser }) => {
  const seen: Record<string, { autocomplete: string | null; type: string }> = {};
  const idp: Record<string, boolean> = {};
  for (const app of APPS) {
    const { page } = await anonContext(browser, app);
    await page.goto('/sign-in');
    await expectNotThrottled(page);
    const field = credentialField(page);
    if ((await field.count()) === 0) {
      seen[app] = { autocomplete: null, type: 'none' };
      idp[app] = await identityProviderControl(page).first().isVisible();
      continue;
    }
    seen[app] = { autocomplete: await field.getAttribute('autocomplete'), type: await field.evaluate((el) => (el as HTMLInputElement).type) };
  }

  await bug('RPT-C-9', {
    symptom: async () => {
      for (const app of APPS) expect(seen[app], app).toEqual({ autocomplete: 'username', type: 'text' });
    },
    fixed: async () => {
      // autocomplete off, or a password field, or no typed credential field and an identity provider's control in its place
      for (const app of APPS) {
        const s = seen[app];
        expect(s?.autocomplete === 'off' || s?.type === 'password' || (s?.type === 'none' && idp[app] === true), `${app}: ${JSON.stringify(s)}`).toBe(true);
      }
    },
  });
});
