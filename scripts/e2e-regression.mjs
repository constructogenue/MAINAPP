// The regression suite (`docs/audit/testing/test-plan.md`), end to end.
//
//   pnpm test:regression                         fresh cog_regress, review mode, seed, run all, put the stack back
//   pnpm test:regression -- e2e/regression/crm   the same, but only those specs (the stack projects only when named)
//   pnpm test:regression -- --drop               …and drop the database at the end
//
// While writing tests, the stack stays up between runs:
//   pnpm test:regression -- --up                 bring it up (fresh database, seed, dead-API copies) and leave it
//   pnpm test:regression -- --reuse [args]       run Playwright only (never the stack projects unless named); touches no container
//   pnpm test:regression -- --down [--drop]      put back exactly what was running before --up
//
// The database is `cog_regress` (or `E2E_REGRESS_DB`, which must match
// `scripts/regression-db.mjs`); the demo data `cog` and the gate's `cog_e2e`
// are refused by name there and by the suite's DB helper.
//
// Projects (plan Part 1 §8): `setup`, `ui` and `api` run together. The `stack`
// project — tests that degrade the whole stack for anything running beside or
// after them — only ever runs on its own, and `stack-last` (tests that lock a
// whole app out, `.last.stack.spec.ts`) after it: in the full cycle, or when
// such a file or project is named explicitly, and never mixed with others.
//
// Memory: the Docker VM's page cache is dropped before each review image is built
// (`buildReviewImages`), as soon as they are built and again once the stack is
// up, and each line says how much it held (TOOLING-DEFECTS 28). The full cycle drops it again
// before `stack` and before `stack-last`; `--up` and a pass-through run drop it
// twice. `--reuse` and `--down` never do (`--reuse` touches no container): after
// many `--reuse` runs, `--down` then `--up` is what gives it back.
//
// One container-touching run at a time: a full run, a pass-through run and
// `--up` each claim the stack by creating `e2e/regression/.stack-before.json`
// exclusively, before Docker is asked anything. The claim records what was
// running before, so whatever ends the run — or a later `--down` — can put it
// back; only the claim's owner, or `--down`, removes it.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { regressDb } from './regression-db.mjs';
import { REVIEW_COMPOSE_FILE, REVIEW_SERVICES, buildReviewImages, dropVmCache, sayVmCacheDrop } from './review.mjs';

const DB = regressDb(process.env['E2E_REGRESS_DB']);

const argv = process.argv.slice(2).filter((a) => a !== '--');
const REUSE = argv.includes('--reuse');
const DROP = argv.includes('--drop');
const UP = argv.includes('--up');
const DOWN = argv.includes('--down');
const passThrough = argv.filter((a) => !['--reuse', '--drop', '--up', '--down'].includes(a));
/**
 * The claim on the stack (see the header). Overridable only so the
 * foundation smoke can plant one.
 */
const STATE = process.env['E2E_REGRESS_STATE'] ?? 'e2e/regression/.stack-before.json';
const API = process.env['E2E_API_URL'] ?? `http://localhost:${process.env['API_PORT'] ?? '4000'}`;
/** Seconds plus a random suffix: two runs in the same minute must not share names or idempotency keys. */
const RUN = `${new Date().toISOString().replace(/\D/g, '').slice(2, 14)}${randomBytes(2).toString('hex')}`;

/** The dev environment as a person left it: no POSTGRES_DB override, so the demo database. */
const devEnv = { ...process.env };
delete devEnv['COMPOSE_FILE'];
delete devEnv['POSTGRES_DB'];

/** Review mode on the throwaway database. */
const env = { ...process.env, COMPOSE_FILE: REVIEW_COMPOSE_FILE, POSTGRES_DB: DB };

