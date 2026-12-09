#!/usr/bin/env node
// The browser step of the gate.
//
// It needs something no other step needs: four Next.js apps, the API, Postgres,
// MinIO and a seeded database. That is `docker compose`, which is the supported
// environment anyway (ADR-0015) — so this script does not build a parallel
// world, it starts the real one.
//
// **In review mode** (`docker-compose.review.yml`, `scripts/review.mjs`): the
// four apps built by `next build` and served by Next's standalone server, the
// API compiled and under plain node — what a reviewer and a customer see, not
// the dev servers. The dev servers lost pages (TOOLING-DEFECTS 21) and grew to
// 7.9 GiB in one shard (defect 28); a production build compiles every route
// before it serves one and held 0.2–0.4 GiB. The images are built from the
// checkout at the start of the step, so it measures the committed bytes. The
// stack is put back as it was found when the step ends: services that were
// running are running again, on their dev servers.
//
// **It never skips.** A step that skips when its environment is missing is the
// gate that was a prose checklist (defect 7): the isolation tests existed,
// passed, and were not in the gate, so step 4 was green for weeks without them.
// If the stack cannot be started, this exits non-zero and says why.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { choosePorts } from './ports.mjs';
import { REVIEW_COMPOSE_FILE, REVIEW_SERVICES, buildReviewImages, dropVmCache, sayVmCacheDrop } from './review.mjs';
import { checkWebPages, describe } from './web-pages.mjs';

// Published ports are CHOSEN, not assumed — see `scripts/ports.mjs`.
//
// The message this script used to print on a collision told the reader to set
// `MINIO_PORT=9010 WEB_PORT=3100` themselves, which needs them to know which
// port collided on a machine they may not own. It also has to agree with
// `compose-check.mjs`, which brings up the same stack one gate step earlier:
// when only that step moved a port, it restored the stack there and this step
// then failed trying to publish the default.
const { ports, moved } = choosePorts();
if (moved.length > 0) {
  process.stdout.write(`\n  published ports moved: ${moved.join(' ')}\n`);
}

const PORTS = {
  web: process.env['E2E_WEB_URL'] ?? `http://localhost:${ports['WEB_PORT']}`,
  admin: process.env['E2E_ADMIN_URL'] ?? `http://localhost:${ports['ADMIN_PORT']}`,
  'vendor-portal':
    process.env['E2E_VENDOR_URL'] ?? `http://localhost:${ports['VENDOR_PORTAL_PORT']}`,
  'client-portal':
    process.env['E2E_CLIENT_URL'] ?? `http://localhost:${ports['CLIENT_PORTAL_PORT']}`,
};
const API = process.env['E2E_API_URL'] ?? `http://localhost:${ports['API_PORT']}`;

// A database of its own, so a full gate never touches whatever a developer has
// in `cog`. Overridable, because the point is that it is disposable.
const DB = process.env['POSTGRES_DB'] ?? 'cog_e2e';

// The chosen ports go to compose AND to the browser suite, which reads the
// URLs from the environment. `devEnv` is the stack as a developer runs it, for
// putting it back at the end; `env` is review mode, for everything else.
/** @type {NodeJS.ProcessEnv} */
const devEnv = {
  ...process.env,
  POSTGRES_DB: DB,
  ...ports,
  E2E_API_URL: API,
  E2E_WEB_URL: PORTS.web,
  E2E_ADMIN_URL: PORTS.admin,
  E2E_VENDOR_URL: PORTS['vendor-portal'],
  E2E_CLIENT_URL: PORTS['client-portal'],
};
delete devEnv['COMPOSE_FILE'];
/** @type {NodeJS.ProcessEnv} */
const env = { ...devEnv, COMPOSE_FILE: REVIEW_COMPOSE_FILE };

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {object} [options]
 */
function run(command, argv, options = {}) {
  return spawnSync(command, argv, { stdio: 'inherit', shell: true, env, ...options });
}

/**
 * @param {string} command
 * @param {string[]} argv
 */
function quiet(command, argv) {
  return spawnSync(command, argv, { encoding: 'utf8', shell: true, env });
}

/**
 * Answering, and answering with a page: 404 is not ready.
 *
 * @param {string} url
 * @param {number} [ms]
 * @returns {Promise<boolean>}
 */
async function serving(url, ms = 5000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual' });
    clearTimeout(timer);
    return res.status > 0 && res.status !== 404;
  } catch {
    return false;
  }
}

