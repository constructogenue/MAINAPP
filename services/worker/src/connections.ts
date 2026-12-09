// The worker's two database connections, configured from the environment: `app_runtime` through the pooler for tenant
// data, and `app_jobs` straight to Postgres for pg-boss. Both with TLS by `databaseTlsFromEnv` (RPT-E-4): with
// `DATABASE_CA_CERT` set, certificate and host name checked; required in production and for a database not on this
// machine; a URL carrying a TLS setting refused. Throws `DatabaseTlsRefused` for a refusal; `main.ts` says it and exits.

import type pg from 'pg';
import { databaseTlsFromEnv, type DatabaseTls } from '@cog/service-kit';

export interface WorkerConnections {
  /** The pool for tenant data, or null when RUNTIME_DATABASE_URL is unset (the worker then works no queue). */
  readonly runtime: pg.PoolConfig | null;
  /** pg-boss's connection, or null when JOBS_DATABASE_URL is unset. */
  readonly jobs: { readonly connectionString: string; readonly ssl?: NonNullable<DatabaseTls> } | null;
}

export function workerConnections(env: NodeJS.ProcessEnv): WorkerConnections {
  const runtimeUrl = env['RUNTIME_DATABASE_URL'] ?? '';
  const jobsUrl = env['JOBS_DATABASE_URL'] ?? '';
  const runtimeTls = runtimeUrl === '' ? undefined : databaseTlsFromEnv(env, 'RUNTIME_DATABASE_URL');
  const jobsTls = jobsUrl === '' ? undefined : databaseTlsFromEnv(env, 'JOBS_DATABASE_URL');
  return {
    runtime: runtimeUrl === '' ? null : { connectionString: runtimeUrl, max: 2, ...(runtimeTls === undefined ? {} : { ssl: runtimeTls }) },
    jobs: jobsUrl === '' ? null : { connectionString: jobsUrl, ...(jobsTls === undefined ? {} : { ssl: jobsTls }) },
  };
}
