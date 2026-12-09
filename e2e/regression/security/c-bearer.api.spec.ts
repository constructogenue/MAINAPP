import { createHash } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { auditRows } from './_helpers-d-audit';
import { bug } from '../support/known-bugs';
import { RUN } from '../support/env';
import {
  ENTITLEMENTS,
  bucketTotal,
  cx,
  NO_CREDENTIAL,
  expectNobody,
  expectRefusal,
  rawAt,
  runnerHits,
  readWorld,
  userOf,
} from './_helpers-c';

/**
 * T-SEC part c, the credential at the API: what counts as one (253, 258, 259), which provider the stack runs
 * (260 and 261 are in `c-boot.stack.spec.ts`) and the connector surface (287).
 *
 * Every call carries its own `x-cog-browser-address` and the server key (plan lines 52-68), so the failures
 * a row provokes are counted in a bucket nobody else uses, and the row reads that bucket to prove it.
 */

const NOT_RESOLVED = { code: 'TENANT_NOT_RESOLVED', message: 'No organisation could be determined for this request.' };

const addressBucket = (address: string): string => `sign-in:address:${createHash('sha256').update(address, 'utf8').digest('hex').slice(0, 32)}`;
const identifierBucket = (id: string): string => `sign-in:identifier:${createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 32)}`;

test('T-SEC-253 · The bearer token is the user\'s email: any address authenticates as that user, with no secret', { tag: ['@bug'] }, async () => {
  const w = await readWorld();
  const { address, as } = cx();
  const admin = w.admin;
  const stored = (
    await db.many(`SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'admin' AND grant_kind = 'action' ORDER BY grant_key`, [w.tenant.id])
  ).map((r) => String(r['grant_key']));
  expect(stored, 'the admin role holds actions, so "the admin\'s actions" below is not vacuous').toContain('manage_users');

  // the address, typed as a bearer, from a caller with nothing else
  const res = await as(admin).get<{ roles: string[]; actions: string[] }>(ENTITLEMENTS);
  await bug('RPT-A-1', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.body.roles).toEqual(['admin']);
      expect([...res.body.actions].sort()).toEqual(stored);
    },
    fixed: async () => {
      // a bearer must be a verified, signed token: an address is not one
      expectNobody(res, `bearer ${admin} from ${address}`);
    },
  });
});

test('T-SEC-258 · No credential, and malformed Authorization headers', { tag: ['@bug'] }, async () => {
  const address = cx().address;
  const bucket = addressBucket(address);
  const before = await bucketTotal(bucket);
  const runnerBefore = await runnerHits();

  // the 5 KB bearer is unique to this run, so no other run's failures and this one's share a credential bucket
  const big = `${RUN}${'a'.repeat(5 * 1024 - RUN.length)}`;
  const attempts: Array<[string, Record<string, string>]> = [
    ['no Authorization header', {}],
    ['Basic x', { authorization: 'Basic x' }],
    ['Bearer with nothing after it', { authorization: 'Bearer ' }],
    ['Bearer and 5 KB', { authorization: `Bearer ${big}` }],
  ];
  const answers: Array<[string, Awaited<ReturnType<typeof rawAt>>]> = [];
  for (const [what, headers] of attempts) answers.push([what, await rawAt(address, 'GET', '/api/v1/shell/counts', headers)]);

  await bug('CF-RG-47', {
    symptom: async () => {
      // today every one of them is a 403 TENANT_NOT_RESOLVED (tenant-middleware.ts: "nobody identified" and "no tenant" are one answer)
      for (const [what, res] of answers) expectRefusal(res, 403, NOT_RESOLVED.code, NOT_RESOLVED.message, what);
    },
    fixed: async () => {
      // the contract (packages/contracts/src/errors.ts): AUTH_REQUIRED for no credential, AUTH_INVALID for a malformed or unknown one
      const [none, ...rest] = answers;
      if (none !== undefined) expectRefusal(none[1], NO_CREDENTIAL.status, NO_CREDENTIAL.code, NO_CREDENTIAL.message, none[0]);
      for (const [what, res] of rest) expectNobody(res, what);
    },
  });

  // three of the four carried a credential, and each was counted against this address alone: the fourth
  // (no header) is no attempt to sign in
  expect((await bucketTotal(bucket)) - before, 'failures counted in this test\'s own address bucket').toBe(3);
  expect((await runnerHits()) - runnerBefore, 'and none in the runner\'s own address bucket (see runnerHits)').toBeLessThanOrEqual(0);

  // liveness and readiness need no credential
  const health = await rawAt(address, 'GET', '/healthz');
  expect(health.status).toBe(200);
  expect(health.body).toEqual({ ok: true });
  const ready = await rawAt(address, 'GET', '/readyz');
  expect(ready.status).toBe(200);
  expect((ready.body as { status: string }).status).toBe('ok');
  expect((await bucketTotal(bucket)) - before, 'the probes cost no failure').toBe(3);
});

