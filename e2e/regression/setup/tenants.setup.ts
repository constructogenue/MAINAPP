import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test as setup } from '@playwright/test';
import { db } from '../support/db';
import { RUN, TENANTS_FILE } from '../support/env';
import { assertApiOnRegressDb, provisionTenant, type Tenant, type TenantPool } from '../support/tenants';

/**
 * The tenant pool: one tenant per module directory, each with every staff
 * role and a zero-role login (plan Part 1 §3). Paced by `provisionTenant`
 * under the platform's ten attempts a minute.
 *
 * `E2E_REGRESS_REUSE=1` keeps a pool from an earlier run when every tenant in
 * it still exists in the database — for iterating on one module against a
 * stack that is already up. The full runner starts from an empty database, so
 * it always provisions afresh.
 *
 * Several `--reuse` runs can start at once, and each runs this project. So the
 * pool file is written only when this run actually added a tenant, and then
 * through a temp file and a rename: a worker of another run never reads a
 * half-written file, and runs that change nothing never write at all.
 */

const ROOT = join(process.cwd(), 'e2e', 'regression');
const NOT_MODULES = new Set(['support', 'setup', 'report', 'results', 'node_modules']);

function modules(): string[] {
  return readdirSync(ROOT)
    .filter((d) => !NOT_MODULES.has(d) && !d.startsWith('.') && statSync(join(ROOT, d)).isDirectory())
    .sort();
}

async function stillThere(pool: TenantPool): Promise<boolean> {
  for (const t of Object.values(pool.tenants)) {
    const found = await db.maybe(`SELECT id FROM tenancy.tenants WHERE id = $1`, [t.id]);
    if (found === undefined) return false;
  }
  return true;
}

function writeAtomically(pool: TenantPool): void {
  mkdirSync(dirname(TENANTS_FILE), { recursive: true });
  // the temp file sits in the git-ignored results folder, beside the pool, so
  // a setup killed between the write and the rename leaves nothing untracked
  const tempDir = join(dirname(TENANTS_FILE), 'results');
  mkdirSync(tempDir, { recursive: true });
  const temp = join(tempDir, `.tenants.${RUN}.tmp`);
  writeFileSync(temp, JSON.stringify(pool, null, 2));
  renameSync(temp, TENANTS_FILE);
}

setup('provision the tenant pool', async () => {
  setup.setTimeout(30 * 60_000);
  // before anything is written: the API must be on the regression database
  await assertApiOnRegressDb();
  const wanted = modules();
  let pool: TenantPool = { run: RUN, tenants: {} };
  if (process.env['E2E_REGRESS_REUSE'] === '1' && existsSync(TENANTS_FILE)) {
    const earlier = JSON.parse(readFileSync(TENANTS_FILE, 'utf8')) as TenantPool;
    if (await stillThere(earlier)) pool = earlier;
  }
  const tenants: Record<string, Tenant> = { ...pool.tenants };
  let added = 0;
  for (const mod of wanted) {
    if (tenants[mod] !== undefined) continue;
    tenants[mod] = await provisionTenant(mod);
    added += 1;
    // written after each one, so an interrupted setup keeps what it made
    writeAtomically({ run: pool.run, tenants });
  }
  if (added === 0 && !existsSync(TENANTS_FILE)) writeAtomically({ run: pool.run, tenants });
});
