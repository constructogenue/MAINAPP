import { describe, expect, it } from 'vitest';
import { chooseVerify, listenHost, platformConsoleOn, portalOrigin, verifyLocalBearer, TEST_KEY_MIN_LENGTH, verifyNobody, verifyTestKey } from '../src/verify.js';

// Synthetic, and only ever a test value. Long enough to pass the length floor.
const KEY = 'k'.repeat(TEST_KEY_MIN_LENGTH);

function bearer(token: string | null): Request {
  return new Request('http://api.test/api/v1/whoami', {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });
}

describe('verifyTestKey', () => {
  it('refuses to exist without a key, or with a short one', () => {
    expect(() => verifyTestKey(undefined, '1')).toThrow(/AUTH_TEST_KEY/);
    expect(() => verifyTestKey('', '1')).toThrow(/AUTH_TEST_KEY/);
    expect(() => verifyTestKey(KEY.slice(1), '1')).toThrow(/AUTH_TEST_KEY/);
  });

  it('returns the address when the key matches', async () => {
    const verify = verifyTestKey(KEY, '1');
    await expect(verify(bearer(`${KEY}:ops@construct-o-genie.example`))).resolves.toEqual({
      externalId: 'ops@construct-o-genie.example',
    });
  });

  it('resolves nobody on a wrong key, a key alone, or an address alone', async () => {
    const verify = verifyTestKey(KEY, '1');
    await expect(verify(bearer(`${'x'.repeat(TEST_KEY_MIN_LENGTH)}:a@b.example`))).resolves.toBeNull();
    await expect(verify(bearer(`${KEY.slice(1)}:a@b.example`))).resolves.toBeNull();
    await expect(verify(bearer(`${KEY}:`))).resolves.toBeNull();
    await expect(verify(bearer(`${KEY}:   `))).resolves.toBeNull();
    await expect(verify(bearer('a@b.example'))).resolves.toBeNull();
    await expect(verify(bearer(':a@b.example'))).resolves.toBeNull();
  });

  it('resolves nobody without a bearer credential', async () => {
    const verify = verifyTestKey(KEY, '1');
    await expect(verify(bearer(null))).resolves.toBeNull();
    const basic = new Request('http://api.test/', { headers: { authorization: `Basic ${KEY}` } });
    await expect(verify(basic)).resolves.toBeNull();
  });

  it('splits at the last colon, so a key may contain one', async () => {
    const colonKey = `${KEY}:with:colons`;
    const verify = verifyTestKey(colonKey, '1');
    await expect(verify(bearer(`${colonKey}:a@b.example`))).resolves.toEqual({ externalId: 'a@b.example' });
    await expect(verify(bearer(`${KEY}:a@b.example`))).resolves.toBeNull();
  });
});

describe('the Vercel-only lock', () => {
  it('refuses to exist anywhere but a Vercel deployment, however good the key', () => {
    expect(() => verifyTestKey(KEY, undefined)).toThrow(/VERCEL=1/);
    expect(() => verifyTestKey(KEY, '')).toThrow(/VERCEL=1/);
    expect(() => verifyTestKey(KEY, '0')).toThrow(/VERCEL=1/);
    expect(() => verifyTestKey(KEY, 'true')).toThrow(/VERCEL=1/);
  });

  it('refuses to boot as test-key with a valid key when VERCEL is absent, as on AWS', () => {
    expect(() =>
      chooseVerify({ AUTH_PROVIDER: 'test-key', AUTH_TEST_KEY: KEY, NODE_ENV: 'production' }),
    ).toThrow(/VERCEL=1/);
  });
});

describe('chooseVerify', () => {
  it('selects the test-key verifier by name, and it runs in production', async () => {
    const verify = chooseVerify({ AUTH_PROVIDER: 'test-key', AUTH_TEST_KEY: KEY, NODE_ENV: 'production', VERCEL: '1' });
    await expect(verify(bearer(`${KEY}:a@b.example`))).resolves.toEqual({ externalId: 'a@b.example' });
  });

  it('refuses to boot as test-key without its key', () => {
    expect(() => chooseVerify({ AUTH_PROVIDER: 'test-key', VERCEL: '1' })).toThrow(/AUTH_TEST_KEY/);
  });

  it('still refuses the local verifier in production', () => {
    expect(() => chooseVerify({ AUTH_PROVIDER: 'local', NODE_ENV: 'production' })).toThrow();
  });

  it('resolves nobody when no provider is named', () => {
    expect(chooseVerify({})).toBe(verifyNobody);
  });
});

describe('the back office', () => {
  it('is off unless asked for', () => {
    expect(platformConsoleOn({})).toBe(false);
    expect(platformConsoleOn({ PLATFORM_CONSOLE: 'off', AUTH_PROVIDER: 'test-key' })).toBe(false);
  });

  it('is on when asked for, on a provider that says who the operator is', () => {
    expect(platformConsoleOn({ PLATFORM_CONSOLE: 'on', AUTH_PROVIDER: 'local' })).toBe(true);
  });

  it('refuses to start on a shared key, where every holder would be the operator (RPT-C-2)', () => {
    expect(() => platformConsoleOn({ PLATFORM_CONSOLE: 'on', AUTH_PROVIDER: 'test-key' })).toThrow(
      'PLATFORM_CONSOLE=on is refused under AUTH_PROVIDER=test-key',
    );
  });
});

describe('where the API listens', () => {
  it('answers this machine alone on the local sign-in, where an address signs anybody in', () => {
    expect(listenHost({ AUTH_PROVIDER: 'local' })).toBe('127.0.0.1');
    expect(listenHost({ AUTH_PROVIDER: 'local', API_HOST: '  ' })).toBe('127.0.0.1');
  });

  it('goes where it is told', () => {
    expect(listenHost({ AUTH_PROVIDER: 'local', API_HOST: '0.0.0.0' })).toBe('0.0.0.0');
  });

  it('leaves any other provider to the default', () => {
    expect(listenHost({ AUTH_PROVIDER: 'test-key' })).toBeUndefined();
    expect(listenHost({})).toBeUndefined();
  });
});

describe('where a portal invitation opens', () => {
  it('is what the deployment says, or nothing', () => {
    expect(portalOrigin({}, 'VENDOR_PORTAL_ORIGIN')).toBeUndefined();
    expect(portalOrigin({ CLIENT_PORTAL_ORIGIN: 'http://localhost:3003' }, 'CLIENT_PORTAL_ORIGIN')).toBe('http://localhost:3003');
    expect(portalOrigin({ VENDOR_PORTAL_ORIGIN: 'https://vendor.example.test' }, 'VENDOR_PORTAL_ORIGIN')).toBe('https://vendor.example.test');
  });

  it('refuses to boot on a bad one', () => {
    expect(() => portalOrigin({ VENDOR_PORTAL_ORIGIN: 'not an address' }, 'VENDOR_PORTAL_ORIGIN')).toThrow('VENDOR_PORTAL_ORIGIN is not a valid address');
    expect(() => portalOrigin({ CLIENT_PORTAL_ORIGIN: 'http://client.example.test' }, 'CLIENT_PORTAL_ORIGIN')).toThrow('must be https');
  });
});

describe('an address as the identity', () => {
  it('is one person in whatever case it is typed', async () => {
    const asked = (token: string): Request => new Request('http://api.test/', { headers: { authorization: `Bearer ${token}` } });
    expect(await verifyLocalBearer('test')(asked('Ravi.Shetty@Firm.test'))).toEqual({ externalId: 'ravi.shetty@firm.test' });
  });
});
