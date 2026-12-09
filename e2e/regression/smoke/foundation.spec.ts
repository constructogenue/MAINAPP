import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test, expect } from '../support/fixtures';
import { db, openReadPool, sqlFixture, withProbeSequence } from '../support/db';
import { DB_URL } from '../support/env';
import { bugWith, loggedIds } from '../support/known-bugs';
import { OPEN_BUGS } from '../support/open-bugs';
import { gstin, gstinCheckChar, gstinWithBadCheck } from '../support/ids';
import { STAFF_ROLES, compareApiWithDb } from '../support/tenants';
import { regressDb } from '../../../scripts/regression-db.mjs';
import { DEFAULT_ROLES } from '../../../packages/contracts/src/authz';

/** A literal for a RegExp. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The foundation, proven against the live stack before any module is built on
 * it. Not plan tests (no T- IDs): if one of these fails, every module test
 * built on the same helper would fail for the same wrong reason.
 */

test('the pooled tenant exists, with every staff role and a zero-role login', async ({ tenant }) => {
  const row = await db.one(`SELECT id, slug FROM tenancy.tenants WHERE id = $1`, [tenant.id]);
  expect(row['slug']).toBe(tenant.slug);
  for (const role of STAFF_ROLES) {
    const email = tenant.users[role];
    expect(email, role).toBe(`${role}.${tenant.slug}@regress.example`);
    const p = await db.one(`SELECT kind, roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]);
    expect(p['kind'], role).toBe('staff');
    expect(p['roles'], role).toEqual([role]);
  }
  const zero = tenant.users.zero;
  expect(zero).toBe(`zero.${tenant.slug}@regress.example`);
  const z = await db.one(`SELECT kind, roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, zero]);
  expect(z['kind']).toBe('staff');
  expect(z['roles']).toEqual([]);
});

test('every optional module is switched on for the pooled tenant, as the API reports it', async ({ apiAs }) => {
  const res = await apiAs('admin').get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules');
  expect(res.status).toBe(200);
  // the exact set the product defines, read from its source, not a count that
  // a newly added module would still satisfy
  const source = readFileSync('services/tenancy/src/application/modules.ts', 'utf8');
  const block = /export const OPTIONAL_MODULES = \[([\s\S]*?)\n\] as const/.exec(source)?.[1] ?? '';
  const defined = [...block.matchAll(/key: '([a-z_]+)'/g)].map((m) => m[1]).sort();
  expect(defined.length).toBeGreaterThan(0);
  expect(res.body.items.map((m) => m.key).sort()).toEqual(defined);
  // a missing row reads as "off", so assert on what the API answers, item by item
  expect(res.body.items.filter((m) => !m.enabled).map((m) => m.key)).toEqual([]);
});

test('a role user signs in to the staff app by cookie and sees the shell', async ({ as }) => {
  const page = await as('finance');
  await page.goto('/');
  await expect(page).not.toHaveURL(/sign-in/);
  await expect(page.getByRole('navigation').first()).toBeVisible();
});

test("each role's entitlements are exactly its row of the tenant's role catalogue; zero-role has none", async ({ apiAs }) => {
  const catalogue = await apiAs('admin').get<{ items: Array<{ key: string; actions: string[] }> }>('/api/v1/identity/roles');
  expect(catalogue.status).toBe(200);
  expect(catalogue.body.items.map((r) => r.key).sort()).toEqual([...STAFF_ROLES].sort());
  for (const role of STAFF_ROLES) {
    const row = catalogue.body.items.find((r) => r.key === role);
    // the pooled tenant's catalogue is the product's default, untouched: an
    // empty row is right only where the default is empty (sales), and never
    // just because a row and a login are equally empty
    const defaults = DEFAULT_ROLES.find((r) => r.key === role);
    expect([...(row?.actions ?? [])].sort(), role).toEqual([...(defaults?.actions ?? ['<no default>'])].sort());
    const res = await apiAs(role).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
    expect(res.status, role).toBe(200);
    expect([...res.body.actions].sort(), role).toEqual([...(row?.actions ?? [])].sort());
  }
  const zero = await apiAs('zero').get<{ actions: string[]; modules: string[] }>('/api/v1/identity/me/entitlements');
  expect(zero.status).toBe(200);
  expect(zero.body.actions).toEqual([]);
  expect(zero.body.modules).toEqual([]);
});

