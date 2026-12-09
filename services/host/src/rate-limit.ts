import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { HTTP_STATUS, isSessionToken } from '@cog/contracts';
import { RateLimited, tenantOf, requestIdFor } from '@cog/service-kit';
import { bearerToken } from './verify.js';

/**
 * Rate limits, counted in Postgres (`identity.rate_hit`, migration 0107).
 *
 * Five buckets, each a count per fixed window:
 *
 *   - **sign-in, per identifier** — failed resolutions of one credential's
 *     identity. Counts failures only; once over, even the right credential is
 *     refused until the window ends, which is what stops a guesser.
 *   - **sign-in, per address** — failed resolutions from one client address,
 *     however many identifiers it tries.
 *   - **api, per tenant** — every resolved request, per minute, so one tenant
 *     cannot take the database from the others.
 *   - **invites created, per tenant**, and **invites accepted, per tenant**.
 *
 * The answer to a refusal is 429 with `Retry-After`, naming the bucket and
 * nothing about its limit. Identifiers and addresses are hashed before they
 * become a bucket, so the counters hold no email and no IP address.
 */

export interface Limit {
  readonly limit: number;
  readonly windowSeconds: number;
}

export interface RateLimits {
  readonly signInPerIdentifier: Limit;
  readonly signInPerAddress: Limit;
  readonly apiPerTenant: Limit;
  readonly invitesCreatedPerTenant: Limit;
  readonly invitesAcceptedPerTenant: Limit;
}

/**
 * The defaults, each overridable by its variable as `<count>/<seconds>`.
 *
 * Ten failed sign-ins per identifier and fifty per address in fifteen minutes;
 * six thousand API requests per tenant per minute — a hundred a second, about
 * fifty people each loading a page every five seconds; fifty invitations sent
 * and thirty accepted per tenant per hour.
 */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  signInPerIdentifier: { limit: 10, windowSeconds: 900 },
  signInPerAddress: { limit: 50, windowSeconds: 900 },
  apiPerTenant: { limit: 6000, windowSeconds: 60 },
  invitesCreatedPerTenant: { limit: 50, windowSeconds: 3600 },
  invitesAcceptedPerTenant: { limit: 30, windowSeconds: 3600 },
};

const VARIABLES: Record<keyof RateLimits, string> = {
  signInPerIdentifier: 'RATE_LIMIT_SIGN_IN_PER_IDENTIFIER',
  signInPerAddress: 'RATE_LIMIT_SIGN_IN_PER_ADDRESS',
  apiPerTenant: 'RATE_LIMIT_API_PER_TENANT',
  invitesCreatedPerTenant: 'RATE_LIMIT_INVITES_CREATED_PER_TENANT',
  invitesAcceptedPerTenant: 'RATE_LIMIT_INVITES_ACCEPTED_PER_TENANT',
};

/** The limits, from `RATE_LIMIT_*`. A malformed value refuses to start rather than guessing. */
export function rateLimitsFromEnv(env: NodeJS.ProcessEnv): RateLimits {
  const out = { ...DEFAULT_RATE_LIMITS };
  for (const key of Object.keys(VARIABLES) as Array<keyof RateLimits>) {
    const name = VARIABLES[key];
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') continue;
    const match = /^(\d{1,9})\/(\d{1,5})$/.exec(raw);
    const limit = Number(match?.[1] ?? '0');
    const windowSeconds = Number(match?.[2] ?? '0');
    if (match === null || limit < 1 || windowSeconds < 1 || windowSeconds > 86400) {
      throw new Error(`${name} must be <count>/<seconds>, a count of at least 1 and a window of 1 to 86400 seconds`);
    }
    out[key] = { limit, windowSeconds };
  }
  return out;
}

