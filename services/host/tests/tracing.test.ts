import { describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import type pg from 'pg';
import { createLogger, tracingInMemory } from '@cog/service-kit';
import { createApp } from '../src/app.js';

/**
 * One request, traced (later-list item 9): its span names the route and who
 * asked, by id, and carries nothing from the body; the failure is on the span
 * and in exactly one log line, and that line carries the span's trace id.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = '3a000000-0000-4000-8000-000000000001';

function capture(): { destination: Writable; lines: () => Array<Record<string, unknown>> } {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(chunk.toString('utf8'));
      done();
    },
  });
  return { destination, lines: () => chunks.join('').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('a request, traced', () => {
  it('is one server span naming the route and who asked, carrying no body, and its failure is logged once with its trace id', async () => {
    const tracing = tracingInMemory('cog-api-test');
    const log = capture();
    // A pool that cannot connect: the request resolves its tenant, then fails opening its transaction.
    const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn(async () => Promise.reject(new Error('connection refused'))) } as unknown as pg.Pool;
    const app = createApp({
      pool,
      logger: createLogger({ level: 'info', destination: log.destination }),
      tracer: tracing.tracer,
      resolver: { resolve: vi.fn(async () => ({ tenantId: TENANT, principal: { id: PRINCIPAL, kind: 'staff', roles: [] } })) } as never,
    });

    const res = await app.request('/api/v1/siteops/imprest', {
      method: 'POST',
      headers: { authorization: 'Bearer someone@example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'BODY-MARKER-do-not-trace', amountRequested: '987654321' }),
    });
    expect(res.status).toBe(500);

    const spans = tracing.finished();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toMatch(/^POST \//);
    expect(span.attributes['cog.tenant_id']).toBe(TENANT);
    expect(span.attributes['cog.principal_id']).toBe(PRINCIPAL);
    expect(span.attributes['cog.request_id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(span.attributes['http.response.status_code']).toBe(500);
    expect(span.status.code).toBe(2);
    expect(span.events.filter((e) => e.name === 'exception')).toHaveLength(1);
    // nothing from the body, and no email or amount anywhere on it
    const everything = JSON.stringify(span);
    expect(everything).not.toContain('BODY-MARKER');
    expect(everything).not.toContain('987654321');
    expect(everything).not.toContain('someone@example.test');

    const failures = log.lines().filter((l) => l['msg'] === 'request failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]!['traceId']).toBe(span.traceId);
    expect(failures[0]!['requestId']).toBe(span.attributes['cog.request_id']);
  });

  it('does not draw a refusal as a failure: no error on the span, and no line at error level', async () => {
    const tracing = tracingInMemory('cog-api-test');
    const log = capture();
    const refusal = Object.assign(new Error('invalid input syntax for type uuid: "the-value"'), { code: '22P02' });
    const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn(async () => Promise.reject(refusal)) } as unknown as pg.Pool;
    const app = createApp({
      pool,
      logger: createLogger({ level: 'info', destination: log.destination }),
      tracer: tracing.tracer,
      resolver: { resolve: vi.fn(async () => ({ tenantId: TENANT, principal: { id: PRINCIPAL, kind: 'staff', roles: [] } })) } as never,
    });

    const res = await app.request('/api/v1/siteops/imprest', {
      method: 'POST',
      headers: { authorization: 'Bearer someone@example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'x', amountRequested: '1' }),
    });
    expect(res.status).toBe(400);

    const span = tracing.finished()[0]!;
    expect(span.status.code).toBe(0);
    expect(span.events.filter((e) => e.name === 'exception')).toHaveLength(0);
    // the value Postgres quoted does not reach the span
    expect(JSON.stringify(span)).not.toContain('the-value');
    expect(log.lines().filter((l) => l['msg'] === 'request failed')).toHaveLength(0);
    const refused = log.lines().filter((l) => l['msg'] === 'request refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]!['level']).toBe(40);
  });

  it('is a no-op when nothing is set up: the app answers the same', async () => {
    const app = createApp({ pool: { query: vi.fn(), connect: vi.fn() } as unknown as pg.Pool, resolver: { resolve: vi.fn(async () => null) } });
    expect((await app.request('/healthz')).status).toBe(200);
  });
});