test('the read pool is read-only on the server: writes, multiple statements and sequence changes are refused', async () => {
  // not a query: refused before it is sent
  await expect(db.many(`UPDATE tenancy.tenants SET slug = slug`)).rejects.toThrow(/accepts only a query/);
  // a query that writes: refused by the server
  await expect(db.many(`WITH x AS (DELETE FROM tenancy.tenants RETURNING id) SELECT * FROM x`)).rejects.toThrow(/read-only transaction/);
  // extended protocol: a second statement cannot ride along
  await expect(db.many(`SELECT 1; DELETE FROM tenancy.tenants`)).rejects.toThrow(/multiple commands/);
  await expect(db.many(`SELECT 1 AS n INTO rg_smoke_should_not_exist`)).rejects.toThrow(/read-only transaction/);
  await expect(db.many(`SELECT id FROM tenancy.tenants LIMIT 1 FOR UPDATE`)).rejects.toThrow(/read-only transaction/);
  // nothing was created
  expect(await db.value<string>(`SELECT count(*)::text FROM pg_tables WHERE tablename = 'rg_smoke_should_not_exist'`)).toBe('0');
  // a sequence is state too. The schema has held none since 0143 dropped the event stream (its identity was the only
  // one), so the fence is tried on a sequence made for the probe and dropped after: a refusal tried on nothing proves nothing
  await withProbeSequence(async (seq) => {
    await expect(db.many(`SELECT nextval($1::regclass)`, [seq])).rejects.toThrow(/read-only transaction/);
    await expect(db.many(`SELECT setval($1::regclass, 1)`, [seq])).rejects.toThrow(/read-only transaction/);
  });
});

test('the read fence cannot be lifted from inside a read, and superuser escapes are refused', async () => {
  // the transaction's own mode cannot be switched back to read-write
  await expect(db.many(`SELECT set_config('transaction_read_only', 'off', false)`)).rejects.toThrow(/read-write|read-only/);
  // a session default changed inside a read is undone by its ROLLBACK, and
  // every read opens its own READ ONLY transaction regardless — so the next
  // write is refused on every pooled connection
  await db.many(`SELECT set_config('default_transaction_read_only', 'off', false)`);
  // six at once, more than the pool's four connections, so every one is used
  await Promise.all(
    Array.from({ length: 6 }, () =>
      expect(db.many(`WITH x AS (UPDATE tenancy.tenants SET slug = slug RETURNING id) SELECT count(*) FROM x`)).rejects.toThrow(
        /read-only transaction/,
      ),
    ),
  );
  // anything but a query is refused before it is sent: a session setting, a
  // server-side file written by COPY, a program run by it
  await expect(db.many(`SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE`)).rejects.toThrow(/accepts only a query/);
  await expect(db.many(`COPY (SELECT 1) TO '/tmp/rg_probe'`)).rejects.toThrow(/accepts only a query/);
  await expect(db.many(`COPY (SELECT 1) TO PROGRAM 'echo x'`)).rejects.toThrow(/accepts only a query/);
  await expect(db.many(`/* a comment first */ DELETE FROM tenancy.tenants`)).rejects.toThrow(/accepts only a query/);
  // powers a read-only transaction leaves a superuser, callable from a query: refused by name
  for (const call of [
    `SELECT pg_terminate_backend(pg_backend_pid())`,
    `SELECT pg_read_file('postgresql.conf')`,
    // a session-level advisory lock outlives the ROLLBACK
    `SELECT pg_advisory_lock(42)`,
    `SELECT lo_import('/etc/hostname')`,
    `WITH x AS (SELECT 1) SELECT pg_reload_conf()`,
  ]) {
    await expect(db.many(call), call).rejects.toThrow(/refuses superuser escapes/);
  }
});

