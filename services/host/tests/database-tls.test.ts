// TLS to the database (RPT-E-4): one rule, held for both implementations of it — the services' (`databaseTlsFromEnv`,
// the API's pools and the worker's) and the scripts' (`scripts/database-tls.mjs`, the migrator, its bootstrap and the two
// seeds) — the API's pool configuration built from it, and every script the deploy path runs connecting through it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatabaseTlsRefused, databaseTlsFromEnv } from '@cog/service-kit';
// @ts-expect-error -- a plain .mjs script with JSDoc types and no declaration file; the cases below hold its behaviour
import { databaseTls, pgClientConfig } from '../../../scripts/database-tls.mjs';
import { appFromEnv, poolConfigFromEnv } from '../src/from-env.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----';
const HOSTED = 'postgres://app_runtime:secret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres';
const COMPOSE = 'postgres://app_runtime:runtime_local_dev@pgbouncer:5432/cog';
const TLS = { ca: PEM, rejectUnauthorized: true } as const;

type Scripts = {
  databaseTls: (env: NodeJS.ProcessEnv, url: string, name: string) => unknown;
  pgClientConfig: (env: NodeJS.ProcessEnv, url: string, name: string) => unknown;
};
const scripts: Scripts = { databaseTls: databaseTls as Scripts['databaseTls'], pgClientConfig: pgClientConfig as Scripts['pgClientConfig'] };

type Case = {
  readonly what: string;
  readonly env: Record<string, string>;
  readonly url: string;
  readonly expect: { readonly ssl: typeof TLS | undefined } | { readonly refused: RegExp };
};

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', 'postgres', 'pgbouncer'];

const CASES: readonly Case[] = [
  // local: this machine or the compose network, no CA: no TLS, as the stack has always run
  ...LOCAL_HOSTS.map((host) => ({ what: `local (${host}), no CA: no TLS`, env: {}, url: `postgres://u:p@${host}:5432/cog`, expect: { ssl: undefined } })),
  { what: 'local, no CA, a URL with sslmode: left to the URL, as before', env: {}, url: `${COMPOSE}?sslmode=disable`, expect: { ssl: undefined } },
  // a CA: TLS, certificate and host name checked, wherever the database is
  { what: 'a CA, a hosted database', env: { DATABASE_CA_CERT: PEM }, url: HOSTED, expect: { ssl: TLS } },
  { what: 'a CA, a local one', env: { DATABASE_CA_CERT: PEM }, url: COMPOSE, expect: { ssl: TLS } },
  { what: 'a CA on one line, `\\n` written literally', env: { DATABASE_CA_CERT: PEM.replaceAll('\n', '\\n') }, url: HOSTED, expect: { ssl: TLS } },
  { what: 'production with a CA', env: { NODE_ENV: 'production', DATABASE_CA_CERT: PEM }, url: HOSTED, expect: { ssl: TLS } },
  // required: in production, and for a database not on this machine whatever NODE_ENV says (the deploy path's scripts)
  { what: 'a hosted database with no CA and no NODE_ENV: refused', env: {}, url: HOSTED, expect: { refused: /required in production and for a database not on this machine/ } },
  { what: 'production with no CA, even locally: refused', env: { NODE_ENV: 'production' }, url: COMPOSE, expect: { refused: /required in production/ } },
  { what: 'production with a blank CA: refused', env: { NODE_ENV: 'production', DATABASE_CA_CERT: '  ' }, url: HOSTED, expect: { refused: /required in production/ } },
  { what: 'an address on the network, not loopback: refused', env: {}, url: 'postgres://u:p@10.0.0.5:5432/cog', expect: { refused: /not on this machine/ } },
  // an address written as a number is one label, and not local (10.0.0.5 as an integer, and in hex)
  { what: 'an IP address written as an integer: refused', env: {}, url: 'postgres://u:p@167772165:5432/cog', expect: { refused: /not on this machine/ } },
  { what: 'an IP address written in hex: refused', env: {}, url: 'postgres://u:p@0x0a000005:5432/cog', expect: { refused: /not on this machine/ } },
  // the host pg connects to is the query's `host` when there is one
  {
    what: 'a local host replaced by a hosted one in the query: refused',
    env: {},
    url: 'postgres://u:p@localhost:5432/postgres?host=db.abc.supabase.co',
    expect: { refused: /not on this machine/ },
  },
  { what: "a unix socket's directory in the query: local", env: {}, url: 'postgres://u:p@localhost/cog?host=/var/run/postgresql', expect: { ssl: undefined } },
  // a URL `new URL` cannot read, which pg reads (and here without TLS): refused, not left unchecked
  {
    what: 'a URL the rule cannot read: refused, even in production with a CA',
    env: { NODE_ENV: 'production', DATABASE_CA_CERT: PEM },
    url: 'postgres://u:p@/postgres?host=db.abc.supabase.co&sslmode=disable',
    expect: { refused: /not a URL the TLS rule can read/ },
  },
  // every TLS setting pg reads from a URL would override the check: refused wherever TLS is set or required
  ...[
    ['sslmode=no-verify', 'sslmode'],
    ['ssl=0', 'ssl'],
    ['ssl=no-verify', 'ssl'],
    ['sslrootcert=/tmp/x.pem', 'sslrootcert'],
    ['sslcert=/tmp/c.pem', 'sslcert'],
    ['sslkey=/tmp/k.pem', 'sslkey'],
    ['sslnegotiation=direct', 'sslnegotiation'],
    ['uselibpqcompat=true', 'uselibpqcompat'],
    ['%73slmode=disable', 'sslmode'],
    ['application_name=x&SSLMODE=require', 'sslmode'],
  ].map(([query, key]) => ({
    what: `a CA and ?${String(query)}: refused, naming ${String(key)}`,
    env: { DATABASE_CA_CERT: PEM },
    url: `${HOSTED}?${String(query)}`,
    expect: { refused: new RegExp(`carries ${String(key)},`) },
  })),
  { what: 'a hosted database, no CA, a URL turning TLS off: refused', env: {}, url: `${HOSTED}?ssl=0`, expect: { refused: /carries ssl,/ } },
];

