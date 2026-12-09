import { setDefaultResultOrder } from 'node:dns';
import { defineConfig, devices } from '@playwright/test';

/**
 * The regression suite (`docs/audit/testing/test-plan.md`), apart from the gate.
 *
 * `pnpm test:regression` runs it through `scripts/e2e-regression.mjs`, which
 * brings review mode up on a throwaway `cog_regress` database first. The gate
 * config (`playwright.config.ts`) ignores `e2e/regression/`, so `pnpm test:e2e`
 * and `pnpm verify` are unchanged by it.
 *
 * Projects (plan Part 1 §8):
 * - `setup` provisions the tenant pool;
 * - `ui` and `api` run in parallel, one tenant per module;
 * - `stack` runs after them, alone: tests that degrade the whole stack for
 *   everything after them (the pool deadlock, the body-size stall, the
 *   provisioning ceiling);
 * - `stack-last` runs last of all, alone: tests that lock a whole app out for
 *   their window (the sign-in lockout).
 */

const CI = process.env['CI'] === 'true';

/**
 * `localhost` is reached over IPv4, by the browser and by the suite's own requests (TOOLING-DEFECTS 32). Both resolve
 * it to `::1` first, and Docker Desktop's IPv6 loopback forwarding resets connections in a burst: 5 of 24 parallel
 * chunk requests in one round over `::1`, none in 15 rounds over 127.0.0.1. A page whose chunks were reset never
 * hydrated, and the test timed out waiting for it. The name stays `localhost`, so origins and cookies are unchanged;
 * only its address is pinned. This config is loaded in every worker, so the Node half holds there too.
 */
setDefaultResultOrder('ipv4first');
const LOCALHOST_V4 = '--host-resolver-rules=MAP localhost 127.0.0.1';
/** The runner names each invocation (`<run>-<phase>`); a direct `playwright test` run writes to `adhoc`. */
const OUT = process.env['E2E_REGRESS_OUT'] ?? 'adhoc';

/**
 * The suite's own output folders sit inside `testDir`. A test may plant a
 * spec under its output path, and one that did made every later run fail to
 * load ("test is not defined"). So every project ignores them: a project's
 * `testIgnore` replaces the top-level one, so it is spelled out on each.
 */
const OUTPUT = [/[\\/]e2e[\\/]regression[\\/](?:results|report)[\\/]/];

export default defineConfig({
  testDir: './e2e/regression',
  fullyParallel: true,
  forbidOnly: CI,
  retries: 0,
  workers: Number(process.env['E2E_REGRESS_WORKERS'] ?? (CI ? 2 : 4)),
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // Per-run folders: several runs can go at once (`--reuse` while writing
  // tests), and Playwright empties its output folder when it starts — one
  // shared folder would delete another run's traces and report.
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: `e2e/regression/report/${OUT}` }],
    ['json', { outputFile: `e2e/regression/results/${OUT}/results.json` }],
  ],
  outputDir: `e2e/regression/results/${OUT}`,
  use: {
    ...devices['Desktop Chrome'],
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
    launchOptions: { args: [LOCALHOST_V4] },
  },
  projects: [
    { name: 'setup', testMatch: /setup\/.*\.setup\.ts$/, testIgnore: OUTPUT },
    { name: 'ui', testMatch: /\.spec\.ts$/, testIgnore: [...OUTPUT, /\.api\.spec\.ts$/, /\.stack\.spec\.ts$/], dependencies: ['setup'] },
    { name: 'api', testMatch: /\.api\.spec\.ts$/, testIgnore: OUTPUT, dependencies: ['setup'] },
    // Depends on setup only: a dependency must PASS before its dependants run,
    // so depending on `ui` would skip every stack test after one UI failure.
    // The runner runs this project on its own, after the others (never alongside).
    { name: 'stack', testMatch: /\.stack\.spec\.ts$/, testIgnore: [...OUTPUT, /\.last\.stack\.spec\.ts$/], fullyParallel: false, dependencies: ['setup'] },
    // Tests that lock a whole app out for its window (the C-8 sign-in lockout,
    // 15 minutes): after every other stack test, which they would otherwise
    // break. The runner runs this project after `stack`, on its own.
    { name: 'stack-last', testMatch: /\.last\.stack\.spec\.ts$/, testIgnore: OUTPUT, fullyParallel: false, dependencies: ['setup'] },
  ],
});
