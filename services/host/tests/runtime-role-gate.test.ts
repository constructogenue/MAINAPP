import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { runtimeRoleGate, type RuntimeRoleGate } from '../src/app.js';

/** A check that answers `after` milliseconds from now with `answer`, or never (`null`). */
function checkAnswering(answer: 'safe' | 'unsafe', after: number | null): RuntimeRoleGate {
  let state: 'safe' | 'unsafe' | 'unknown' = 'unknown';
  const settled =
    after === null
      ? new Promise<void>(() => undefined)
      : new Promise<void>((resolve) =>
          setTimeout(() => {
            state = answer;
            resolve();
          }, after),
        );
  return { state: () => state, settled: () => settled };
}

function appBehind(gate: RuntimeRoleGate, waitMs?: number): Hono {
  const app = new Hono();
  app.use('*', runtimeRoleGate(gate, waitMs));
  app.get('/x', (c) => c.text('served'));
  return app;
}

describe('the runtime role gate (RPT-C-29)', () => {
  it('serves the request that arrives before the check has answered, once it answers safe: a cold start', async () => {
    const res = await appBehind(checkAnswering('safe', 30)).request('/x');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('served');
  });

  it('refuses one on a role found unsafe, after waiting for the answer', async () => {
    const res = await appBehind(checkAnswering('unsafe', 10)).request('/x');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('refuses one when no answer comes in time (the database not reachable), and does not hang', async () => {
    const started = Date.now();
    const res = await appBehind(checkAnswering('safe', null), 50).request('/x');
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('serves at once on a role already known safe', async () => {
    const gate = checkAnswering('safe', 0);
    await gate.settled();
    expect((await appBehind(gate).request('/x')).status).toBe(200);
  });
});
