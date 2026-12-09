import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { CTX_TENANT, Unidentified } from '@cog/service-kit';
import {
  BROWSER_ADDRESS_HEADER,
  DEFAULT_RATE_LIMITS,
  SERVER_KEY_HEADER,
  hashed,
  limitInvitesCreated,
  rateLimitsFromEnv,
  recordAddress,
  requestAddress,
  type RateLimiter,
} from '../src/rate-limit.js';
import { createPrincipalResolver } from '../src/principal-resolver.js';

describe('the limits, from the environment', () => {
  it('keeps the stated defaults when nothing is set', () => {
    expect(rateLimitsFromEnv({})).toEqual(DEFAULT_RATE_LIMITS);
    expect(DEFAULT_RATE_LIMITS).toEqual({
      signInPerIdentifier: { limit: 10, windowSeconds: 900 },
      signInPerAddress: { limit: 50, windowSeconds: 900 },
      apiPerTenant: { limit: 6000, windowSeconds: 60 },
      invitesCreatedPerTenant: { limit: 50, windowSeconds: 3600 },
      invitesAcceptedPerTenant: { limit: 30, windowSeconds: 3600 },
    });
  });

  it('takes <count>/<seconds> per bucket, and refuses anything else rather than guessing', () => {
    expect(rateLimitsFromEnv({ RATE_LIMIT_API_PER_TENANT: '60000/60' }).apiPerTenant).toEqual({ limit: 60000, windowSeconds: 60 });
    for (const bad of ['0/60', '10', '10/0', '10/90000', 'ten/60', '-1/60']) {
      expect(() => rateLimitsFromEnv({ RATE_LIMIT_SIGN_IN_PER_IDENTIFIER: bad }), bad).toThrow(/RATE_LIMIT_SIGN_IN_PER_IDENTIFIER/);
    }
  });

  it('puts a hash in a bucket, never the identifier', () => {
    expect(hashed('someone@example.test')).toMatch(/^[0-9a-f]{32}$/);
    expect(hashed('someone@example.test')).not.toContain('someone');
  });
});

describe('invitations sent, per tenant', () => {
  function appWith(limiter: RateLimiter): Hono {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set(CTX_TENANT as never, { tenantId: 't-1', principal: { id: 'p', kind: 'staff', roles: [] }, requestId: 'r' } as never);
      return next();
    });
    app.use('/invites', limitInvitesCreated(limiter, { limit: 2, windowSeconds: 3600 }));
    app.post('/invites', (c) => c.json({ ok: true }, 201));
    app.get('/invites', (c) => c.json({ items: [] }));
    return app;
  }

  it('counts each POST against the tenant, and answers 429 with Retry-After past the limit', async () => {
    const seen: string[] = [];
    let n = 0;
    const limiter: RateLimiter = {
      hit: (bucket, l) => {
        seen.push(bucket);
        n += 1;
        return Promise.resolve({ allowed: n <= l.limit, retryAfterSeconds: 120 });
      },
      peekMany: () => Promise.resolve([]),
    };
    const app = appWith(limiter);
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await app.request('/invites', { method: 'POST' })).status);
    expect(statuses).toEqual([201, 201, 429]);
    expect(seen).toEqual(['invites:create:t-1', 'invites:create:t-1', 'invites:create:t-1']);
    const refused = await app.request('/invites', { method: 'POST' });
    expect(refused.headers.get('retry-after')).toBe('120');
    // reading the list is not sending one
    expect((await app.request('/invites')).status).toBe(200);
    expect(seen).toHaveLength(4);
  });
});