describe('TLS to the database (RPT-E-4)', () => {
  for (const c of CASES) {
    it(c.what, () => {
      const services = (): unknown => databaseTlsFromEnv({ ...c.env, DATABASE_URL: c.url }, 'DATABASE_URL');
      const script = (): unknown => scripts.databaseTls({ ...c.env }, c.url, 'DATABASE_URL');
      if ('refused' in c.expect) {
        expect(services).toThrow(DatabaseTlsRefused);
        expect(services).toThrow(c.expect.refused);
        expect(script).toThrow(c.expect.refused);
      } else {
        expect(services()).toEqual(c.expect.ssl);
        expect(script()).toEqual(c.expect.ssl);
      }
    });
  }

  it('names the variable the refused URL came from, in both', () => {
    const env = { DATABASE_CA_CERT: PEM, JOBS_DATABASE_URL: `${HOSTED}?sslmode=require` };
    expect(() => databaseTlsFromEnv(env, 'JOBS_DATABASE_URL')).toThrow(/^JOBS_DATABASE_URL carries sslmode/);
    expect(() => scripts.databaseTls(env, `${HOSTED}?sslmode=require`, 'MIGRATION_DATABASE_URL')).toThrow(/^MIGRATION_DATABASE_URL carries sslmode/);
  });

  it("builds the API's pools on it: TLS with the CA, none locally, and no pool at all in production without one", () => {
    expect(poolConfigFromEnv({ DATABASE_URL: HOSTED, DATABASE_CA_CERT: PEM })).toMatchObject({ connectionString: HOSTED, ssl: TLS });
    expect(poolConfigFromEnv({ DATABASE_URL: COMPOSE })).not.toHaveProperty('ssl');
    expect(() => poolConfigFromEnv({ DATABASE_URL: COMPOSE, NODE_ENV: 'production' })).toThrow(DatabaseTlsRefused);
    expect(() => poolConfigFromEnv({ DATABASE_URL: HOSTED })).toThrow(DatabaseTlsRefused);
  });

  it("refuses the local sign-in in production before it looks at the database's TLS (T-SEC-261's refusal stays the one said)", () => {
    expect(() => appFromEnv({ AUTH_PROVIDER: 'local', NODE_ENV: 'production', DATABASE_URL: COMPOSE })).toThrow(/local identity provider must never be used in production/);
  });

  it("builds a script's client on it: the URL, and TLS with the CA", () => {
    expect(scripts.pgClientConfig({ DATABASE_CA_CERT: PEM }, HOSTED, 'MIGRATION_DATABASE_URL')).toEqual({ connectionString: HOSTED, ssl: TLS });
    expect(scripts.pgClientConfig({}, COMPOSE, 'MIGRATION_DATABASE_URL')).toEqual({ connectionString: COMPOSE });
    expect(() => scripts.pgClientConfig({}, HOSTED, 'MIGRATION_DATABASE_URL')).toThrow(/not on this machine/);
  });

  it('connects every script the deploy path runs through that client config, and none another way', () => {
    for (const path of ['scripts/migrate.mjs', 'scripts/migrator-bootstrap.mjs', 'scripts/seed-demo.mjs', 'services/tenancy/scripts/seed.mjs']) {
      const source = readFileSync(join(ROOT, path), 'utf8');
      expect(source, path).toMatch(/new pg\.Client\(config\)/);
      expect(source, path).toMatch(/config = pgClientConfig\(process\.env, url, /);
      expect(source, path).not.toMatch(/new pg\.Client\(\{/);
    }
  });
});
