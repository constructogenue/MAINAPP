import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { authorize } from '../src/api/authorize.js';

/**
 * `authorize` fails closed (RPT-B-1): a route that exists and declares no grant is refused, before its handler runs
 * and before anything is read, so a route added without a grant is closed rather than open. The route-grants test
 * catches such a route at test time; this is what stands in front of it if one ever ships. A path that matches no
 * route at all goes on to the router's own 404.
 */
describe('authorize', () => {
  const handler = vi.fn((c: { text: (s: string) => Response }) => c.text('ran'));
  const app = new Hono();
  app.use('*', authorize());
  app.get('/api/v1/a-route-with-no-grant', (c) => handler(c));

  it('refuses a route that declares no permission, and never runs its handler', async () => {
    const res = await app.request('/api/v1/a-route-with-no-grant');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'FORBIDDEN',
      message: 'You cannot do that here. This route declares no permission, so it is refused.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("leaves a path with no route to the router's 404", async () => {
    const res = await app.request('/api/v1/nothing-here');
    expect(res.status).toBe(404);
  });
});
