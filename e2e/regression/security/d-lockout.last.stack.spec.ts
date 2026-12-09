import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { request, type ApiResponse } from '../support/api';
import { db } from '../support/db';
import { ORIGIN, RUN, type AppName } from '../support/env';
import { bug } from '../support/known-bugs';
import { spentSignInBuckets } from '../support/throttle';
import { PORTAL_REFUSED, anonContext, closeContexts, expectOrganisations, expectRefused, signInButton, submitCredential } from '../auth/_helpers';
import { runnerHits } from './_helpers-c';
import { expect, test, type Dsec, type Obj } from './_helpers-d';

/**
 * T-SEC-298 … 301: the sign-in lockouts of the three small apps, and the direct API caller. A `*.last.stack.spec.ts`
 * file: the app rows spend one address's sign-ins for 15 minutes, and the last row fills the runner's own address bucket, so
 * nothing may run after this file in the same window. Never run by an implementer.
 *
 * What this file leaves behind relies on `cog_regress` being recreated by every run (plan, "The buckets live in
 * Postgres"): the locked buckets and the throwaway identities stay in `identity.rate_windows` for their 15-minute
 * window. A `--reuse` run started inside those 15 minutes inherits locked buckets, and every sign-in from those addresses
 * and the runner's own is refused until the window ends. `freshWindow` below waits
 * for a quiet window before each row, so a second run of this file is slow, not wrong.
 */

test.describe.configure({ mode: 'serial' });

const LOCKED = 'Too many requests for sign-in. Try again after the time in Retry-After.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const windowLeft = (): number => 900 - (Math.floor(Date.now() / 1000) % 900);

/**
 * Wait until no sign-in address bucket is spent in the current window (T-AUTH-083 runs just before this file and locks
 * the vendor portal's bucket; so does an earlier row of this one), and until at least 150 s of the window remain, so
 * that 50 failures are counted in one window.
 */
async function freshWindow(): Promise<void> {
  for (let guard = 0; guard < 3; guard += 1) {
    const spent = await spentSignInBuckets();
    if (spent.length === 0 && windowLeft() >= 150) return;
    await sleep((windowLeft() + 2) * 1000);
  }
}

async function failSignIns(page: import('@playwright/test').Page, app: AppName, n: number, tag: string): Promise<void> {
  await page.goto(`${ORIGIN[app]}/sign-in`);
  for (let i = 0; i < n; i += 1) {
    await submitCredential(page, `wrong.${String(i)}.${tag}@lockout.example`);
    await expectRefused(page, PORTAL_REFUSED);
    await expect(signInButton(page)).toHaveText('Sign in');
  }
}

async function portalRow(d: Dsec, browser: import('@playwright/test').Browser, asUser: (c: string, a?: AppName) => Promise<import('@playwright/test').Page>, app: 'vendor-portal' | 'client-portal', credential: string, path: string, heading: string): Promise<void> {
  await freshWindow();
  const valid = await asUser(credential, app);
  await valid.goto(path);
  await expect(valid.getByRole('heading', { level: 1, name: heading }).first()).toBeVisible();
  try {
    const attacker = await anonContext(browser, app);
    await failSignIns(attacker.page, app, 50, `${d.testId.toLowerCase()}.${String(Date.now())}`);
    await valid.goto(path);
    // Plan deviation: as T-AUTH-083, B's session is already open, and the lockout shows as the refusal the page draws
    await bug('RPT-C-8', {
      symptom: async () => {
        await expect(valid.getByText(LOCKED)).toBeVisible();
        await expect(valid.getByRole('heading', { level: 1, name: heading })).toHaveCount(0);
      },
      fixed: async () => {
        await expect(valid.getByRole('heading', { level: 1, name: heading }).first()).toBeVisible();
        await expect(valid.getByText(LOCKED)).toHaveCount(0);
      },
    });
  } finally {
    await closeContexts();
  }
}

// T-SEC-298 repeats what T-AUTH-083 does to the vendor portal (50 failures, then a signed-in vendor is refused); it is
// kept as its own row because the plan lists it, and it asserts the plan's page (/bills) and heading. It cannot run in
// the same window as T-AUTH-083, hence `freshWindow`.
test('T-SEC-298 · Vendor portal: 50 failed sign-ins lock every vendor-portal user of every tenant out for 15 minutes', { tag: ['@bug'] }, async ({ d, browser, asUser }) => {
  test.setTimeout(2_100_000);
  await portalRow(d, browser, asUser, 'vendor-portal', d.world.vendorLogin, '/bills', 'Your bills');
});

