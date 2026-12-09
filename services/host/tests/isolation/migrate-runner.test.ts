import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script outside every tsconfig `include`, as
// `tenant-routes.test.ts` imports `migration-plan.mjs`. Vitest resolves it at runtime.
import { runMigrations as runMigrationsUntyped } from '../../../../scripts/migrate.mjs';

type Migration = { id: string; path: string };
const runMigrations = runMigrationsUntyped as (
  client: pg.Client,
  migrations: readonly Migration[],
  log?: (line: string) => void,
  options?: { lockTimeout?: string },
) => Promise<{ applied: number; superuser: boolean }>;

/**
 * The migration runner, as a role that is not a superuser (TOOLING-DEFECTS 29).
 *
 * A migration that hands a function to `app_auth` fails for such a role unless
 * `app_auth` holds CREATE on the schema; the runner grants that inside each
 * migration's transaction and revokes it before the commit — so a FAILED or cut
 * migration rolls the grant back too, which is the case this exists for: a grant
 * left behind by a migration that fell over is the grant nobody notices.
 */

let postgres: StartedTestContainer;
let admin: pg.Client;
let port = 0;

const connect = async (user: string, password: string): Promise<pg.Client> => {
  const c = new pg.Client({ host: 'localhost', port, user, password, database: 'cog' });
  await c.connect();
  return c;
};

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  port = postgres.getMappedPort(5432);
  admin = await connect('cog', 'cog_local_dev');
  // A hosted database's shape: the migrating role owns the schemas and holds
  // `app_auth`, and is not a superuser.
  await admin.query(`CREATE ROLE migrator LOGIN PASSWORD 'migrator_pw' NOSUPERUSER CREATEROLE`);
  await admin.query(`CREATE ROLE app_auth NOLOGIN`);
  await admin.query(`GRANT app_auth TO migrator WITH ADMIN OPTION, INHERIT TRUE, SET TRUE`);
  await admin.query(`ALTER DATABASE cog OWNER TO migrator`);
  await admin.query(`CREATE SCHEMA tenancy AUTHORIZATION migrator`);
  await admin.query(`CREATE SCHEMA identity AUTHORIZATION migrator`);
}, 120_000);

afterAll(async () => {
  await admin?.end();
  await postgres?.stop();
});

/** Migration files in a directory of their own, in the order given. */
function migrationsOf(files: Record<string, string>): Array<{ id: string; path: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'cog-migrate-'));
  return Object.entries(files).map(([id, sql]) => {
    const path = join(dir, id);
    writeFileSync(path, sql);
    return { id, path };
  });
}

const createPrivilege = async () =>
  (
    await admin.query<{ tenancy: boolean; identity: boolean }>(
      `SELECT has_schema_privilege('app_auth', 'tenancy', 'CREATE') AS tenancy,
              has_schema_privilege('app_auth', 'identity', 'CREATE') AS identity`,
    )
  ).rows[0];