test('T-SEC-259 · Unknown address as bearer is refused', { tag: ['@bug'] }, async () => {
  const { address, as } = cx();
  const ghost = `nobody-${RUN}@x.example`;
  const aBucket = addressBucket(address);
  const iBucket = identifierBucket(ghost);
  const [aBefore, iBefore, runnerBefore] = [await bucketTotal(aBucket), await bucketTotal(iBucket), await runnerHits()];

  const res = await as(ghost).get('/api/v1/shell/counts');
  await bug('CF-RG-47', {
    symptom: async () => expectRefusal(res, 403, NOT_RESOLVED.code, NOT_RESOLVED.message, 'an address no tenant knows'),
    fixed: async () => expectNobody(res, 'an address no principal holds'),
  });

  expect((await bucketTotal(aBucket)) - aBefore, 'one failure in this test\'s address bucket').toBe(1);
  expect((await bucketTotal(iBucket)) - iBefore, 'and one in the throwaway identity\'s bucket').toBe(1);
  expect((await runnerHits()) - runnerBefore, 'and none in the runner\'s own address bucket (see runnerHits)').toBeLessThanOrEqual(0);
  // no principal came into being for it
  expect(await db.value(`SELECT count(*)::int FROM identity.principals WHERE email = $1`, [ghost])).toBe(0);
});

// T-SEC-260 and T-SEC-261 start the API image with other settings: `c-boot.stack.spec.ts` (project `stack`).

/** Where a connector-key route would sit, in the paths the product's other admin surfaces use. The plan names none. */
interface IssuedKey {
  readonly key: { readonly id: string; readonly prefix: string; readonly label: string; readonly revokedAt: string | null };
  readonly plaintext: string;
}

const KEYS = '/api/v1/settings/connector-keys';

const KEY_ROUTES = ['/api/v1/settings/connector-keys', '/api/v1/settings/connector/keys', '/api/v1/identity/connector-keys', '/api/v1/connector/keys'] as const;