/**
 * @param {string} what
 * @param {string} url
 * @param {number} seconds
 * @returns {Promise<boolean>}
 */
async function waitFor(what, url, seconds) {
  process.stdout.write(`  waiting for ${what} … `);
  for (let i = 0; i < seconds; i += 1) {
    if (await serving(url, 5000)) {
      process.stdout.write('up\n');
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  process.stdout.write('TIMED OUT\n');
  return false;
}

const APPS_DIR = fileURLToPath(new URL('../apps/', import.meta.url));
const ANY_ID = '00000000-0000-4000-8000-000000000001';

/**
 * Every page route of one app, each dynamic segment given a well-formed id.
 *
 * @param {string} dir
 * @param {string[]} [segments]
 * @returns {string[]}
 */
function pageRoutes(dir, segments = []) {
  /** @type {string[]} */
  const routes = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('_') || entry.name.startsWith('@')) continue;
      // an address no page answers: it is meant to answer 404
      if (entry.name === '[...missing]') continue;
      routes.push(...pageRoutes(join(dir, entry.name), [...segments, entry.name]));
    } else if (entry.name === 'page.tsx') {
      const path = segments
        .filter((s) => !(s.startsWith('(') && s.endsWith(')')))
        .map((s) => (s.startsWith('[') ? ANY_ID : s));
      routes.push(`/${path.join('/')}`);
    }
  }
  return routes;
}

/**
 * The pages an app answers 404 for although their file exists. Signed out, a
 * route the server knows redirects to sign-in or renders it; a route it has no
 * entry for answers 404.
 *
 * @param {string} dir  the app's directory under `apps/`
 * @param {string} base
 * @returns {Promise<string[]>}
 */