const DEAD_BASE = Number.parseInt(process.env['E2E_DEAD_PORT_BASE'] ?? '3100', 10);
const DEAD = {
  web: { inner: 3000, host: DEAD_BASE },
  admin: { inner: 3001, host: DEAD_BASE + 1 },
  'vendor-portal': { inner: 3002, host: DEAD_BASE + 2 },
  'client-portal': { inner: 3003, host: DEAD_BASE + 3 },
};
const deadName = (/** @type {string} */ app) => `cog-regress-dead-api-${app}`;

const testEnv = {
  ...process.env,
  E2E_API_URL: API,
  E2E_REGRESS_DB: DB,
  E2E_REGRESS_RUN: RUN,
  ...Object.fromEntries(Object.entries(DEAD).map(([app, d]) => [`E2E_DEAD_${app.replace(/-/g, '_').toUpperCase()}_URL`, `http://localhost:${String(d.host)}`])),
};

/** Playwright's exit status when interrupted, and this runner's when it stops for one. */
const INTERRUPTED = 130;

/**
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [e]
 */
const run = (command, args, e = env) => spawnSync(command, args, { stdio: 'inherit', shell: true, env: e });
/**
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [e]
 */
const quiet = (command, args, e = env) => spawnSync(command, args, { encoding: 'utf8', shell: true, env: e });

/**
 * Drop the Docker VM's page cache (`dropVmCache`, `review.mjs`) and say what it read: the VM's cache before and after, and
 * the host's free memory. The runner never dropped it until 2026-11-28 (TOOLING-DEFECTS 28, the regression runner): a
 * closing run, the review images built and about 1.4 h into its main phase, had the VM at 7.6 GB of cache and Windows at
 * 7.0 GB free when Claude Code stopped it for low memory. The first drop comes as soon as the builds end: the gate, which
 * first dropped it before its first shard, was stopped the same way in its seed.
 *
 * A failed drop is said, with its reason, and the run goes on: it frees memory and checks nothing, and refusing on it
 * would fail hours of tests on, say, a registry that could not serve the image.
 *
 * Nor does the runner size its workers from free memory or refuse below a floor, as the gate does (TOOLING-DEFECTS 28). It
 * runs what `E2E_REGRESS_WORKERS` or the config's default says, so a browser that cannot start for memory fails its test
 * (3221225794) rather than the phase being refused up front. And Claude Code's own stop, which ended the closing runs,
 * reads a threshold that is not documented: 7.0 GB free was below it. Porting the gate's sizing is its own change, not
 * made here. The line printed is what to read when a run stops.
 *
 * Async for one reason: a Ctrl+C during the drop is queued while `spawnSync` blocks, and the next phase is another
 * `spawnSync`. A timer, not an immediate, so the loop passes through its poll step, where the queued signal is read:
 * resumed from a `fetch`, an immediate runs before that step. Then the SIGINT handler ends the run, the stack put back
 * (`finish`). A drop whose own exit says it was interrupted ends it here. Reasoned from libuv's loop order; no Ctrl+C
 * during a drop has been recorded.
 *
 * @param {string} when
 */
async function giveBackVmCache(when) {
  const d = dropVmCache(env);
  if (d.interrupted) finish(INTERRUPTED);
  await new Promise((resolve) => setTimeout(resolve, 100));
  sayVmCacheDrop(d, when);
}

/**
 * @param {string} message
 * @returns {never}
 */
function refuse(message) {
  process.stderr.write(`\n  ${message} Nothing was changed.\n`);
  process.exit(1);
}

/**
 * The projects named on the command line, in either spelling
 * (`--project=stack`, `--project stack`).
 *
 * @param {string[]} args
 */
function namedProjects(args) {
  /** @type {string[]} */
  const names = [];
  args.forEach((a, i) => {
    const next = args[i + 1];
    if (a.startsWith('--project=')) names.push(a.slice('--project='.length));
    else if (a === '--project' && next !== undefined) names.push(next);
  });
  return names;
}

/** Playwright options whose value may follow as the next argument. */
const TAKES_VALUE = new Set(['--grep', '-g', '--grep-invert', '--project', '--workers', '-j', '--reporter', '--repeat-each', '--timeout', '--global-timeout', '--shard', '--output', '--trace', '--max-failures', '--tsconfig']);