test('T-SEC-287 · Connector surface is not mounted, and nothing can mint a connector key', { tag: ['@bug'] }, async () => {
  const w = await readWorld();
  const { address, as } = cx();
  const bucket = addressBucket(address);
  const before = await bucketTotal(bucket);

  // live: no key, and a key-shaped bearer
  const bare = await rawAt(address, 'GET', '/connector/v1/health');
  const keyed = await rawAt(address, 'GET', '/connector/v1/health', { authorization: 'Bearer cog_conn_0000000000000000000000000000' });
  // live: the administrator asks each place a key-mint route would sit; the staff without manage_users asks the same
  const asAdmin = await Promise.all(KEY_ROUTES.map(async (path) => [path, await as(w.admin).post<IssuedKey>(path, { label: `key-${RUN}` })] as const));
  const mounted = asAdmin.filter(([, res]) => !(res.status === 404 && res.text === '404 Not Found')).map(([path]) => path);
  const proc = userOf(w.tenant, 'proc');
  const keysBefore = (await as(w.admin).get<{ items: Array<{ id: string }> }>(KEYS)).body.items?.length ?? 0;
  const asProc = await Promise.all(mounted.map(async (path) => [path, await as(proc).post(path, { label: `key-${RUN}` })] as const));
  // every key this test minted is revoked on the way out, whatever the branch asserts
  const minted = asAdmin.flatMap(([, res]) => (res.status === 201 && (res.body as Partial<IssuedKey> | null)?.key !== undefined ? [res.body] : []));
  try {
    await bug('RPT-A-3', {
      symptom: async () => {
        expect(bare.status).toBe(404);
        expect(bare.text).toBe('404 Not Found');
        expect(keyed.status).toBe(404);
        expect(keyed.text).toBe('404 Not Found');
        // no place a key could be minted answers: each is the router's own 404
        expect(mounted, 'paths where a connector-key route answers').toEqual([]);
        // the 404s are not failures to sign in
        expect(await bucketTotal(bucket)).toBe(before);
      },
      fixed: async () => {
        // the connector surface is mounted: no key at all is told one is needed (services/finance/src/api/connector.ts)
        expectRefusal(bare, 401, 'AUTH_REQUIRED', 'A connector key is required.', 'the connector surface without a key');
        // a bearer that is not a key issued here is refused as not valid
        expectRefusal(keyed, 401, 'AUTH_INVALID', 'That connector key is not valid.', 'a key-shaped bearer nobody issued');
        // one route mints keys, and it is the settings one
        expect(mounted, 'the paths where a connector-key route answers').toEqual([KEYS]);
        // it sits behind manage_settings: procurement is refused in the words of the guard, and nothing was minted for it
        expect(asProc.map(([path]) => path)).toEqual([KEYS]);
        for (const [path, res] of asProc) expectRefusal(res, 403, 'FORBIDDEN', 'You cannot manage the Tally connector keys.', `POST ${path} without the permission`);
        expect(minted, 'the administrator minted exactly one key').toHaveLength(1);
        const issued = minted[0];
        if (issued === undefined) throw new Error('no key was issued');
        expect(issued.key).toMatchObject({ label: `key-${RUN}`, revokedAt: null });
        expect(typeof issued.plaintext).toBe('string');
        // counted after the administrator's mint and before procurement's attempts: those added none, and the key is listed
        const keys = (await as(w.admin).get<{ items: Array<{ id: string }> }>(KEYS)).body.items;
        expect(keys).toHaveLength(keysBefore);
        expect(keys.map((k) => k.id)).toContain(issued.key.id);
        // the key works, then is revoked, and then it is not valid
        const works = await rawAt(address, 'GET', '/connector/v1/health', { authorization: `Bearer ${issued.plaintext}` });
        expect(works.status, works.text.slice(0, 200)).toBe(200);
        expect(works.body).toMatchObject({ ok: true });
        const revoked = await as(w.admin).del<{ revoked: boolean }>(`${KEYS}/${issued.key.id}`);
        expect(revoked.status, revoked.text.slice(0, 200)).toBe(200);
        expect(revoked.body).toEqual({ revoked: true });
        const after = await rawAt(address, 'GET', '/connector/v1/health', { authorization: `Bearer ${issued.plaintext}` });
        expectRefusal(after, 401, 'AUTH_INVALID', 'That connector key is not valid.', 'the revoked key');
        // and the list shows it revoked, without the secret
        const listed = (await as(w.admin).get<{ items: Array<{ id: string; revokedAt: string | null }> }>(KEYS)).body.items.find((k) => k.id === issued.key.id);
        expect(listed?.revokedAt, 'the key is listed as revoked').not.toBeNull();
        expect(JSON.stringify(listed)).not.toContain(issued.plaintext);
        // procurement cannot revoke one either
        expectRefusal(await as(proc).del(`${KEYS}/${issued.key.id}`), 403, 'FORBIDDEN', 'You cannot revoke a Tally connector key.', 'DELETE without the permission');
        // the trail holds both, with the prefix and never the secret
        const trail = (await auditRows(w.tenant.id)).filter((r) => r.entity_type === 'connector_key' && r.entity_id === issued.key.id);
        expect(trail.map((r) => r.action).sort()).toEqual(['connector_key.issued', 'connector_key.revoked']);
        expect(trail.find((r) => r.action === 'connector_key.issued')?.after).toEqual({ prefix: issued.key.prefix, label: `key-${RUN}` });
        expect(trail.find((r) => r.action === 'connector_key.revoked')?.before).toEqual({ prefix: issued.key.prefix });
        expect(JSON.stringify(trail)).not.toContain(issued.plaintext);
      },
    });
  } finally {
    for (const k of minted) await as(w.admin).del(`${KEYS}/${k.key.id}`);
  }
});
