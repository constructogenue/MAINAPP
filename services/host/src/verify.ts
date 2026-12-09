import { createHash, timingSafeEqual } from 'node:crypto';
import { assertNotProduction } from '@cog/identity';

/**
 * Choosing how a credential is verified.
 *
 * **Selected by configuration, never by fallback.** `AUTH_PROVIDER` must name a
 * provider explicitly; an unset or unrecognised value yields a verifier that
 * resolves nobody, so every tenant-scoped route answers `TENANT_NOT_RESOLVED`.
 *
 * That is the opposite of the legacy shape and deliberately so: `db.js` falls
 * back to a local SQLite file when Turso credentials are absent and mints an
 * in-memory JWT secret when none is set, so a misconfigured production looks
 * healthy. Here a misconfiguration refuses every request, loudly, which is the
 * only safe direction for an authentication decision to fail in.
 */

export interface Verified {
  readonly externalId: string;
  /**
   * The address the provider verified, when its external id is not one. The local and
   * shared-key providers' external id is the address; an identity provider's is an
   * opaque id, so its verifier must say this or no invitation can be redeemed.
   */
  readonly email?: string;
}

export type Verify = (request: Request) => Promise<Verified | null>;

/** Resolves nobody. The default, and the correct state when auth is unconfigured. */
export const verifyNobody: Verify = async () => null;

/**
 * Development verifier: the bearer token IS the seeded user's email.
 *
 * Acceptable only because it cannot run in production — `assertNotProduction`
 * throws at construction rather than at first request, so a misconfigured
 * deployment fails to boot instead of serving.
 *
 * Note what it does *not* do: it does not decide which tenant the caller
 * belongs to. It returns an external id and nothing else, and
 * `identity.resolve_principal` — a SECURITY DEFINER function reading a table
 * `app_runtime` has no grant on — is the only thing that maps that to a tenant.
 * So an unseeded address authenticates as nobody rather than as a new tenant.
 */
export function verifyLocalBearer(nodeEnv: string | undefined): Verify {
  assertNotProduction(nodeEnv);
  return async (request: Request) => {
    const token = bearerToken(request);
    if (token === null) return null;
    // An address: the same person however it is typed, and the lookup that follows compares exactly.
    return { externalId: token.toLowerCase() };
  };
}

/** Shortest `AUTH_TEST_KEY` accepted. 32 characters is 190 bits as base64. */
export const TEST_KEY_MIN_LENGTH = 32;

/**
 * Hosted internal testing: the local verifier with a shared key in front.
 *
 * The credential is `<key>:<address>`, typed into the same sign-in box the
 * local provider uses, and the address is what comes back as the external id.
 * It exists because a hosted API runs with `NODE_ENV=production`, where the
 * local verifier refuses to start and there is no real provider yet (M1/D6).
 *
 * **What it is not: authentication.** One key admits every holder as any
 * seeded address, and the platform operator is one of those addresses. It
 * separates "has the key" from "found the URL", which is all a test deployment
 * of synthetic data needs, and nothing a customer's data may sit behind.
 *
 * The key is checked at construction — absent or short refuses to boot, for
 * the same reason `assertNotProduction` does — and compared as SHA-256 digests
 * with `timingSafeEqual`, so neither the time taken nor a length mismatch says
 * how much of a guess was right. The key is split off at the LAST colon: an
 * address has none, so a key may contain one.
 *
 * **Vercel only.** It also refuses to boot unless `VERCEL` is exactly `'1'`,
 * which Vercel sets on every deployment it runs and nothing else does. The
 * accident this stops is `AUTH_PROVIDER=test-key` copied into a real
 * deployment's settings, where every tenant would sit behind one shared key.
 * It stops an accident, not intent: `VERCEL` is an ordinary variable. If
 * Vercel's system variables are switched off for the project, this fails
 * closed. Delete this verifier when WorkOS is wired (M1/D6).
 */