test('the read pool refuses a URL that reaches any database but the regression one', async () => {
  const elsewhere = new URL(DB_URL);
  elsewhere.pathname = '/postgres';
  await expect(openReadPool(elsewhere.toString())).rejects.toThrow(/refusing: connected to "postgres"/);
});

test('provisioning refuses an API whose tenants are not in the regression database', () => {
  expect(() => compareApiWithDb(['a', 'b'], ['a', 'b'])).not.toThrow();
  // the API lists tenants this database does not have: it is on another database
  expect(() => compareApiWithDb(['a', 'b', 'c'], ['a'])).toThrow(/refusing to provision: the API lists 3 tenants, of which 1 exist/);
  expect(() => compareApiWithDb(['x'], [])).toThrow(/refusing to provision/);
  // nothing listed at all: not seeded, which is also not the stack this suite brought up
  expect(() => compareApiWithDb([], [])).toThrow(/has not been seeded/);
});

test('the runner holds one claim on the stack, and refuses before touching Docker whatever would break it', ({}, testInfo) => {
  mkdirSync(testInfo.outputDir, { recursive: true });
  // a Docker that cannot answer: if a refusal came too late, the run would
  // fail on Docker instead of naming the refusal — and could change nothing
  const runner = (args: string[], statePath: string) =>
    spawnSync(process.execPath, ['scripts/e2e-regression.mjs', ...args], {
      env: { ...process.env, E2E_REGRESS_STATE: statePath, DOCKER_HOST: 'tcp://127.0.0.1:9' },
      encoding: 'utf8',
    });
  const plant = (name: string, claim: object) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, JSON.stringify(claim));
    return path;
  };
  const refusedBeforeDocker = (r: ReturnType<typeof runner>, what: string, label: string) => {
    expect(r.status, label).toBe(1);
    expect(r.stderr, label).toContain(what);
    expect(r.stderr, label).not.toContain('Docker is not running');
  };

  // an --up stack, in the format the earlier runner wrote and in the claim format
  for (const up of [
    plant('legacy-up.json', { services: [], mode: 'none', db: null }),
    plant('claim-up.json', { kind: 'up', run: 'x', pid: 0, ready: true, before: { services: [], mode: 'none', db: null } }),
  ]) {
    for (const args of [[], ['e2e/regression/tasks'], ['--drop'], ['--up']]) {
      refusedBeforeDocker(runner(args, up), 'the regression stack is up', `${up} ${args.join(' ')}`);
    }
    expect(existsSync(up), 'only its owner or --down removes a claim').toBe(true);
  }

  // a full run that is live (this very process stands in for it): nothing
  // may run beside it, --reuse and --down included
  const live = plant('claim-live.json', { kind: 'run', run: 'x', pid: process.pid, before: null });
  for (const args of [[], ['--up'], ['--reuse', 'e2e/regression/tasks'], ['--down']]) {
    refusedBeforeDocker(runner(args, live), `another regression run (pid ${String(process.pid)}) owns the stack`, args.join(' '));
  }

  // an --up still coming up (alive, not ready): nothing acts on the half-built stack
  const rising = plant('claim-rising.json', { kind: 'up', run: 'x', pid: process.pid, before: null });
  for (const args of [['--reuse', 'e2e/regression/tasks'], ['--down'], []]) {
    refusedBeforeDocker(runner(args, rising), 'the regression stack is still coming up', args.join(' '));
  }
  // an --up killed before it finished: --reuse refused, --down may clean up
  const fell = plant('claim-fell.json', { kind: 'up', run: 'x', pid: 2 ** 22 + 9, before: null });
  refusedBeforeDocker(runner(['--reuse', 'e2e/regression/tasks'], fell), 'was killed before it finished', '--reuse over a dead --up');
  const cleanUp = runner(['--down'], fell);
  expect(cleanUp.stderr, '--down gets past a dead --up claim, as far as Docker').toContain('Docker is not running');
  expect(existsSync(fell), '--down that could not put anything back keeps the claim').toBe(true);

  // a claim the runner cannot read names the file and the way out, in every mode
  for (const [name, body] of [['claim-empty.json', ''], ['claim-foreign.json', '{"foo":1}']] as const) {
    const path = testInfo.outputPath(name);
    writeFileSync(path, body);
    for (const args of [['--down'], ['--reuse', 'e2e/regression/tasks'], []]) {
      const r = runner(args, path);
      refusedBeforeDocker(r, path, `${name} ${args.join(' ')}`);
      expect(r.stderr, name).toContain('delete');
    }
  }

  // a full run that was killed: --down may put back what it recorded
  const killed = plant('claim-killed.json', { kind: 'run', run: 'x', pid: 2 ** 22 + 7, before: null });
  refusedBeforeDocker(runner([], killed), 'was killed before it finished', 'full run over a dead claim');
  const down = runner(['--down'], killed);
  expect(down.stderr).toContain('Docker is not running');
  expect(existsSync(killed), '--down that could not put anything back keeps the claim').toBe(true);

  // no claim: a run takes one, and releases it when it stops (here, at Docker)
  const fresh = testInfo.outputPath('claim-fresh.json');
  const started = runner([], fresh);
  expect(started.status).toBe(1);
  expect(started.stderr).toContain('Docker is not running');
  expect(existsSync(fresh), 'the claim is released when the run stops').toBe(false);

  // arguments that cannot be honoured, refused before anything
  const none = testInfo.outputPath('never-written.json');
  refusedBeforeDocker(runner(['--down'], none), 'nothing to put back', '--down without a claim');
  refusedBeforeDocker(runner(['--up', '--reuse'], none), 'separate modes', '--up --reuse');
  refusedBeforeDocker(runner(['--up', 'e2e/regression/tasks'], none), '--up and --down take no Playwright arguments', '--up with a path');
  refusedBeforeDocker(runner(['--reuse', '--project=ui', '--project', 'stack'], none), 'a stack project runs alone, never beside ui', 'two projects');
  refusedBeforeDocker(
    runner(['--reuse', 'e2e/regression/tasks', 'e2e/regression/smoke/provisioning.stack.spec.ts'], none),
    'run separately',
    'stack and other paths',
  );
  refusedBeforeDocker(
    runner(['e2e/regression/auth/lockout.last.stack.spec.ts', 'e2e/regression/smoke/provisioning.stack.spec.ts'], none),
    'run separately',
    'last-stack and stack paths',
  );
  expect(existsSync(none)).toBe(false);

  // --reuse with no path gets setup, ui and api — never a stack project — and
  // says so; `--list` makes Playwright name the tests without running them
  // the list reporter only: the config's html and json reporters would leave a
  // report folder behind for every smoke run
  const listed = runner(['--reuse', '--list', '--reporter=list'], none);
  expect(listed.status).toBe(0);
  expect(listed.stdout).toMatch(/\[ui\] ›/);
  expect(listed.stdout).toMatch(/\[api\] ›/);
  expect(listed.stdout).not.toMatch(/\[stack(-last)?\] ›/);
  expect(listed.stdout).toContain('the stack projects were NOT run');
});

