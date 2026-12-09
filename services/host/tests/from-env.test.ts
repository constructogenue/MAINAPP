import { Writable } from 'node:stream';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@cog/service-kit';
import { logIdleConnectionErrors, poolConfigFromEnv } from '../src/from-env.js';

// Not a real certificate; only its passage into the config is under test.
const PEM = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';

describe('poolConfigFromEnv', () => {
  it('adds no TLS when no certificate authority is given, as in compose', () => {
    const config = poolConfigFromEnv({ DATABASE_URL: 'postgres://u@db/x' });
    expect(config).toEqual({ connectionString: 'postgres://u@db/x', max: 10, connectionTimeoutMillis: 10_000 });
    expect(poolConfigFromEnv({ DATABASE_CA_CERT: '   ' })).not.toHaveProperty('ssl');
  });

  it('verifies the server against DATABASE_CA_CERT when it is given', () => {
    expect(poolConfigFromEnv({ DATABASE_CA_CERT: PEM }).ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
  });

  it('accepts a certificate written on one line with literal \\n', () => {
    const oneLine = PEM.replaceAll('\n', '\\n');
    expect(poolConfigFromEnv({ DATABASE_CA_CERT: oneLine }).ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
  });

  it('reads the pool size', () => {
    expect(poolConfigFromEnv({ PG_POOL_MAX: '3' }).max).toBe(3);
  });
});

describe('logIdleConnectionErrors', () => {
  // No connection is ever opened: pg.Pool connects on the first query, and these emit the event directly.
  const URL = 'postgres://app_runtime:s3cret-pw@pgbouncer:5432/cog';
  const dropped = (): Error => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
  // what pg passes as the listener's second argument: the client, its password among its parameters
  const client = { connectionParameters: { password: 's3cret-pw' } } as unknown as pg.PoolClient;

  it('keeps the process up and logs a dropped idle connection once, with no connection string or secret', async () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const pool = new pg.Pool({ connectionString: URL });
    logIdleConnectionErrors(pool, createLogger({ level: 'info', destination }));

    expect(() => pool.emit('error', dropped(), client)).not.toThrow();

    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? '{}') as { level: number; err: { message: string; code: string } };
    expect(line.level).toBe(50);
    expect(line.err).toMatchObject({ message: 'Connection terminated unexpectedly', code: 'ECONNRESET' });
    expect(lines[0]).not.toContain('s3cret-pw');
    expect(lines[0]).not.toContain('postgres://');
    await pool.end();
  });

  it('without it, the same event throws: the crash it prevents', async () => {
    const pool = new pg.Pool({ connectionString: URL });
    expect(() => pool.emit('error', dropped(), client)).toThrow('Connection terminated unexpectedly');
    await pool.end();
  });
});