export function verifyTestKey(key: string | undefined, vercel: string | undefined): Verify {
  if (vercel !== '1') {
    throw new Error('AUTH_PROVIDER=test-key runs only on a Vercel deployment (VERCEL=1); never in a real one');
  }
  if (key === undefined || key.length < TEST_KEY_MIN_LENGTH) {
    throw new Error(
      `AUTH_PROVIDER=test-key needs AUTH_TEST_KEY of at least ${String(TEST_KEY_MIN_LENGTH)} characters`,
    );
  }
  const expected = digest(key);
  return async (request: Request) => {
    const token = bearerToken(request);
    if (token === null) return null;
    const separator = token.lastIndexOf(':');
    if (separator <= 0) return null;
    const address = token.slice(separator + 1).trim();
    if (address.length === 0) return null;
    if (!timingSafeEqual(digest(token.slice(0, separator)), expected)) return null;
    return { externalId: address.toLowerCase() };
  };
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token === undefined || token.length === 0 ? null : token;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Whether this deployment mounts the back office.
 *
 * **Never on a shared key (RPT-C-2).** Under `test-key` the operator is whoever
 * holds the key and types the operator's address, so with the console on, every
 * holder could provision a tenant and export any tenant's data. The operator's
 * own identity-provider connection is RPT-C-10; until then there is no credential
 * a shared-key deployment could ask for that its holders do not have. Refused
 * loudly, like every other misconfiguration of authentication here: a deployment
 * asking for this should not come up looking healthy with the console quietly
 * gone.
 */
export function platformConsoleOn(env: NodeJS.ProcessEnv): boolean {
  if (env['PLATFORM_CONSOLE'] !== 'on') return false;
  if (env['AUTH_PROVIDER'] === 'test-key') {
    throw new Error('PLATFORM_CONSOLE=on is refused under AUTH_PROVIDER=test-key: every holder of the shared key would be the platform operator');
  }
  return true;
}

/**
 * Where this process listens, when it has no reason to differ from Node's default
 * of every interface.
 *
 * **The local sign-in answers this machine and nothing else unless told otherwise.**
 * Under it an address alone signs anybody in, the operator included, so a person
 * running it on their own machine, against a hosted database to seed it say, should
 * not depend on remembering a line. A container has to be told: its published port
 * comes in on another interface (`API_HOST` in `docker-compose.yml`).
 */
export function listenHost(env: NodeJS.ProcessEnv): string | undefined {
  const asked = env['API_HOST']?.trim();
  if (asked !== undefined && asked !== '') return asked;
  return env['AUTH_PROVIDER'] === 'local' ? '127.0.0.1' : undefined;
}

/**
 * Where a portal's invitation links open, if this deployment says. A bad value refuses to boot, or each invitation of that
 * kind would be refused later with a sentence blaming the firm's settings.
 */
export function portalOrigin(env: NodeJS.ProcessEnv, name: 'VENDOR_PORTAL_ORIGIN' | 'CLIENT_PORTAL_ORIGIN'): string | undefined {
  const value = env[name]?.trim();
  if (value === undefined || value === '') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid address`);
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new Error(`${name} must be https, outside localhost`);
  return value;
}

export function chooseVerify(env: NodeJS.ProcessEnv): Verify {
  switch (env['AUTH_PROVIDER']) {
    case 'local':
      return verifyLocalBearer(env['NODE_ENV']);
    case 'test-key':
      return verifyTestKey(env['AUTH_TEST_KEY'], env['VERCEL']);
    case 'workos':
      // The adapter is written and typed but cold — there is no WorkOS account
      // (M1/D6). Refusing is correct: a provider that cannot verify must not
      // pretend to, and returning `verifyNobody` here would look configured.
      throw new Error('AUTH_PROVIDER=workos is not wired yet; no account exists (M1/D6)');
    default:
      return verifyNobody;
  }
}