test('the coverage gate refuses a planned test that does not run, however it is stopped', () => {
  // outside the repository: these planted specs are not the suite's, and
  // nothing that typechecks, lints or collects the repository's tests may find them
  const tree = mkdtempSync(join(tmpdir(), 'rg-coverage-'));
  // The planted text is built from pieces, never written out: this file is
  // itself scanned by the coverage gate, which would otherwise read the
  // planted declarations and calls below as this suite's own.
  const T = 'test';
  const Z = 'T-ZZ';
  try {
    const plan = join(tree, 'plan');
    const suite = join(tree, 'suite');
    mkdirSync(plan, { recursive: true });
    mkdirSync(join(suite, 'zz'), { recursive: true });
    const row = (n: number) => `| ${Z}-00${String(n)} | t | k | l | r | f | s | u | a | c | pass |`;
    writeFileSync(join(plan, '10-zz.md'), [1, 2, 3, 4, 5, 6].map(row).join('\n'));
    const spec = (name: string, body: string) => writeFileSync(join(suite, 'zz', name), body);
    const coverage = () =>
      spawnSync(process.execPath, ['scripts/regression-coverage.mjs', '--prefix', Z], {
        env: { ...process.env, E2E_COVERAGE_PLAN_DIR: plan, E2E_COVERAGE_SUITE_DIR: suite },
        encoding: 'utf8',
      });

    // clean: six tests, each declared once and run
    spec('a.spec.ts', [1, 2, 3, 4, 5, 6].map((n) => `${T}('${Z}-00${String(n)} · x', async () => {});`).join('\n'));
    const clean = coverage();
    expect(clean.stdout).toContain('implemented 6 of 6');
    expect(clean.status).toBe(0);

    // every way of stopping one, each named with its file and line
    spec(
      'a.spec.ts',
      [
        `${T}('${Z}-001 · x', async () => {`,
        `  ${T}.skip(true, 'why');`,
        `});`,
        `${T}('${Z}-002 · x', async ({}, ${T}Info) => {`,
        `  ${T}Info.skip();`,
        `});`,
        `${T}('${Z}-003 · x', async () => {`,
        `  ${T}.info().fixme();`,
        `});`,
        `${T}.fail('${Z}-004 · x', async () => {});`,
        `${T}.describe.serial.only('group', () => {`,
        `  ${T}('${Z}-005 · x', async () => {});`,
        `});`,
        `${T}('${Z}-006 · x', async () => {});`,
      ].join('\n'),
    );
    writeFileSync(join(suite, 'zz', '_helpers.ts'), `export function maybe() {\n  ${T}.skip(process.env.X === '1');\n}\n`);
    const stopped = coverage();
    expect(stopped.status).toBe(1);
    const at = (line: number) => escape(`zz${sep}a.spec.ts:${String(line)}`);
    const call = (text: string) => escape(`${T}${text}(`);
    expect(stopped.stdout).toMatch(new RegExp(`${call('.skip')} at .*${at(2)} stops ${Z}-001 from running`));
    expect(stopped.stdout).toMatch(new RegExp(`${call('Info.skip')} at .*${at(5)} stops ${Z}-002 from running`));
    expect(stopped.stdout).toMatch(new RegExp(`${call('.info().fixme')} at .*${at(8)} stops ${Z}-003 from running`));
    expect(stopped.stdout).toContain(`${Z}-004 is declared with ${T}.fail`);
    expect(stopped.stdout).toMatch(new RegExp(`${call('.describe.serial.only')} at .*${at(11)} stops ${Z}-005 ${Z}-006 from running`));
    expect(stopped.stdout).toMatch(/_helpers\.ts:2, in a helper the specs share, can stop any test that calls it/);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test('the coverage gate reads nothing of this file as a planned test or a stopped one', () => {
  const r = spawnSync(process.execPath, ['scripts/regression-coverage.mjs'], { encoding: 'utf8' });
  expect(r.stdout).not.toContain('T-ZZ');
  expect(r.stdout).not.toContain('foundation.spec.ts');
  // and the gate did run: a crash would print nothing, and pass the two above
  expect(r.stdout).toContain('implemented ');
  expect(r.stderr).toBe('');
});

test('sqlFixture is confined to its tenant by row-level security, and refuses the seeded demo tenants', async ({ tenant }) => {
  const mine = await db.value<string>(`SELECT count(*)::text FROM identity.principals WHERE tenant_id = $1`, [tenant.id]);
  const others = await db.value<string>(`SELECT count(*)::text FROM identity.principals WHERE tenant_id <> $1`, [tenant.id]);
  expect(Number(others)).toBeGreaterThan(0);
  // a WHERE clause that would reach every tenant, as a no-op update
  const touched = await sqlFixture(
    'smoke: prove RLS confines a fixture whose WHERE clause says OR true',
    tenant.id,
    `UPDATE identity.principals SET display_name = display_name WHERE tenant_id = $1 OR true RETURNING tenant_id::text AS tenant_id`,
  );
  expect(touched.length).toBe(Number(mine));
  expect(new Set(touched.map((r) => r['tenant_id']))).toEqual(new Set([tenant.id]));
  // the demo tenants are read-only
  const demo = await db.one(`SELECT id::text AS id FROM tenancy.tenants WHERE slug NOT LIKE 'rg-%' ORDER BY slug LIMIT 1`);
  await expect(
    sqlFixture('smoke: a demo tenant must be refused by the fixture door', String(demo['id']), `SELECT 1 WHERE $1::uuid IS NOT NULL`),
  ).rejects.toThrow(/only tenants the suite provisioned/);
});

test('the regression database guard refuses the demo, gate and any non-regression database, in the helper and the runner', () => {
  expect(() => regressDb('cog')).toThrow(/refusing/);
  expect(() => regressDb('cog_e2e')).toThrow(/refusing/);
  expect(() => regressDb('cog_demo2')).toThrow(/refusing/);
  expect(regressDb(undefined)).toBe('cog_regress');
  expect(regressDb('cog_regress_second')).toBe('cog_regress_second');
  for (const name of ['cog', 'cog_e2e']) {
    const r = spawnSync(process.execPath, ['scripts/e2e-regression.mjs', '--reuse'], {
      env: { ...process.env, E2E_REGRESS_DB: name },
      encoding: 'utf8',
    });
    expect(r.status, name).not.toBe(0);
    expect(r.stderr, name).toContain(`refusing to use "${name}"`);
  }
});

test('GSTINs carry a valid check digit, and the bad variant does not', () => {
  // the check character of a widely published sample GSTIN, recomputed
  expect(gstinCheckChar('27AAPFU0939F1Z')).toBe('V');
  const good = gstin('smoke');
  expect(good).toMatch(/^29[A-Z]{3}C[A-Z]\d{4}[A-Z]1Z[0-9A-Z]$/);
  expect(gstinCheckChar(good.slice(0, 14))).toBe(good.slice(-1));
  expect(gstinWithBadCheck('smoke').slice(-1)).not.toBe(good.slice(-1));
});

test('bug(): symptom while open, a named failure when the symptom is gone, fixed once closed, several IDs, and typos', async () => {
  const pass = async () => expect(1).toBe(1);
  const fail = async () => expect(1).toBe(2);
  const known = new Set(['X-OPEN', 'X-CLOSED', 'Y-OPEN']);
  const reg = { open: new Set(['X-OPEN', 'Y-OPEN']), known };
  expect(await bugWith(reg, 'X-OPEN', { symptom: pass, fixed: fail })).toBe('symptom');
  await expect(bugWith(reg, 'X-OPEN', { symptom: fail, fixed: pass })).rejects.toThrow(/X-OPEN no longer reproduces/);
  expect(await bugWith(reg, 'X-CLOSED', { symptom: fail, fixed: pass })).toBe('fixed');
  // several IDs: the symptom while ANY is open, the fix only when ALL are closed
  expect(await bugWith(reg, ['X-CLOSED', 'Y-OPEN'], { symptom: pass, fixed: fail })).toBe('symptom');
  expect(await bugWith({ open: new Set<string>(), known }, ['X-CLOSED', 'X-OPEN'], { symptom: fail, fixed: pass })).toBe('fixed');
  // an ID that no log defines is a typo, not a closed bug
  await expect(bugWith(reg, 'X-TYPO', { symptom: pass, fixed: pass })).rejects.toThrow(/X-TYPO is not a logged ID/);
});

test('every ID in OPEN_BUGS is defined by one of the logs', () => {
  const logged = loggedIds();
  expect([...OPEN_BUGS].filter((id) => !logged.has(id))).toEqual([]);
});

test('the dead-API copy of the staff app says the API is unreachable, and does not crash', async ({ tenant, asUser }) => {
  const page = await asUser(tenant.users.admin ?? '', 'web', { dead: true });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const response = await page.goto('/');
  // the unreachable page is a page, not an error: 200 (CLAUDE.md, "API_URL")
  expect(response?.status()).toBe(200);
  await expect(page.getByText(/not reachable/i).first()).toBeVisible();
  expect(errors).toEqual([]);
});