describe('sign-in, one bucket per browser behind the web app (§12 row 29)', () => {
  const KEY = 'web-server-key-for-this-test';
  // the web app's server, as the API's socket sees it
  const WEB_SERVER = { incoming: { socket: { remoteAddress: '10.0.0.5' } } };

  function signInApp(limiter: RateLimiter, serverKey: string | undefined): Hono {
    const resolver = createPrincipalResolver({
      // a credential that verifies and resolves to no account: a failed sign-in
      pool: { query: () => Promise.resolve({ rows: [] }) } as never,
      verify: () => Promise.resolve({ externalId: 'nobody@example.test' }),
      rateLimit: { limiter, limits: DEFAULT_RATE_LIMITS, addressOf: (request) => requestAddress.get(request) ?? null },
    });
    const app = new Hono();
    app.use('*', recordAddress(false, serverKey));
    app.get('/whoami', async (c) => {
      // a credential that is nobody's is refused as nobody (CF-RG-47), after it is counted
      await resolver.resolve(c.req.raw).catch((error: unknown) => {
        if (!(error instanceof Unidentified)) throw error;
      });
      return c.json({ address: requestAddress.get(c.req.raw) ?? null });
    });
    return app;
  }

  function recording(): RateLimiter & { buckets: string[] } {
    const buckets: string[] = [];
    return {
      buckets,
      hit: (bucket) => {
        buckets.push(bucket);
        return Promise.resolve({ allowed: true, retryAfterSeconds: 0 });
      },
      peekMany: (list) => Promise.resolve(list.map(() => ({ allowed: true, retryAfterSeconds: 0 }))),
    };
  }

  const through = (address: string, key: string | null): Record<string, string> => ({
    authorization: 'Bearer nobody@example.test',
    [BROWSER_ADDRESS_HEADER]: address,
    ...(key === null ? {} : { [SERVER_KEY_HEADER]: key }),
  });

  it('puts two browsers signing in through the web app in two address buckets', async () => {
    const limiter = recording();
    const app = signInApp(limiter, KEY);
    await app.request('/whoami', { headers: through('203.0.113.7', KEY) }, WEB_SERVER);
    await app.request('/whoami', { headers: through('198.51.100.23', KEY) }, WEB_SERVER);
    const addressBuckets = limiter.buckets.filter((b) => b.startsWith('sign-in:address:'));
    expect(addressBuckets).toEqual([`sign-in:address:${hashed('203.0.113.7')}`, `sign-in:address:${hashed('198.51.100.23')}`]);
    // the identifier's bucket is kept as it was: one, for both
    const identifier = `sign-in:identifier:${hashed('nobody@example.test')}`;
    expect(limiter.buckets.filter((b) => b.startsWith('sign-in:identifier:'))).toEqual([identifier, identifier]);
  });

  it('ignores the header from a caller without the web app’s key, and counts the caller itself', async () => {
    const limiter = recording();
    const app = signInApp(limiter, KEY);
    for (const key of [null, 'a-guess', `${KEY}x`]) {
      const res = await app.request('/whoami', { headers: through('203.0.113.99', key) }, WEB_SERVER);
      expect(((await res.json()) as { address: string | null }).address, String(key)).toBe('10.0.0.5');
    }
    expect(new Set(limiter.buckets.filter((b) => b.startsWith('sign-in:address:')))).toEqual(new Set([`sign-in:address:${hashed('10.0.0.5')}`]));
  });

  it('believes no header when the API has no key set, and no malformed address even with the key', async () => {
    const off = signInApp(recording(), undefined);
    const plain = await off.request('/whoami', { headers: through('203.0.113.7', KEY) }, WEB_SERVER);
    expect(((await plain.json()) as { address: string }).address).toBe('10.0.0.5');
    const on = signInApp(recording(), KEY);
    const odd = await on.request('/whoami', { headers: through('203.0.113.7, 10.9.9.9', KEY) }, WEB_SERVER);
    expect(((await odd.json()) as { address: string }).address).toBe('10.0.0.5');
  });
});

describe('behind a proxy in front of the API (`TRUST_PROXY=on`)', () => {
  function addressApp(trustProxy: boolean): Hono {
    const app = new Hono();
    app.use('*', recordAddress(trustProxy));
    app.get('/where', (c) => c.json({ address: requestAddress.get(c.req.raw) ?? null }));
    return app;
  }
  const peer = { incoming: { socket: { remoteAddress: '10.0.0.5' } } };
  const where = async (app: Hono, forwarded: string): Promise<unknown> =>
    ((await (await app.request('/where', { headers: { 'x-forwarded-for': forwarded } }, peer)).json()) as { address: unknown }).address;

  it('takes the last hop, the one the proxy added, and not what the caller wrote before it', async () => {
    expect(await where(addressApp(true), '198.51.100.9, 203.0.113.7')).toBe('203.0.113.7');
    expect(await where(addressApp(true), '203.0.113.7')).toBe('203.0.113.7');
  });

  it('believes no hop without one, and takes the socket peer', async () => {
    expect(await where(addressApp(false), '198.51.100.9, 203.0.113.7')).toBe('10.0.0.5');
  });
});
