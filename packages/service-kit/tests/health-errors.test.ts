import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  ServiceError,
  ShownRefusal,
  TenantContextError,
  databaseCheck,
  isFault,
  liveness,
  readiness,
  toErrorResponse,
} from '../src/index.js';

describe('liveness', () => {
  it('touches no dependency', () => {
    // A liveness probe that checks the database restarts every API container
    // when Postgres blips, turning a recoverable hiccup into a full outage.
    expect(liveness()).toEqual({ ok: true });
  });
});

describe('readiness', () => {
  const ok = { name: 'a', check: async () => undefined };
  const bad = {
    name: 'b',
    check: async () => {
      throw new Error('nope');
    },
  };

  it('reports ok when everything passes', async () => {
    const r = await readiness([ok]);
    expect(r.status).toBe('ok');
  });

  it('runs every check even after one fails', async () => {
    // Short-circuiting hides the second failure, which is often the one that
    // explains the first.
    const told: Array<[string, string]> = [];
    const r = await readiness([bad, ok], 2000, (name, error) => told.push([name, error instanceof Error ? error.message : String(error)]));
    expect(r.status).toBe('degraded');
    expect(r.checks.map((c) => c.name)).toEqual(['b', 'a']);
    // the reason goes to whoever logs it, and the answer carries none (RPT-D-13)
    expect(told).toEqual([['b', 'nope']]);
    expect(r.checks.map((c) => Object.keys(c).sort())).toEqual([['durationMs', 'name', 'ok'], ['durationMs', 'name', 'ok']]);
  });

  it('times out a hanging check rather than hanging the probe', async () => {
    const hang = { name: 'slow', check: () => new Promise<void>(() => undefined) };
    const told: string[] = [];
    const r = await readiness([hang], 25, (_name, error) => told.push(error instanceof Error ? error.message : String(error)));
    expect(r.status).toBe('degraded');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/timed out/);
  });
});

describe('databaseCheck', () => {
  const poolWith = (row: Record<string, unknown>) =>
    ({ query: vi.fn(async () => ({ rows: [row] })) }) as unknown as Pool;

  it('passes for the expected non-privileged role', async () => {
    const c = databaseCheck(poolWith({ role: 'app_runtime', bypass: false, superuser: false }));
    await expect(c.check()).resolves.toBeUndefined();
  });

  it('fails when connected as a superuser or a BYPASSRLS role', async () => {
    // `SELECT 1` would pass here — and every RLS policy would be inert.
    await expect(
      databaseCheck(poolWith({ role: 'app_runtime', bypass: true, superuser: false })).check(),
    ).rejects.toThrow(/bypass/i);
    await expect(
      databaseCheck(poolWith({ role: 'postgres', bypass: false, superuser: true })).check(),
    ).rejects.toThrow(/expected app_runtime/);
  });
});

describe('toErrorResponse', () => {
  it('never leaks the thrown message', () => {
    // The legacy handler returns error.message verbatim outside production, so
    // a database error becomes an API response.
    const r = toErrorResponse(new Error('relation "vendors" does not exist'), 'req_1');
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('vendors');
    expect(r.body.message).toBe('Something went wrong on our side.');
  });

  it('never leaks a Postgres detail, which carries the offending value', () => {
    const pgErr = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: 'Key (gstin)=(27AAAAA0000A1Z5) already exists.',
      constraint: 'vendors_gstin_key',
    });
    const r = toErrorResponse(pgErr, 'req_2');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain('27AAAAA0000A1Z5');
  });

  it('maps an RLS refusal to 403, not 500', () => {
    const rls = Object.assign(new Error('new row violates row-level security policy'), {
      code: '42501',
    });
    expect(toErrorResponse(rls, 'r').status).toBe(403);
  });

  it('carries the requestId the logs are keyed by', () => {
    // The legacy reference id is Math.random() and is never logged, so it
    // correlates with nothing.
    expect(toErrorResponse(new Error('x'), 'req_abc').body.requestId).toBe('req_abc');
  });

  it('passes through a deliberate ServiceError with its field paths', () => {
    const e = new ServiceError('VALIDATION_FAILED', 'internal detail', [
      { path: 'items.0.rate', reason: 'must be a whole number of paise' },
    ]);
    const r = toErrorResponse(e, 'req_3');
    expect(r.status).toBe(400);
    expect(r.body.details?.[0]?.path).toBe('items.0.rate');
    expect(r.body.message).not.toBe('internal detail');
  });

  it('answers a refusal written for the caller in its own words, with its code, and logs it as a refusal', () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const said = 'ANU-02 has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.';
    const r = toErrorResponse(new ShownRefusal('CONFLICT', said), 'req_9', logger as never);
    expect(r).toEqual({ status: 409, body: { code: 'CONFLICT', message: said, requestId: 'req_9' } });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // a not-found one too, and a ServiceError that is not one still says only the safe message
    expect(toErrorResponse(new ShownRefusal('NOT_FOUND', 'No such project here.'), 'req_10').body.message).toBe('No such project here.');
    expect(toErrorResponse(new ServiceError('CONFLICT', 'internal detail'), 'req_11').body.message).toBe(
      'That change conflicts with the current state of the record.',
    );
  });

  it.each([
    ['22P02', 'an id or a cursor that is not one'],
    ['22003', 'a value past its column'],
    ['22007', 'a date that is not one'],
    ['22008', 'year 0000'],
    ['22021', 'a NUL byte in text'],
  ])('answers %s, %s, as a refusal, and logs it as one', (code) => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const r = toErrorResponse(Object.assign(new Error(`invalid input: "the-value"`), { code }), 'req_5', logger as never);
    expect(r).toEqual({
      status: 400,
      body: { code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.', requestId: 'req_5' },
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('tells a caller a deadlock can be tried again', () => {
    const r = toErrorResponse(Object.assign(new Error('deadlock detected'), { code: '40P01' }), 'req_6');
    expect(r).toEqual({
      status: 409,
      body: {
        code: 'CONFLICT',
        message: 'Another change reached the same records at the same moment. Nothing was saved: try again.',
        requestId: 'req_6',
      },
    });
  });

  it.each([
    ['42501', 403, 'an RLS refusal: a write the application should not have tried'],
    ['23514', 400, 'a check the application failed to state'],
    ['23502', 400, 'a column the application failed to fill'],
    ['40P01', 409, 'two of our transactions in opposite orders'],
  ])('keeps %s among the faults, though it answers %i: %s', (code, status) => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const r = toErrorResponse(Object.assign(new Error('a database refusal'), { code }), 'req_7', logger as never);
    expect(r.status).toBe(status);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps a request with no tenant among the faults', () => {
    expect(isFault(400, new TenantContextError('tenant id is not a uuid'))).toBe(true);
  });

  it('does not count a caller-caused conflict or a stated refusal among them', () => {
    expect(isFault(409, Object.assign(new Error('duplicate'), { code: '23505' }))).toBe(false);
    expect(isFault(403, new ServiceError('FORBIDDEN', 'No.'))).toBe(false);
  });

  it('logs the real cause while returning the safe one', () => {
    const logger = { error: vi.fn() } as never;
    toErrorResponse(new Error('secret cause'), 'req_4', logger);
    expect((logger as unknown as { error: ReturnType<typeof vi.fn> }).error).toHaveBeenCalled();
  });
});