async function unmatchedPages(dir, base) {
  /** @type {string[]} */
  const unmatched = [];
  for (const path of pageRoutes(join(APPS_DIR, dir, 'app'))) {
    try {
      const res = await fetch(`${base}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      if (res.status === 404) unmatched.push(path);
    } catch {
      unmatched.push(`${path} (no answer)`);
    }
  }
  return unmatched;
}

/**
 * Every page file of an app is a page it serves; exits the step naming the ones it does not.
 *
 * @param {string} what
 * @param {string} dir
 * @param {string} base
 */
async function servesEveryPage(what, dir, base) {
  const missing = await unmatchedPages(dir, base);
  if (missing.length === 0) return;
  process.stderr.write(`\n  ${what} answers 404 for pages that exist: ${missing.join(', ')}\n`);
  finish(1);
}

/**
 * The compose services running now, by name; `null` when compose could not say. A failed `docker compose ps` once read
 * as nothing running, so `finish` stopped nothing and said nothing (gate 7, stopped for memory: TOOLING-DEFECTS 28).
 *
 * @returns {Set<string> | null}
 */
const runningServices = () => {
  const r = quiet('docker', ['compose', 'ps', '--status', 'running', '--services']);
  if (r.status !== 0) return null;
  return new Set(r.stdout.split(/\r?\n/).filter((s) => s !== ''));
};

// ── the same four apps with nothing behind them (4b) ───────────────────────
//
// `states.spec.ts` renders every screen with the API unreachable and requires
// the screen to SAY so. That needs an app whose API address leads nowhere, and
// the running apps must keep theirs — so each app runs a second time from the
// same image, on its own port, pointed at a closed port. They run in a phase of
// their own after the shards (4b).

const DEAD_BASE = Number.parseInt(process.env['E2E_DEAD_PORT_BASE'] ?? '3100', 10);
/** @type {Record<string, { service: string; dir: string; inner: number; host: number }>} */
const DEAD = {
  web: { service: 'web', dir: 'web', inner: 3000, host: DEAD_BASE },
  admin: { service: 'admin', dir: 'admin', inner: 3001, host: DEAD_BASE + 1 },
  'vendor-portal': { service: 'vendor-portal', dir: 'vendor-portal', inner: 3002, host: DEAD_BASE + 2 },
  'client-portal': { service: 'client-portal', dir: 'client-portal', inner: 3003, host: DEAD_BASE + 3 },
};
const deadName = (/** @type {string} */ app) => `cog-dead-api-${app}`;

/**
 * Start one copy: the old container goes, a new one starts from the review image.
 *
 * @param {string} app
 * @param {{ service: string; dir: string; inner: number; host: number }} d
 * @returns {boolean}
 */
function startDead(app, d) {
  quiet('docker', ['rm', '-f', '-v', deadName(app)]);
  const started = run('docker', [
    'compose', 'run', '-d', '--no-deps', '--name', deadName(app),
    '-p', `${String(d.host)}:${String(d.inner)}`,
    '-e', 'API_URL=http://127.0.0.1:9',
    d.service,
  ]);
  return started.status === 0;
}

for (const [app, d] of Object.entries(DEAD)) {
  env[`E2E_DEAD_${app.replace(/-/g, '_').toUpperCase()}_URL`] = `http://localhost:${String(d.host)}`;
}
const removeDead = () => {
  for (const app of Object.keys(DEAD)) quiet('docker', ['rm', '-f', '-v', deadName(app)]);
};

// ── 1. review mode, built from the checkout and started cold ───────────────

if (quiet('docker', ['info']).status !== 0) {
  process.stderr.write(
    '\n  Docker is not running, and this step needs it — four apps, the API, Postgres\n' +
      '  and MinIO. Start Docker Desktop and run `pnpm verify` again.\n',
  );
  process.exit(1);
}

// What was running, so the end of the step can put it back (`finish`). Unknown, nothing could be put back as it was, so
// the step does not start.
const found = runningServices();
if (found === null) {
  process.stderr.write('\n  could not read which services are running (`docker compose ps` failed), so the step could not put them back: not started\n');
  process.exit(1);
}
const wasRunning = found;

// The database has to exist before the stack points at it: the postgres image
// creates POSTGRES_DB only on FIRST initialisation, and the volume already
// exists on any machine that has run this before.
run('docker', ['compose', 'up', '-d', 'postgres']);
await new Promise((resolve) => setTimeout(resolve, 3000));
quiet('docker', [
  'compose', 'exec', '-T', 'postgres',
  'psql', '-U', 'cog', '-d', 'postgres', '-c', `"CREATE DATABASE ${DB} OWNER cog"`,
]);

// The dev servers go first: they hold the memory the image builds need, and
// review mode takes their ports. So does the worker, while the images build; it
// comes back after the migrations, because one test waits on its job (an
// order's PDF, `e2e/purchase-order-pdf.spec.ts`).
run('docker', ['compose', 'stop', 'worker', 'renderer', ...REVIEW_SERVICES]);

const built = buildReviewImages(env);
process.stdout.write(`\n  review images built: ${Object.entries(built.seconds).map(([s, n]) => `${s} ${String(n)} s`).join(', ')}\n`);
// The cache is given back as soon as the builds end, built or not, before anything starts on top of it (`finish` restarts
// the dev servers on a failed build). Dropped only before each shard, it was held through the migration, the start and
// the seed, and Claude Code stopped a gate for low memory in its seed: 7.0 GB free on the host while the VM held 7,572
// MiB of cache (2026-11-28, TOOLING-DEFECTS 28).
giveBackVmCache('after the builds');
if (!built.ok) {
  process.stderr.write(`\n  the ${String(built.failed)} review image did not build — the build output above says why\n`);
  finish(1);
}

// Migrations first, synchronously: forward-only and idempotent, so on an
// up-to-date database this is a no-op, and a migration written since the stack
// last started is applied before a screen reads its table.
run('docker', ['compose', 'up', '-d', 'pgbouncer', 'minio']);
if (run('docker', ['compose', 'run', '--rm', 'migrate']).status !== 0) {
  process.stderr.write('\n  migrations failed\n');
  finish(1);
}

// Cold: every review container is new, from the image just built. Nothing a
// previous run left in a container reaches this one.
if (run('docker', ['compose', 'up', '-d', '--no-deps', '--force-recreate', ...REVIEW_SERVICES]).status !== 0) {
  process.stderr.write(
    '\n  `docker compose up` in review mode failed.\n' +
      '  If it is a port collision, every published port is overridable:\n' +
      '    MINIO_PORT=9010 WEB_PORT=3100 pnpm verify\n',
  );
  finish(1);
}
if (!(await waitFor('api', `${API}/healthz`, 180))) finish(1);
// Recreated, so it reads the database this run chose, and after the migrations,
// so pg-boss finds its schema (migration 0115).
if (run('docker', ['compose', 'up', '-d', '--no-deps', '--force-recreate', 'renderer', 'worker']).status !== 0) {
  process.stderr.write('\n  the worker did not start\n');
  finish(1);
}
for (const [name, url] of Object.entries(PORTS)) {
  if (!(await waitFor(name, `${url}/sign-in`, 120))) finish(1);
}

// ── 1b. every page in the checkout is a page the portals serve ────────────
//
// Signed out, a portal answers 404 for a path it has no page for, so every page
// file is asked for once. The staff app is checked signed in, after the seed
// (2b): signed out it answers 307 for every path, so the check would be blind.
for (const [app, url] of Object.entries(PORTS)) {
  if (app === 'web') continue;
  await servesEveryPage(app, app, url);
}

// ── 2. seed. Idempotent, so this is safe on an already-seeded database. ────

process.stdout.write('\n  seeding\n');
if (run('docker', ['compose', '--profile', 'seed', 'run', '--rm', 'seed']).status !== 0) {
  process.stderr.write('\n  seeding failed — the suite asserts on seeded values, so it stops here\n');
  finish(1);
}

// ── 2b. every staff route, signed in, answers with its page ────────────────
//
// `scripts/web-pages.mjs`: every entry of `apps/web/lib/routes.ts`, its params
// from the seed just written, as the demo admin, each held to what that login's
// entitlements say it should answer. Any other answer fails the step, naming
// each route.

process.stdout.write('\n  every staff route, signed in\n');
try {
  const pages = await checkWebPages({ web: PORTS.web, api: API });
  process.stdout.write(`${describe(pages)}\n`);
  if (pages.faults.length > 0) {
    process.stderr.write('\n  the staff app answers something other than its page for the routes above\n');
    finish(1);
  }
} catch (e) {
  process.stderr.write(`\n  the signed-in page check could not run: ${e instanceof Error ? e.message : String(e)}\n`);
  finish(1);
}

// ── 3. the browsers themselves ─────────────────────────────────────────────
//
// `.npmrc` sets `ignore-scripts=true` repo-wide (ADR-0015: postinstall is the
// primary npm attack vector), and Playwright downloads its browsers in a
// postinstall. So the download never happens on install and has to be asked for
// here. It is a no-op once the browser is present.

process.stdout.write('\n  ensuring chromium is installed\n');
if (run('pnpm', ['exec', 'playwright', 'install', 'chromium']).status !== 0) {
  process.stderr.write('\n  could not install the chromium build Playwright needs\n');
  finish(1);
}

// ── 4. the browsers, sized to the memory the machine has ──────────────────
//
// Four gates in a row were killed for host memory at the browser step, the last
// two with every shard exiting 3221225794 and "no report written": the browsers
// could not start (TOOLING-DEFECTS 28). So the step is sized, not assumed:
//
// - Before each shard the VM's page cache is dropped, so the containers reuse
//   what the VM already holds rather than growing it, and free host memory is
//   read. The workers for that shard are the most the measured need allows
//   (`WORKER_NEED_GB`), and the choice is printed with its reason.
// - Below what one worker needs, the shard does not start: the step stops with
//   what it needs and what it has. A shard whose browsers still fail to start
//   is reported in those words, never as a bare exit code.
//
// A shard is still a fresh process, so what its browsers held is released
// before the next one starts (2026-09-20: the whole suite as ONE process died at
// 508 tests). Each shard's outcome is read back from its JSON report and printed
// as its own row.

/**
 * Host memory one shard needs to have free when it starts, by worker count:
 * the most that the VM and the Playwright processes grew by, together, over a
 * shard in review mode — 0.71 GB at one worker, 1.10 at two, measured
 * 2026-09-27 on all four shards at each count (TOOLING-DEFECTS 28) — rounded
 * up by 0.3, plus `HEADROOM_GB` for everything else on the machine to move in
 * the meantime. The dev servers needed 2.0 and 2.3: web alone grew 5.5 GiB in
 * a shard there.
 */
const WORKER_NEED_GB = /** @type {const} */ ({ 1: 1.0, 2: 1.4 });
const HEADROOM_GB = 1.5;
const MAX_WORKERS = 2;
const GIB = 1024 ** 3;
/** Windows' STATUS_DLL_INIT_FAILED: the exit of a process that could not start — here, a browser without memory. */
const COULD_NOT_START = 3221225794;

// `E2E_ASSUME_FREE_GB` stands in for the machine's reading — how the refusal below the floor is proven
// without starving the machine to see it (TOOLING-DEFECTS 28)
const ASSUMED = process.env['E2E_ASSUME_FREE_GB'];
const freeGB = () => (ASSUMED === undefined ? freemem() / GIB : Number(ASSUMED));
const gb = (/** @type {number} */ n) => n.toFixed(1);

/**
 * Give the VM's page cache back to the VM, so the containers reuse it instead of growing the VM (`review.mjs`'s
 * `dropVmCache` and `sayVmCacheDrop`, shared with the gate's compose step, the regression runner and `pnpm review`):
 * once the images are built, and before each shard, where the
 * floor below reads the host's free memory after it and refuses a phase it cannot hold. Each drop says what the VM held
 * before and after, so a stop for memory can be read against it; a drop that failed says its reason, so a refusal by
 * the floor after it can be read.
 *
 * @param {string} when
 */
function giveBackVmCache(when) {
  // the line reads the host's own free memory, not `freeGB()` (which `E2E_ASSUME_FREE_GB` can stand in for)
  sayVmCacheDrop(dropVmCache(env), when);
}

/**
 * The workers a shard can have with this much free, and why; `null` below one worker's floor.
 *
 * @param {number} free
 * @returns {{ workers: number, why: string } | null}
 */
function workersFor(free) {
  for (let n = MAX_WORKERS; n >= 1; n -= 1) {
    const need = WORKER_NEED_GB[/** @type {1 | 2} */ (n)] + HEADROOM_GB;
    if (free >= need) {
      const next = n < MAX_WORKERS ? `; ${String(n + 1)} would need ${gb(WORKER_NEED_GB[/** @type {1 | 2} */ (n + 1)] + HEADROOM_GB)} GB` : '';
      return { workers: n, why: `${gb(free)} GB free, ${String(n)} worker${n === 1 ? '' : 's'} need ${gb(need)} GB${next}` };
    }
  }
  return null;
}

const floorGB = () => WORKER_NEED_GB[1] + HEADROOM_GB;
const shortOfMemory = (/** @type {number} */ free) =>
  `e2e needs ${gb(floorGB())} GB free, has ${gb(free)} GB — close other apps or restart Docker Desktop`;

/**
 * Why a shard's browsers did not start, read against the floor: short of it, the shortfall; above it, that
 * they failed with memory to spare — never both in one sentence.
 *
 * @param {number} began  free GB when the shard started
 * @param {number} now  free GB after it ended
 */
function couldNotStart(began, now) {
  const low = Math.min(began, now);
  return low < floorGB()
    ? `its browsers could not start: ${shortOfMemory(low)}`
    : `browsers failed to start with ${gb(low)} GB free (floor ${gb(floorGB())} GB) — not for want of memory; the shard's report and log say why`;
}

/**
 * Put the stack back as the step found it: the no-API copies go, and every
 * service that was running is running again on its dev server — `.next/dev`
 * removed first, so each app starts cold (TOOLING-DEFECTS 21). What was not
 * running is stopped.
 *
 * @param {number} code
 * @returns {never}
 */
function finish(code) {
  removeDead();
  const now = runningServices();
  // never silent: a stack left up, or not put back, is said, and the step does not pass over it
  let putBack = true;
  if (now === null) {
    process.stderr.write('\n  could not read which services are running (`docker compose ps` failed), so nothing was stopped: what this step started may still be up\n');
    putBack = false;
  } else {
    const stop = [...now].filter((s) => !wasRunning.has(s));
    if (stop.length > 0 && run('docker', ['compose', 'stop', ...stop]).status !== 0) {
      process.stderr.write(`\n  could not stop what this step started: ${stop.join(' ')}\n`);
      putBack = false;
    }
  }
  const back = [...wasRunning];
  if (back.length > 0) {
    for (const app of Object.keys(PORTS)) {
      if (wasRunning.has(app)) rmSync(join(APPS_DIR, app, '.next', 'dev'), { recursive: true, force: true });
    }
    process.stdout.write(`\n  putting back what was running, on the dev servers: ${back.join(' ')}\n`);
    if (run('docker', ['compose', 'up', '-d', '--no-deps', ...back], { env: devEnv }).status !== 0) {
      process.stderr.write(`\n  could not put back what was running — start it by hand: ${back.join(' ')}\n`);
      putBack = false;
    }
  }
  process.exit(code === 0 && !putBack ? 1 : code);
}

/**
 * One phase of browsers: sized, run, read back.
 *
 * @param {string} label
 * @param {number} report  which `e2e/results/shard-N.json` the phase writes
 * @param {string[]} args
 * @returns {{ label: string; code: number; counts: string }}
 */
function phase(label, report, args) {
  process.stdout.write(`\n  ── browsers · ${label} ──\n`);
  giveBackVmCache(`before ${label}`);
  const free = freeGB();
  const size = workersFor(free);
  if (size === null) {
    process.stdout.write(`  not started: ${shortOfMemory(free)}\n`);
    return { label, code: 1, counts: `not started: ${shortOfMemory(free)}` };
  }
  process.stdout.write(`  workers: ${String(size.workers)} — ${size.why}\n`);
  const result = run('pnpm', ['exec', 'playwright', 'test', ...args, `--workers=${String(size.workers)}`, ...extra], {
    env: { ...env, E2E_SHARD: String(report) },
  });
  const code = result.status ?? 1;
  const counts = shardCounts(report);
  if (code === COULD_NOT_START || counts === 'no report written') {
    return { label, code, counts: couldNotStart(free, freeGB()) };
  }
  return { label, code, counts };
}

const SHARDS = Math.max(1, Number.parseInt(process.env['E2E_SHARDS'] ?? '4', 10));
const extra = process.argv.slice(2);
const sharded = !extra.some((a) => a.startsWith('--shard'));
// the unreachable group runs in 4b, on the no-API copies; the shards leave it out
// ASCII only: the phases run through the shell, and an em dash in a quoted argument does not survive cmd.exe
const UNREACHABLE = 'unreachable . every screen';
/** @type {{ label: string; code: number; counts: string }[]} */
const shards = [];
let stopped = false;
for (let i = 1; i <= (sharded ? SHARDS : 1); i += 1) {
  const label = sharded ? `shard ${String(i)}/${String(SHARDS)}` : 'all';
  const s = phase(label, i, [...(sharded ? [`--shard=${String(i)}/${String(SHARDS)}`] : []), '--grep-invert', `"${UNREACHABLE}"`]);
  shards.push(s);
  if (s.counts.startsWith('not started')) {
    stopped = true;
    break;
  }
}

// ── 4b. the unreachable group, on the no-API copies ────────────────────────

if (!stopped) {
  process.stdout.write('\n  the unreachable group: the four apps again, from the same images, with no API behind them\n');
  let up = true;
  for (const [app, d] of Object.entries(DEAD)) {
    if (!startDead(app, d)) {
      process.stderr.write(`\n  could not start the unreachable-API copy of ${app}\n`);
      up = false;
      break;
    }
  }
  for (const [app, d] of Object.entries(DEAD)) {
    if (!up) break;
    const base = `http://localhost:${String(d.host)}`;
    up = await waitFor(`${app} (no API)`, `${base}/sign-in`, 120);
    if (up && app !== 'web') await servesEveryPage(`${app} (no API)`, d.dir, base);
  }
  if (up) {
    shards.push(phase('unreachable', SHARDS + 1, ['e2e/states.spec.ts', '--grep', `"${UNREACHABLE}"`]));
  } else {
    shards.push({ label: 'unreachable', code: 1, counts: 'not started: a no-API copy did not start' });
  }
}

process.stdout.write('\n  browsers, per shard\n');
for (const s of shards) {
  process.stdout.write(`    ${s.label.padEnd(12)} ${s.code === 0 ? 'PASS' : 'FAIL'}  EXIT=${String(s.code)}  ${s.counts}\n`);
}
finish(stopped || shards.some((s) => s.code !== 0) ? 1 : 0);

/**
 * What a shard ran, from the JSON report `playwright.config.ts` writes for it.
 * @param {number} shard
 * @returns {string}
 */
function shardCounts(shard) {
  try {
    const report = JSON.parse(readFileSync(join(APPS_DIR, '..', 'e2e', 'results', `shard-${String(shard)}.json`), 'utf8'));
    const s = report.stats ?? {};
    return `${String(s.expected ?? 0)} passed · ${String(s.unexpected ?? 0)} failed · ${String(s.flaky ?? 0)} flaky · ${String(s.skipped ?? 0)} skipped`;
  } catch {
    return 'no report written';
  }
}