export interface Verdict {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimiter {
  /** Count one against the bucket and answer whether it is still within its limit. */
  hit(bucket: string, limit: Limit): Promise<Verdict>;
  /** The same answers for several buckets, without counting, in one round trip. */
  peekMany(buckets: ReadonlyArray<{ bucket: string; limit: Limit }>): Promise<Verdict[]>;
}

/**
 * The limiter against Postgres. Each call is one statement, on a pool of its own (`from-env.ts`) and
 * so outside any tenant transaction: inside one, the counter row's lock would be held until that
 * request committed, and a tenant's requests would queue on it. And on its own pool because a caller
 * can be inside a transaction: on the same one, it would wait for a connection while holding one.
 */
export function postgresRateLimiter(pool: pg.Pool): RateLimiter {
  return {
    async hit(bucket, l) {
      const { rows } = await pool.query<{ allowed: boolean; retry_after_seconds: number }>(
        'SELECT allowed, retry_after_seconds FROM identity.rate_hit($1, $2, $3)',
        [bucket, l.windowSeconds, l.limit],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('identity.rate_hit answered nothing');
      return { allowed: row.allowed, retryAfterSeconds: row.retry_after_seconds };
    },
    async peekMany(buckets) {
      if (buckets.length === 0) return [];
      const { rows } = await pool.query<{ allowed: boolean; retry_after_seconds: number }>(
        `SELECT p.allowed, p.retry_after_seconds
           FROM unnest($1::text[], $2::int[], $3::int[]) WITH ORDINALITY AS b(bucket, w, l, n),
                LATERAL identity.rate_peek(b.bucket, b.w, b.l) AS p
          ORDER BY b.n`,
        [buckets.map((b) => b.bucket), buckets.map((b) => b.limit.windowSeconds), buckets.map((b) => b.limit.limit)],
      );
      return rows.map((row) => ({ allowed: row.allowed, retryAfterSeconds: row.retry_after_seconds }));
    },
  };
}

/** An identifier or an address, as it appears in a bucket: never the value itself. */
export function hashed(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}

/** The browser's address, as the web app's server passes it on (§12 row 29). */
export const BROWSER_ADDRESS_HEADER = 'x-cog-browser-address';
/** The web app's server credential, which alone makes that header believed. */
export const SERVER_KEY_HEADER = 'x-cog-server-key';

/** An IPv4 or IPv6 address, as text: digits, hex, dots and colons, nothing else. */
const ADDRESS = /^[0-9A-Fa-f:.]{2,45}$/;

function sameKey(given: string | undefined, expected: string): boolean {
  if (given === undefined || given === '') return false;
  // Hashed first, so the comparison is constant-time and length says nothing.
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * The address a request came from.
 *
 * **The web app's server, speaking for a browser** (§12 row 29): every page
 * reaches the API from the web app's server, so without this every browser
 * signing in through it shares one address bucket, and one person's failures
 * lock everyone else out. The web app passes the browser's address in
 * `x-cog-browser-address`, and it is believed ONLY when the same request
 * carries the web app's server credential (`WEB_SERVER_KEY`). Any other
 * caller's header is ignored and its own address used: a browser, or anything
 * else, that writes the header itself does not choose its bucket.
 *
 * Otherwise, with `TRUST_PROXY=on`, the last `X-Forwarded-For` hop: the one the
 * proxy in front of the API added or overwrote. A hop before it is whatever the
 * caller wrote, which would let them choose their own bucket.
 * Otherwise the socket's peer.
 */
export function clientAddress(c: Context, trustProxy: boolean, serverKey?: string): string | null {
  const claimed = c.req.header(BROWSER_ADDRESS_HEADER);
  if (
    claimed !== undefined &&
    serverKey !== undefined &&
    serverKey !== '' &&
    ADDRESS.test(claimed) &&
    sameKey(c.req.header(SERVER_KEY_HEADER), serverKey)
  ) {
    return claimed;
  }
  if (trustProxy) {
    const last = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (last !== undefined && last !== '') return last;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? null;
}

/**
 * The address of each request in flight, recorded by `recordAddress` in front
 * of whatever counts sign-ins, which is handed the request and nothing else: the
 * resolver, the console and `/session/v1`, each through `addressOf`.
 */
export const requestAddress = new WeakMap<Request, string>();

export function recordAddress(trustProxy: boolean, serverKey?: string): MiddlewareHandler {
  return async (c, next) => {
    const address = clientAddress(c, trustProxy, serverKey);
    if (address !== null) requestAddress.set(c.req.raw, address);
    return next();
  };
}

/** What the sign-in limits need: the counters, the limits, and this request's client address. */
export interface SignInLimits {
  readonly limiter: RateLimiter;
  readonly limits: RateLimits;
  /** The client address of this request, or null when it cannot be told. */
  readonly addressOf: (request: Request) => string | null;
}

/**
 * One request's attempt to sign in, against the two sign-in buckets.
 *
 * A request with no credential at all is not an attempt, and nor is one presenting a
 * session, live or not: that person has signed in, so another person's failures
 * from the same address cannot lock them out of what they are doing, and one ended
 * session does not spend an address's budget on every read of a page (RPT-C-8). A
 * session is 32 random bytes, so there is nothing to guess. `refuseIfOver` comes
 * before the credential is tried, the right one included, or a guesser would
 * learn which guess was right by which one stopped being refused. `failed`
 * charges every bucket the failure could be charged to, and the attempt that goes
 * over is itself refused. Both throw `RateLimited`.
 */
export function signInAttempt(
  limits: SignInLimits | undefined,
  request: Request,
  verified: { readonly externalId: string } | null,
): { refuseIfOver(): Promise<void>; failed(): Promise<void> } {
  const address = limits === undefined ? null : limits.addressOf(request);
  const buckets =
    limits === undefined || !request.headers.has('authorization') || isSessionToken(bearerToken(request))
      ? []
      : [
          ...(verified === null ? [] : [{ bucket: `sign-in:identifier:${hashed(verified.externalId)}`, limit: limits.limits.signInPerIdentifier }]),
          ...(address === null ? [] : [{ bucket: `sign-in:address:${hashed(address)}`, limit: limits.limits.signInPerAddress }]),
        ];
  return {
    async refuseIfOver() {
      if (limits === undefined) return;
      const refused = (await limits.limiter.peekMany(buckets)).filter((v) => !v.allowed);
      if (refused.length > 0) throw new RateLimited('sign-in', Math.max(...refused.map((v) => v.retryAfterSeconds)));
    },
    async failed() {
      if (limits === undefined) return;
      for (const b of buckets) {
        const after = await limits.limiter.hit(b.bucket, b.limit);
        if (!after.allowed) throw new RateLimited('sign-in', after.retryAfterSeconds);
      }
    },
  };
}

/** A 429 naming the bucket, with `Retry-After`. */
export function rateLimited(c: Context, bucket: string, retryAfterSeconds: number): Response {
  c.header('Retry-After', String(retryAfterSeconds));
  return c.json(
    {
      code: 'RATE_LIMITED' as const,
      message: `Too many requests for ${bucket}. Try again after the time in Retry-After.`,
      requestId: requestIdFor(c),
    },
    HTTP_STATUS.RATE_LIMITED as 429,
  );
}

/**
 * Invitations sent, per tenant: mounted in front of `POST /identity/invites`,
 * after the tenant middleware, so the tenant is the resolved caller's.
 */
export function limitInvitesCreated(limiter: RateLimiter, limit: Limit): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const verdict = await limiter.hit(`invites:create:${tenantOf(c).tenantId}`, limit);
    if (!verdict.allowed) return rateLimited(c, 'invites', verdict.retryAfterSeconds);
    return next();
  };
}