describe('migrating as a role that is not a superuser', () => {
  const HAND_TO_APP_AUTH = `CREATE FUNCTION identity.probe() RETURNS int LANGUAGE sql AS 'SELECT 1';
ALTER FUNCTION identity.probe() OWNER TO app_auth;`;

  it('without the grant, handing an object to app_auth is refused — the defect itself', async () => {
    const migrator = await connect('migrator', 'migrator_pw');
    try {
      await expect(
        migrator.query(`BEGIN; CREATE FUNCTION tenancy.unguarded() RETURNS int LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION tenancy.unguarded() OWNER TO app_auth; COMMIT;`),
      ).rejects.toThrow(/permission denied for schema tenancy/);
      await migrator.query('ROLLBACK');
    } finally {
      await migrator.end();
    }
  });

  it('grants CREATE for the run, so the migration hands its function to app_auth, then revokes it', async () => {
    const migrator = await connect('migrator', 'migrator_pw');
    try {
      const result = await runMigrations(migrator, migrationsOf({ '0001_hand_over.sql': HAND_TO_APP_AUTH }), () => undefined);
      expect(result).toEqual({ applied: 1, superuser: false });
    } finally {
      await migrator.end();
    }
    const owner = await admin.query<{ owner: string }>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'probe'`);
    expect(owner.rows[0]?.owner).toBe('app_auth');
    expect(await createPrivilege()).toEqual({ tenancy: false, identity: false });
  });

  it('revokes it after a FAILED migration too, and records only what applied', async () => {
    const migrator = await connect('migrator', 'migrator_pw');
    const lines: string[] = [];
    try {
      await expect(
        runMigrations(
          migrator,
          migrationsOf({
            '0002_second_hand_over.sql': `CREATE FUNCTION identity.probe_two() RETURNS int LANGUAGE sql AS 'SELECT 2';
ALTER FUNCTION identity.probe_two() OWNER TO app_auth;`,
            '0003_falls_over.sql': 'SELECT 1 / 0;',
          }),
          (line) => lines.push(line),
        ),
      ).rejects.toThrow(/division by zero/);
    } finally {
      await migrator.end();
    }
    expect(lines.some((l) => l.startsWith('FAILED 0003_falls_over.sql'))).toBe(true);
    // the grant is gone although the run failed
    expect(await createPrivilege()).toEqual({ tenancy: false, identity: false });
    const applied = await admin.query<{ id: string }>('SELECT id FROM migrations.applied ORDER BY id');
    expect(applied.rows.map((r) => r.id)).toEqual(['0001_hand_over.sql', '0002_second_hand_over.sql']);
  });

  it('as a superuser grants nothing, because nothing needs granting', async () => {
    const result = await runMigrations(admin, migrationsOf({ '0004_noop.sql': 'SELECT 1;' }), () => undefined);
    expect(result).toEqual({ applied: 1, superuser: true });
    expect(await createPrivilege()).toEqual({ tenancy: false, identity: false });
  });
});

describe('one runner at a time, held to what it applied (RPT-D-12)', () => {
  const quiet = (): void => undefined;
  const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
  const CLI = join(import.meta.dirname, '../../../../scripts/migrate.mjs');
  const HAND_OVER = `CREATE FUNCTION identity.cut_probe() RETURNS int LANGUAGE sql AS 'SELECT 1';
ALTER FUNCTION identity.cut_probe() OWNER TO app_auth;`;
  /** End a runner's connection from the server once it is inside the statement named. */
  const cutWhenIn = async (pid: number | undefined, statement: string): Promise<void> => {
    for (let i = 0; i < 50; i += 1) {
      const busy = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND query LIKE $2`, [pid, `%${statement}%`]);
      if ((busy.rows[0]?.n ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  };
  /** Advisory locks held anywhere on the database, read from a connection of its own. */
  const advisoryHeld = async (): Promise<number> => {
    const probe = await connect('cog', 'cog_local_dev');
    try {
      return (await probe.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`)).rows[0]?.n ?? -1;
    } finally {
      await probe.end();
    }
  };

  it('two runners at once apply each migration once: the second says it waits, waits past its own lock_timeout, and finds nothing to do', async () => {
    const [one, two] = [await connect('cog', 'cog_local_dev'), await connect('cog', 'cog_local_dev')];
    try {
      const list = migrationsOf({
        '0010_slow.sql': 'CREATE TABLE runner_slow (id int); SELECT pg_sleep(0.6);',
        '0011_next.sql': 'CREATE TABLE runner_next (id int);',
      });
      const lines: string[] = [];
      // a lock_timeout far shorter than the first run: the turn is waited for without it
      const results = await Promise.all([
        runMigrations(one, list, (l) => void lines.push(l), { lockTimeout: '100ms' }),
        runMigrations(two, list, (l) => void lines.push(l), { lockTimeout: '100ms' }),
      ]);
      expect(results.map((r) => r.applied).sort()).toEqual([0, 2]);
      // and says who holds it: the other runner's backend
      const pids = [(await one.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, (await two.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid];
      const waiting = lines.find((l) => l.startsWith('migrations: another run holds the migration lock; waiting for it to finish (backend '));
      expect(pids.map(String)).toContain(/\(backend (\d+),/.exec(waiting ?? '')?.[1]);
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM migrations.applied WHERE id IN ('0010_slow.sql', '0011_next.sql')`);
      expect(rows[0]?.n).toBe(2);
      expect(await advisoryHeld()).toBe(0);
    } finally {
      await one.end();
      await two.end();
    }
  });

  it('records each migration with its checksum, and runs it under a 10 s lock_timeout by default', async () => {
    const sql = "CREATE TABLE runner_setting (value text); INSERT INTO runner_setting SELECT current_setting('lock_timeout');";
    await runMigrations(admin, migrationsOf({ '0015_setting.sql': sql }), quiet);
    const { rows } = await admin.query<{ checksum: string }>(`SELECT checksum FROM migrations.applied WHERE id = '0015_setting.sql'`);
    expect(rows[0]?.checksum).toBe(sha(sql));
    expect((await admin.query<{ value: string }>('SELECT value FROM runner_setting')).rows[0]?.value).toBe('10s');
  });

  it('refuses a migration changed after it was applied, by name, before applying anything after it, and holds no lock after', async () => {
    const list = migrationsOf({ '0020_kept.sql': 'CREATE TABLE runner_kept (id int);' });
    expect((await runMigrations(admin, list, quiet)).applied).toBe(1);
    const [kept] = list;
    writeFileSync(kept?.path ?? '', 'CREATE TABLE runner_kept (id int, edited int);');
    const later = migrationsOf({ '0021_after.sql': 'CREATE TABLE runner_after (id int);' });
    await admin.query(`SET lock_timeout = '7s'`);
    try {
      await expect(runMigrations(admin, [...list, ...later], quiet)).rejects.toThrow(/^0020_kept\.sql has changed since it was applied/);
      expect((await admin.query<{ lock_timeout: string }>('SHOW lock_timeout')).rows[0]?.lock_timeout).toBe('7s');
    } finally {
      await admin.query('RESET lock_timeout');
    }
    const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM migrations.applied WHERE id = '0021_after.sql'`);
    expect(rows[0]?.n).toBe(0);
    expect(await advisoryHeld()).toBe(0);
  });

  it('counts a line ending as no change: the file is hashed as git stores it', async () => {
    const lf = 'CREATE TABLE runner_lines (\n  id int\n);\n';
    const list = migrationsOf({ '0025_lines.sql': lf });
    expect((await runMigrations(admin, list, quiet)).applied).toBe(1);
    writeFileSync(list[0]?.path ?? '', lf.replace(/\n/g, '\r\n'));
    await expect(runMigrations(admin, list, quiet)).resolves.toMatchObject({ applied: 0 });
  });

  it('takes the checksum of a migration applied before checksums were kept, and holds it to it from then on', async () => {
    const list = migrationsOf({ '0030_older.sql': 'SELECT 1;' });
    // the bookkeeping table as any run leaves it, whatever ran before this test
    await runMigrations(admin, [], quiet);
    await admin.query(`INSERT INTO migrations.applied (id) VALUES ('0030_older.sql')`);
    await expect(runMigrations(admin, list, quiet)).resolves.toMatchObject({ applied: 0 });
    const { rows } = await admin.query<{ checksum: string | null }>(`SELECT checksum FROM migrations.applied WHERE id = '0030_older.sql'`);
    expect(rows[0]?.checksum).toBe(sha('SELECT 1;'));
    writeFileSync(list[0]?.path ?? '', 'SELECT 2;');
    await expect(runMigrations(admin, list, quiet)).rejects.toThrow(/0030_older\.sql has changed since it was applied/);
  });

  it('upgrades a database migrated before checksums: the column added, its rows given their files\' checksums', async () => {
    await admin.query('CREATE DATABASE runner_upgrade');
    const old = new pg.Client({ host: 'localhost', port, user: 'cog', password: 'cog_local_dev', database: 'runner_upgrade' });
    await old.connect();
    try {
      await old.query('CREATE SCHEMA migrations');
      await old.query('CREATE TABLE migrations.applied (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      await old.query(`INSERT INTO migrations.applied (id) VALUES ('0001_first.sql')`);
      const result = await runMigrations(old, migrationsOf({ '0001_first.sql': 'SELECT 1;', '0002_second.sql': 'SELECT 2;' }), quiet);
      expect(result.applied).toBe(1);
      const { rows } = await old.query<{ id: string; checksum: string }>('SELECT id, checksum FROM migrations.applied ORDER BY id');
      expect(rows).toEqual([
        { id: '0001_first.sql', checksum: sha('SELECT 1;') },
        { id: '0002_second.sql', checksum: sha('SELECT 2;') },
      ]);
    } finally {
      await old.end();
    }
  });

  it('gives up on a table lock it would wait on longer than its lock_timeout, records nothing, and leaves the session as found', async () => {
    await admin.query('CREATE TABLE runner_busy (id int)');
    const holder = await connect('cog', 'cog_local_dev');
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE runner_busy IN ACCESS SHARE MODE');
      // the session's own setting, which the run must give back
      await admin.query(`SET lock_timeout = '7s'`);
      const started = Date.now();
      const list = migrationsOf({ '0040_alter.sql': 'ALTER TABLE runner_busy ADD COLUMN x int;' });
      await expect(runMigrations(admin, list, quiet, { lockTimeout: '300ms' })).rejects.toMatchObject({ code: '55P03' });
      expect(Date.now() - started).toBeLessThan(5_000);
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM migrations.applied WHERE id = '0040_alter.sql'`);
      expect(rows[0]?.n).toBe(0);
      expect((await admin.query<{ lock_timeout: string }>('SHOW lock_timeout')).rows[0]?.lock_timeout).toBe('7s');
      expect(await advisoryHeld()).toBe(0);
    } finally {
      await admin.query('RESET lock_timeout');
      await holder.query('ROLLBACK');
      await holder.end();
    }
  });

  it('keeps the cause when its connection is cut mid-migration: the file is said, the error is the server\'s, and each cleanup says it failed', async () => {
    const runner = await connect('cog', 'cog_local_dev');
    runner.on('error', () => undefined);
    try {
      const pid = (await runner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const lines: string[] = [];
      const run = runMigrations(runner, migrationsOf({ '0050_long.sql': 'SELECT pg_sleep(5);' }), (l) => void lines.push(l));
      await cutWhenIn(pid, 'pg_sleep(5)');
      await expect(run).rejects.toMatchObject({ code: '57P01' });
      expect(lines).toContain('FAILED 0050_long.sql: terminating connection due to administrator command');
      // the cleanup still ran, each step on its own, and none took the server's error's place
      expect(lines.filter((l) => /^migrations: (restoring lock_timeout|releasing the migration lock) failed: /.test(l))).toHaveLength(2);
    } finally {
      await runner.end().catch(() => undefined);
    }
  });

  it("leaves app_auth no CREATE when a migration's connection is cut: the grant was in that migration's transaction", async () => {
    const migrator = await connect('migrator', 'migrator_pw');
    migrator.on('error', () => undefined);
    try {
      const pid = (await migrator.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const run = runMigrations(migrator, migrationsOf({ '0060_hand_then_wait.sql': `${HAND_OVER}\nSELECT pg_sleep(5);` }), quiet);
      await cutWhenIn(pid, 'pg_sleep(5)');
      await expect(run).rejects.toMatchObject({ code: '57P01' });
      // no second run: nothing is left to revoke
      expect(await createPrivilege()).toEqual({ tenancy: false, identity: false });
    } finally {
      await migrator.end().catch(() => undefined);
    }
  });

  it('takes no lock on its own table when there is nothing to change in it: an up-to-date run passes a reader holding it', async () => {
    await runMigrations(admin, [], quiet);
    const reader = await connect('cog', 'cog_local_dev');
    try {
      await reader.query('BEGIN');
      await reader.query('LOCK TABLE migrations.applied IN ACCESS SHARE MODE');
      await expect(runMigrations(admin, [], quiet, { lockTimeout: '300ms' })).resolves.toMatchObject({ applied: 0 });
    } finally {
      await reader.query('ROLLBACK');
      await reader.end();
    }
  });

  it('fails a run that no longer held its lock at the end: it went without the lock it claims', async () => {
    // a migration that releases the runner's own lock stands for a pooler that moved the session
    const list = migrationsOf({ '0070_unlock.sql': `SELECT pg_advisory_unlock(${String(0x636f676d)});` });
    await expect(runMigrations(admin, list, quiet)).rejects.toThrow('the migration lock was not held by this session at the end of the run');
  });

  it("as a process, cut while it waits, says its connection ended and fails on the server's error, rather than dying on pg's 'error' event", async () => {
    const holder = await connect('cog', 'cog_local_dev');
    try {
      // the lock another run would hold: the process waits on it, and is cut there
      await holder.query('SELECT pg_advisory_lock($1)', [0x636f676d]);
      const env: NodeJS.ProcessEnv = { ...process.env, MIGRATION_DATABASE_URL: `postgres://cog:cog_local_dev@localhost:${String(port)}/cog` };
      const cli = spawn(process.execPath, [CLI], { env });
      try {
        let out = '';
        cli.stdout.on('data', (d: Buffer) => void (out += d.toString()));
        cli.stderr.on('data', (d: Buffer) => void (out += d.toString()));
        const exited = new Promise<number | null>((resolve) => cli.on('exit', resolve));
        // the line comes before the wait itself, so the backend is looked for until it is blocked on the lock; `admin`
        // is the superuser, which sees every session's query text
        let waiting: number | undefined;
        for (let i = 0; i < 150 && waiting === undefined; i += 1) {
          const { rows } = await admin.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE 'SELECT pg_advisory_lock(%'`,
          );
          if (rows.length > 1) throw new Error(`more than one session waits on the lock: ${String(rows.length)}`);
          waiting = rows[0]?.pid;
          if (waiting === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(out).toContain('migrations: another run holds the migration lock; waiting for it to finish');
        expect(waiting, 'the process blocked on the migration lock').toBeDefined();
        await admin.query('SELECT pg_terminate_backend($1)', [waiting]);
        expect(await exited).toBe(1);
        expect(out).toContain('migrations: the database connection ended: ');
        expect(out).toContain('terminating connection due to administrator command');
        expect(out).not.toContain("Unhandled 'error' event");
      } finally {
        if (cli.exitCode === null) cli.kill();
      }
    } finally {
      await holder.query('SELECT pg_advisory_unlock_all()');
      await holder.end();
    }
  });

  it('refuses to run without MIGRATION_DATABASE_URL, rather than through the pooler behind DATABASE_URL', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: 'postgres://u:p@localhost:1/x' };
    delete env['MIGRATION_DATABASE_URL'];
    const out = spawnSync(process.execPath, [CLI], { env, encoding: 'utf8' });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('MIGRATION_DATABASE_URL is not set. Migrations connect straight to Postgres, never through PgBouncer');
  });

});