/**
 * The path filters among the arguments: what is neither an option nor an
 * option's value.
 *
 * @param {string[]} args
 */
function pathArgs(args) {
  return args.filter((a, i) => !a.startsWith('-') && !TAKES_VALUE.has(args[i - 1] ?? ''));
}

const STACK_PROJECTS = ['stack', 'stack-last'];

/**
 * Which Playwright projects to run for these arguments. A stack project is
 * never selected alongside anything else: it degrades the whole stack for
 * whatever runs beside it (plan Part 1 §8).
 *
 * @param {string[]} args
 * @returns {string[]}
 */
function projectArgs(args) {
  const named = namedProjects(args);
  const stackNamed = named.filter((n) => STACK_PROJECTS.includes(n));
  if (stackNamed.length > 0 && named.length > 1) {
    refuse(`a stack project runs alone, never beside ${named.filter((n) => n !== stackNamed[0]).join(', ')}.`);
  }
  if (named.length > 0) return stackNamed.length > 0 ? ['--workers=1'] : [];
  const paths = pathArgs(args);
  const last = paths.filter((a) => /\.last\.stack\.spec/.test(a));
  const stack = paths.filter((a) => /\.stack\.spec/.test(a) && !/\.last\.stack\.spec/.test(a));
  const other = paths.filter((a) => !/\.stack\.spec/.test(a));
  if ([last, stack, other].filter((group) => group.length > 0).length > 1) {
    refuse('stack specs, last-stack specs and the others run separately: name one kind per run.');
  }
  if (last.length > 0) return ['--project=stack-last', '--workers=1'];
  if (stack.length > 0) return ['--project=stack', '--workers=1'];
  return ['--project=setup', '--project=ui', '--project=api'];
}

/** @param {string[]} projects what `projectArgs` chose */
function noteStackSkipped(projects) {
  if (!projects.includes('--workers=1')) {
    process.stdout.write('\n  the stack projects were NOT run: name a .stack.spec.ts file or --project=stack (or stack-last) to run them.\n');
  }
}

/**
 * One Playwright invocation.
 *
 * @param {string[]} args
 * @param {string} phase  names this invocation's output folders, so concurrent runs never delete each other's
 * @param {boolean} reuse
 */
function playwright(args, phase, reuse) {
  const r = run('pnpm', ['exec', 'playwright', 'test', '-c', 'playwright.regression.config.ts', ...args], {
    ...testEnv,
    E2E_REGRESS_REUSE: reuse ? '1' : '0',
    E2E_REGRESS_OUT: `${RUN}-${phase}`,
  });
  // A Ctrl+C reaches Playwright as well: it stops and exits 130, or the shell
  // reports the signal. Either way the run ends here — the SIGINT handler gets
  // no turn while spawnSync blocks, so without this the next phase would start.
  if (r.signal !== null || r.status === INTERRUPTED) return INTERRUPTED;
  return r.status ?? 1;
}

// ── the mode, and whether the claim on the stack allows it: decided before Docker is asked anything ──
/**
 * @typedef {{ services: string[], mode: 'review' | 'dev' | 'none', db: string | null }} StackState
 * @typedef {{ kind: 'up' | 'run', run: string, pid: number, before: StackState | null, ready?: boolean }} Claim
 *   `ready` is set on an --up claim once the stack is up and the pool provisioned.
 */

/** What to do about a claim this runner cannot vouch for. */
const BY_HAND = `If no regression run is running, check \`docker compose ps\` and delete ${STATE} by hand.`;

