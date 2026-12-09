import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { Unidentified, credentialOf, tenantMiddleware, type Logger } from '../src/index.js';

/**
 * A request that identifies nobody is a 401 (CF-RG-47), and a 401 names how to authenticate (RFC 9110 §11.6.1): the
 * client is told it is a bearer credential, and whether the one it sent was nobody's.
 */
function appRefusing(): Hono {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger } as unknown as Logger;
  const app = new Hono();
  app.use(
    '*',
    tenantMiddleware({
      pool: {} as Pool,
      logger,
      resolver: {
        resolve: async (request: Request) => {
          throw new Unidentified(credentialOf(request));
        },
      },
    }),
  );
  app.get('/x', (c) => c.text('reached'));
  return app;
}

describe('a request that identifies nobody', () => {
  it('with no credential: 401 AUTH_REQUIRED, and the scheme named', async () => {
    const res = await appRefusing().request('/x');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
  });

  it("with a credential that is nobody's: 401 AUTH_INVALID, and the token named invalid", async () => {
    const res = await appRefusing().request('/x', { headers: { authorization: 'Bearer nobody' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_INVALID');
  });
});