test('T-SEC-299 · Client portal: the same lockout', { tag: ['@bug'] }, async ({ d, browser, asUser }) => {
  test.setTimeout(2_100_000);
  await portalRow(d, browser, asUser, 'client-portal', d.world.clientLogin, '/', 'Your projects');
});

test('T-SEC-300 · Admin console: the same lockout, for operators', { tag: ['@bug'] }, async ({ d, browser, asUser }) => {
  test.setTimeout(2_100_000);
  await freshWindow();
  // This row counts all 50 failures, so none of the host's fifty may be spent in this window already, and
  // `freshWindow` waits only for a bucket that is full.
  const spentThisWindow = Number(
    await db.value(
      `SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows WHERE bucket LIKE 'sign-in:address:%' AND window_start = to_timestamp(floor(extract(epoch FROM now()) / 900) * 900)`,
    ),
  );
  if (spentThisWindow > 0) await sleep((windowLeft() + 2) * 1000);
  const buckets = async (kind: 'identifier' | 'address'): Promise<number> =>
    Number(await db.value(`SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows WHERE bucket LIKE $1`, [`sign-in:${kind}:%`]));
  try {
    const attacker = await anonContext(browser, 'admin');
    const identifiersBefore = await buckets('identifier');
    const addressBefore = await buckets('address');
    await failSignIns(attacker.page, 'admin', 50, `${d.testId.toLowerCase()}.${String(Date.now())}`);
    const identifiers = (await buckets('identifier')) - identifiersBefore;
    const address = (await buckets('address')) - addressBefore;
    const ops = await asUser(PLATFORM_OPERATOR.email, 'admin');
    await ops.goto('/');
    await bug('CF-RG-02', {
      symptom: async () => {
        expect(identifiers + address, 'the console counted none of the 50 failures').toBe(0);
      },
      fixed: async () => {
        // each failure is charged to its own identifier and to the address it came from, as a tenant's is
        expect(identifiers, 'every one of the 50 failures, by identifier').toBe(50);
        expect(address, 'and by address').toBe(50);
      },
    });
    // The plan's outcome: the operator's session is not a sign-in, so another person's failures do not refuse it.
    await bug('RPT-C-8', {
      symptom: async () => {
        await expect(ops.getByText(LOCKED)).toBeVisible();
      },
      fixed: async () => {
        await expectOrganisations(ops);
        await expect(ops.getByText(LOCKED)).toHaveCount(0);
      },
    });
  } finally {
    await closeContexts();
  }
});

test('T-SEC-301 · Direct API caller: x-cog-browser-address without the server key is ignored', { tag: ['@bug'] }, async () => {
  test.setTimeout(2_100_000);
  await freshWindow();
  // The runner's own bucket: every call that names no trusted browser lands in it. It may already hold failures
  // (other tests fail from the runner's address on purpose), so the 429 is expected exactly when it reaches 50:
  // a peek refuses once hits >= 50, so request i (0-based) is refused when start + i >= 50.
  const start = await runnerHits();
  const refusedFrom = Math.max(0, 50 - start);
  const answers: ApiResponse<Obj>[] = [];
  for (let i = 0; i <= refusedFrom; i += 1) {
    // a new claimed address each time and no server key: the claim must not choose the bucket
    answers.push(await request<Obj>(`ghost-${RUN}-${String(i)}-301@x.example`, 'GET', '/api/v1/shell/counts', undefined, { headers: { 'x-cog-browser-address': `198.18.77.${String((i % 250) + 1)}` } }));
  }
  const before = answers.slice(0, refusedFrom);
  const refused = answers[refusedFrom];
  expect(refused?.status, `the ${String(refusedFrom + 1)}th request is the first refused as rate limited: ${refused?.text ?? ''}`).toBe(429);
  expect(refused?.body).toMatchObject({ code: 'RATE_LIMITED', message: LOCKED });
  expect(Number(refused?.headers.get('retry-after')), 'Retry-After names the wait').toBeGreaterThan(0);
  await bug('CF-RG-47', {
    symptom: async () => {
      expect(before.map((r) => r.status)).toEqual(before.map(() => 403));
      for (const r of before) expect(r.body).toMatchObject({ code: 'TENANT_NOT_RESOLVED', message: 'No organisation could be determined for this request.' });
    },
    fixed: async () => {
      expect(before.map((r) => r.status)).toEqual(before.map(() => 401));
      for (const r of before) expect(r.body).toMatchObject({ code: 'AUTH_INVALID', message: 'Those credentials are not valid.' });
    },
  });
});