/** @returns {Claim | null} */
function readClaim() {
  if (!existsSync(STATE)) return null;
  /** @type {unknown} */
  let saved;
  try {
    saved = JSON.parse(readFileSync(STATE, 'utf8'));
  } catch {
    return refuse(`${STATE} is not a claim this runner can read (empty or half-written). ${BY_HAND}`);
  }
  // earlier runners saved the --up snapshot alone: first the service list, then the state
  if (Array.isArray(saved)) {
    const services = saved.map(String);
    return { kind: 'up', run: '', pid: 0, ready: true, before: { services, mode: services.length > 0 ? 'dev' : 'none', db: null } };
  }
  if (typeof saved === 'object' && saved !== null && 'services' in saved) {
    return { kind: 'up', run: '', pid: 0, ready: true, before: /** @type {StackState} */ (saved) };
  }
  if (typeof saved === 'object' && saved !== null && 'kind' in saved && 'pid' in saved) {
    const c = /** @type {Claim} */ (saved);
    if ((c.kind === 'up' || c.kind === 'run') && typeof c.pid === 'number') return c;
  }
  return refuse(`${STATE} is not a claim this runner wrote. ${BY_HAND}`);
}

/** @param {number} pid */
function alive(pid) {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it is simply not ours to signal
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * What a claim means now. `live` — its process is still changing the stack
 * (a full run, or an --up still coming up), so nothing may run beside it;
 * `up` — an --up stack, finished; `dead` — its process was killed before it
 * finished, and --down puts back what it recorded.
 *
 * A pid can be reused by an unrelated process after the run dies (Windows
 * reuses them quickly), so a `live` refusal says how to get out of it.
 *
 * @param {Claim} claim
 * @returns {'live' | 'up' | 'dead'}
 */
function stateOf(claim) {
  if (claim.kind === 'up' && claim.ready === true) return 'up';
  return alive(claim.pid) ? 'live' : 'dead';
}

/** @param {Claim} claim */
function describeClaim(claim) {
  const pid = String(claim.pid);
  switch (stateOf(claim)) {
    case 'up':
      return `the regression stack is up (${STATE}). Run specs beside it with --reuse, or put it back with --down first.`;
    case 'live':
      return claim.kind === 'up'
        ? `the regression stack is still coming up (pid ${pid}, ${STATE}); wait for --up to finish. ${BY_HAND}`
        : `another regression run (pid ${pid}) owns the stack (${STATE}); wait for it to finish. ${BY_HAND}`;
    case 'dead':
      return `a regression ${claim.kind === 'up' ? '--up' : 'run'} (pid ${pid}) was killed before it finished (${STATE}). Run --down to put back what it recorded.`;
  }
}

if ([UP, DOWN, REUSE].filter(Boolean).length > 1) refuse('--up, --down and --reuse are separate modes; give one.');
if (DROP && (UP || REUSE)) refuse('--drop belongs to --down or a full run.');
if ((UP || DOWN) && passThrough.length > 0) refuse(`--up and --down take no Playwright arguments (got: ${passThrough.join(' ')}).`);

// the arguments are checked before any claim is taken: projectArgs refuses a
// mixed list, and a refusal after the claim would leave it behind. A bare
// --reuse gets the same projects as any other: never the stack ones
const chosenProjects = !UP && !DOWN && (REUSE || passThrough.length > 0) ? projectArgs(passThrough) : [];

/** Whether this process holds the claim, and so may remove it. */
let owned = false;
/** @type {Claim | null} */
let claim = readClaim();
if (DOWN) {
  if (claim === null) refuse(`nothing to put back: ${STATE} is missing (was the stack brought up with --up?).`);
  else if (stateOf(claim) === 'live') refuse(describeClaim(claim));
  owned = true;
} else if (REUSE) {
  // beside a finished --up stack is what --reuse is for; beside a run still
  // changing the stack, or one killed half-way, it is not
  if (claim !== null && stateOf(claim) !== 'up') refuse(describeClaim(claim));
} else {
  const mine = /** @type {Claim} */ ({ kind: UP ? 'up' : 'run', run: RUN, pid: process.pid, before: null });
  try {
    writeFileSync(STATE, JSON.stringify(mine), { flag: 'wx' });
    owned = true;
    claim = mine;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    const other = readClaim();
    refuse(other === null ? `${STATE} appeared and went while this run started; run it again.` : describeClaim(other));
  }
}

/** Release the claim — only this process's own, or the one --down took over. */
function release() {
  if (owned && existsSync(STATE)) rmSync(STATE);
  owned = false;
}

// ── --reuse: run Playwright only, against whatever is up. No container is touched. ──
if (REUSE) {
  const status = playwright([...chosenProjects, ...passThrough], 'reuse', true);
  if (status !== INTERRUPTED) noteStackSkipped(chosenProjects);
  process.stdout.write(`\n  output: e2e/regression/results/${RUN}-reuse, report: e2e/regression/report/${RUN}-reuse/index.html\n`);
  process.exit(status);
}

if (quiet('docker', ['info']).status !== 0) {
  if (!DOWN) release();
  process.stderr.write('\n  Docker is not running. The regression suite needs the stack: start Docker and run it again.\n');
  process.exit(1);
}

/** @returns {StackState} what is running now: the services, whether review or dev, and on which database. */
function snapshot() {
  const out = quiet('docker', ['compose', 'ps', '--services', '--status', 'running'], devEnv).stdout ?? '';
  const services = out.split(/\r?\n/).filter((s) => s.length > 0);
  if (services.length === 0) return { services, mode: 'none', db: null };
  // read only from a RUNNING container: `docker inspect` answers for a stopped
  // one too, and a stale api's database would be applied to what is running
  const probe = ['api', ...Object.keys(DEAD)].find((s) => services.includes(s));
  if (probe === undefined) return { services, mode: 'dev', db: null };
  // through compose, not a spelled-out name: the project name follows the
  // checkout's folder or COMPOSE_PROJECT_NAME
  const container = (quiet('docker', ['compose', 'ps', '-q', probe], devEnv).stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
  if (container === '') return { services, mode: 'dev', db: null };
  const image = (quiet('docker', ['inspect', '--format', '"{{.Config.Image}}"', container], devEnv).stdout ?? '').trim();
  /** @type {string | null} */
  let db = null;
  if (probe === 'api') {
    const envs = quiet('docker', ['inspect', '--format', '"{{range .Config.Env}}{{println .}}{{end}}"', container], devEnv).stdout ?? '';
    const url = envs.split(/\r?\n/).find((l) => l.startsWith('DATABASE_URL=')) ?? '';
    db = url === '' ? null : (url.split('/').pop() ?? null);
  }
  return { services, mode: image.endsWith(':review') ? 'review' : 'dev', db };
}

/**
 * Put back the services that were running, in the mode and on the database
 * they were in. Review mode comes back on the `:review` images as they are
 * now — which this run rebuilt from the current checkout — not on whatever
 * images were running before it.
 *
 * @param {StackState} was
 * @returns {boolean} whether everything was put back
 */
function restore(was) {
  const now = snapshot().services;
  const stop = now.filter((s) => !was.services.includes(s));
  let ok = true;
  if (stop.length > 0 && run('docker', ['compose', 'stop', ...stop], devEnv).status !== 0) {
    process.stderr.write('\n  could not stop the services this run started\n');
    ok = false;
  }
  if (was.services.length === 0) return ok;
  /** @type {NodeJS.ProcessEnv} */
  const back = was.mode === 'review' ? { ...devEnv, COMPOSE_FILE: REVIEW_COMPOSE_FILE } : { ...devEnv };
  if (was.db !== null && was.db !== 'cog') back['POSTGRES_DB'] = was.db;
  process.stdout.write(`\n  putting back what was running (${was.mode} mode, database ${String(was.db ?? 'cog')}): ${was.services.join(' ')}\n`);
  if (run('docker', ['compose', 'up', '-d', ...was.services], back).status !== 0) {
    process.stderr.write('\n  could not put the earlier services back — start them by hand\n');
    ok = false;
  }
  return ok;
}

function psql(/** @type {string} */ sql) {
  return run('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'cog', '-d', 'postgres', '-c', `"${sql}"`]);
}

/**
 * What to put back. Null only for --down after a run killed before it
 * recorded anything: then nothing is known, and nothing is restarted.
 * @type {StackState | null}
 */
let before;
if (DOWN) {
  before = claim?.before ?? null;
} else {
  before = snapshot();
  writeFileSync(STATE, JSON.stringify({ .../** @type {Claim} */ (claim), before }));
}

let finishing = false;
/** @param {number} code */
function finish(code) {
  if (finishing) return;
  finishing = true;
  let ok = true;
  for (const app of Object.keys(DEAD)) {
    const gone = quiet('docker', ['rm', '-f', '-v', deadName(app)]);
    // "No such container" is the goal already reached
    if (gone.status !== 0 && !/no such container/i.test(gone.stderr ?? '')) {
      process.stderr.write(`\n  could not remove ${deadName(app)}: ${(gone.stderr ?? '').trim()}\n`);
      ok = false;
    }
  }
  let dropped = false;
  if (DROP) {
    // nothing may hold a connection to the database being dropped
    if (run('docker', ['compose', 'stop', 'worker', 'renderer', ...REVIEW_SERVICES]).status !== 0) {
      process.stderr.write('\n  could not stop the services on the regression database\n');
      ok = false;
    }
    dropped = psql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).status === 0;
    if (!dropped) {
      process.stderr.write(`\n  could not drop ${DB}\n`);
      ok = false;
    }
  }
  if (before !== null && !restore(before)) ok = false;
  process.stdout.write(`\n  ${DB} ${dropped ? 'dropped' : DROP ? 'NOT dropped' : 'kept for inspection (--drop removes it)'}.\n`);
  // the claim goes only once what it records has been put back, so a failed
  // --down can be run again
  if (ok) release();
  process.exit(code === 0 && !ok ? 1 : code);
}

if (DOWN) finish(0);

// From here on containers change: an interrupt or a thrown error still puts the stack back.
process.on('SIGINT', () => finish(130));
process.on('SIGTERM', () => finish(143));
/** @param {unknown} error */
const crashed = (error) => {
  process.stderr.write(`\n  ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  finish(1);
};
process.on('uncaughtException', crashed);
// the steps below run under top-level await: their failures arrive as rejections
process.on('unhandledRejection', crashed);

/**
 * @param {string} what
 * @param {string} url
 * @param {number} seconds
 */
async function waitFor(what, url, seconds) {
  process.stdout.write(`  waiting for ${what} … `);
  for (let i = 0; i < seconds; i += 1) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status > 0 && res.status !== 404 && res.status < 500) {
        process.stdout.write('up\n');
        return true;
      }
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  process.stdout.write('NOT up\n');
  return false;
}

/**
 * Fail the run, putting the stack back, when a step did not succeed.
 * @param {boolean} ok
 * @param {string} what
 */
function required(ok, what) {
  if (!ok) {
    process.stderr.write(`\n  ${what}\n`);
    finish(1);
  }
}

// ── 1. a fresh database ─────────────────────────────────────────────────────
required(run('docker', ['compose', 'up', '-d', 'postgres']).status === 0, 'Postgres did not start');
// ready, not merely started: psql against a starting server fails "the database system is starting up"
let ready = false;
for (let i = 0; i < 90 && !ready; i += 1) {
  ready = quiet('docker', ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'cog', '-d', 'postgres']).status === 0 &&
    quiet('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'cog', '-d', 'postgres', '-tAc', '"SELECT 1"']).status === 0;
  if (!ready) await new Promise((r) => setTimeout(r, 1000));
}
required(ready, 'Postgres did not become ready');
required(
  run('docker', ['compose', 'stop', 'worker', 'renderer', ...REVIEW_SERVICES]).status === 0,
  'could not stop the services on the regression database',
);
required(psql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).status === 0, `could not drop ${DB}`);
required(psql(`CREATE DATABASE ${DB} OWNER cog`).status === 0, `could not create ${DB}`);

// ── 2. review mode, built from the checkout ─────────────────────────────────
const built = buildReviewImages(env);
// given back as soon as the builds end, built or not, before anything starts on top of it (a failed build puts the
// stack back), not first after the seed: what the builds left is this line's first figure, and what the migration,
// the start and the seed put back is the next line's
await giveBackVmCache('after the builds');
required(built.ok, `the ${String(built.failed)} review image did not build`);
required(run('docker', ['compose', 'up', '-d', 'pgbouncer', 'minio']).status === 0, 'pgbouncer or minio did not start');
required(run('docker', ['compose', 'run', '--rm', 'migrate']).status === 0, 'migrations failed');
required(
  run('docker', ['compose', 'up', '-d', '--no-deps', '--force-recreate', 'worker', 'renderer', ...REVIEW_SERVICES]).status === 0,
  'review mode did not start',
);
required(await waitFor('the API', `${API}/healthz`, 120), 'the API did not become healthy');

// ── 3. seed: the read-only demo tenants and the platform operator ───────────
required(run('docker', ['compose', '--profile', 'seed', 'run', '--rm', 'seed']).status === 0, 'seeding failed');

// ── 4. the dead-API copies (plan §6: "API unreachable") ─────────────────────
for (const [app, d] of Object.entries(DEAD)) {
  quiet('docker', ['rm', '-f', '-v', deadName(app)]);
  const started = run('docker', [
    'compose', 'run', '-d', '--no-deps', '--name', deadName(app),
    '-p', `${String(d.host)}:${String(d.inner)}`, '-e', 'API_URL=http://127.0.0.1:9', app,
  ]);
  required(started.status === 0, `the dead-API copy of ${app} did not start`);
}
for (const [app, d] of Object.entries(DEAD)) {
  required(await waitFor(`${app} (dead API)`, `http://localhost:${String(d.host)}/sign-in`, 90), `the dead-API copy of ${app} is not answering`);
}
// what the migration, the start, the seed and the dead-API copies put back into the VM's cache, before the suite
await giveBackVmCache('before the suite');

if (UP) {
  // provision the tenant pool once, so parallel --reuse runs only ever read it
  const setup = playwright(['--project=setup'], 'setup', true);
  if (setup === INTERRUPTED) finish(INTERRUPTED);
  process.stdout.write(
    `\n  the stack is up on ${DB} (review mode), tenant pool ${setup === 0 ? 'ready' : 'FAILED'}.\n` +
      '  Run specs with: pnpm test:regression -- --reuse <paths>\n' +
      '  Put it back with: pnpm test:regression -- --down [--drop]\n',
  );
  if (setup !== 0) finish(1);
  // only now may --reuse and --down act on it
  writeFileSync(STATE, JSON.stringify({ .../** @type {Claim} */ (readClaim()), ready: true }));
  process.exit(0);
}

// ── 5. the suite ────────────────────────────────────────────────────────────
let status;
if (passThrough.length > 0) {
  status = playwright([...chosenProjects, ...passThrough], 'main', false);
  if (status !== INTERRUPTED) noteStackSkipped(chosenProjects);
} else {
  const main = playwright(['--project=setup', '--project=ui', '--project=api'], 'main', false);
  if (main === INTERRUPTED) finish(INTERRUPTED);
  // what the main phase's reads and writes left in the VM's cache: the line says how much
  await giveBackVmCache('before stack');
  // alone, after the others: the deadlock and the stall degrade everything after them
  const stack = playwright(['--project=stack', '--workers=1'], 'stack', true);
  if (stack === INTERRUPTED) finish(INTERRUPTED);
  await giveBackVmCache('before stack-last');
  // last of all: the lockouts refuse a whole app for their window
  const last = playwright(['--project=stack-last', '--workers=1'], 'stack-last', true);
  status = last === INTERRUPTED ? INTERRUPTED : main === 0 && stack === 0 && last === 0 ? 0 : 1;
}
process.stdout.write(`\n  output: e2e/regression/results/${RUN}-*, reports: e2e/regression/report/${RUN}-*/index.html\n`);
finish(status);
