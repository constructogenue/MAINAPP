// The worker's two connections carry TLS by the services' rule (RPT-E-4): its tenant-data pool and pg-boss's
// connection (pg-boss hands its whole config to `pg.Pool`, `ssl` included).

import { describe, expect, it } from 'vitest';
import { DatabaseTlsRefused } from '@cog/service-kit';
import { workerConnections } from '../src/connections.js';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----';
const RUNTIME = 'postgres://app_runtime:secret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres';
const JOBS = 'postgres://app_jobs:secret@db.example.supabase.co:5432/postgres';

describe("the worker's connections (RPT-E-4)", () => {
  it('give both its pool and pg-boss TLS with the CA', () => {
    expect(workerConnections({ RUNTIME_DATABASE_URL: RUNTIME, JOBS_DATABASE_URL: JOBS, DATABASE_CA_CERT: PEM })).toEqual({
      runtime: { connectionString: RUNTIME, max: 2, ssl: { ca: PEM, rejectUnauthorized: true } },
      jobs: { connectionString: JOBS, ssl: { ca: PEM, rejectUnauthorized: true } },
    });
  });

  it('give none on the compose network, as the stack runs', () => {
    expect(
      workerConnections({
        RUNTIME_DATABASE_URL: 'postgres://app_runtime:runtime_local_dev@pgbouncer:5432/cog',
        JOBS_DATABASE_URL: 'postgres://app_jobs:jobs_local_dev@postgres:5432/cog',
      }),
    ).toEqual({
      runtime: { connectionString: 'postgres://app_runtime:runtime_local_dev@pgbouncer:5432/cog', max: 2 },
      jobs: { connectionString: 'postgres://app_jobs:jobs_local_dev@postgres:5432/cog' },
    });
  });

  it('refuse in production without a CA, and a hosted database without one', () => {
    expect(() => workerConnections({ NODE_ENV: 'production', RUNTIME_DATABASE_URL: 'postgres://u:p@pgbouncer:5432/cog' })).toThrow(DatabaseTlsRefused);
    expect(() => workerConnections({ JOBS_DATABASE_URL: JOBS })).toThrow(/not on this machine/);
  });

  it('are none at all with no URLs: the worker then works no queue', () => {
    expect(workerConnections({ NODE_ENV: 'production' })).toEqual({ runtime: null, jobs: null });
  });
});
