import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { request, type ApiResponse } from '../support/api';
import { db } from '../support/db';
import { API, ORIGIN, RUN } from '../support/env';
import { bug } from '../support/known-bugs';
import { spentSignInBuckets } from '../support/throttle';
import { PROVISION_WAIT_MS } from '../support/tenants';
import { GREETING, WEB_REFUSED, addressBucket, addressFor, anonContext, bucketHits, closeContexts, expectLanded, expectRefused, signInVia, submitCredential } from '../auth/_helpers';
import { ALT_API_PORT, altApi, type AltApi } from './_helpers-c';
import { RS, SERVER_KEY, expect, hygiene, makePo, makeProject, test, type Obj } from './_helpers-d';

/**
 * T-SEC-288 … 297: rate and body limits. Project `stack`, serial, in the plan's order: the body limit, the pool
 * deadlock, the operator's provisioning budget, the readiness rows (on a throwaway API, `altApi`), the per-identifier
 * lockout and the web lockouts that spend only addresses of their own. The portal and console lockouts, which spend the
 * apps' shared buckets, and the direct-API row are in `d-lockout.last.stack.spec.ts`, which runs after every other
 * stack file.
 *
 * Written to stall the API and deadlock its pool, the point while RPT-C-20 was open. Run since it closed: T-SEC-288 and 289 take
 * the 413 over the socket (2026-11-08, 11 passed, the file alone).
 */

test.describe.configure({ mode: 'serial' });

const OPERATOR = PLATFORM_OPERATOR.email;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const VALIDATION = { code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' } as const;

test('T-SEC-288 · Body limit: a 2 MB JSON body is refused before parsing', { tag: ['@bug'] }, async ({ d }) => {
  const body = JSON.stringify({ vendorId: '00000000-0000-4000-8000-000000000000', lines: [{ description: 'x'.repeat(2 * 1024 * 1024), hsnSac: '6809', quantityWhole: 1, quantityMillionths: 0, unitRate: RS(1), gstRate: 1800 }] });
  expect(body.length, 'a 2 MB, one-line body').toBeGreaterThan(2 * 1024 * 1024);
  const started = Date.now();
  const res = await d.call<Obj>(d.cred('proc'), 'POST', '/api/v1/purchase-orders/price', undefined, { raw: body });
  const took = Date.now() - started;
  await bug('RPT-C-20', {
    symptom: async () => {
      // the whole body was read and parsed: the route's own validation (a description is at most 500 characters) answered
      expect(res.status, res.text.slice(0, 300)).toBe(400);
      expect(res.body).toMatchObject(VALIDATION);
    },
    fixed: async () => {
      expect(res.status, res.text.slice(0, 200)).toBe(413);
      expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large to process.' });
      expect(took, 'refused within a second').toBeLessThan(1_000);
    },
  });
});

test('T-SEC-289 · A 10-million-digit money string from the vendor portal stalls the API for every tenant', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 120_000);
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  const body = JSON.stringify({ purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: '9'.repeat(10_000_000), narrative: 'Running bill 1' });
  let stop = false;
  let worst = 0;
  const poll = (async () => {
    while (!stop) {
      const t = Date.now();
      await fetch(`${API}/healthz`).then((r) => r.text()).catch(() => undefined);
      worst = Math.max(worst, Date.now() - t);
      await sleep(100);
    }
  })();
  const res = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', undefined, { raw: body });
  stop = true;
  await poll;
  await bug('RPT-C-20', {
    symptom: async () => {
      expect(worst, '/healthz stalled while the amount was parsed').toBeGreaterThan(1_000);
      // and once it had read all of it, the route refuses it: until RPT-F-6 it crashed on the value (observed 2026-10-23), and
      // now the order's ceiling meets it first. The stall is what stays open
      expect(res.status, res.text.slice(0, 300)).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
    },
    fixed: async () => {
      expect(res.status, res.text.slice(0, 200)).toBe(413);
      expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large to process.' });
      expect(worst, '/healthz never slower than 200 ms').toBeLessThanOrEqual(200);
    },
  });
});

test('T-SEC-290 · Pool deadlock: an idempotent write takes a second pooled connection while it holds the first', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 240_000);
  // Plan deviation: the plan fires 12 keyed POSTs at the stack's pool of 10. That is a race: ~10 requests must hold
  // their first connection before any takes its second, and on 2026-10-23 all 12 succeeded. The mechanism is shown
  // deterministically instead, on a one-off API (`altApi`) with PG_POOL_MAX=1, so the stack's own API is never touched:
  // the tenant middleware's transaction holds the only connection, and until RPT-D-1 the idempotency claim (`withTenant`
  // again) waited forever for a second one. It is on the request's own transaction now (`services/host/src/idempotency.ts`).
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const post = async (body: Obj, key: string | null, signal: AbortSignal): Promise<{ status: number; text: string } | 'timeout'> =>
    fetch(altUrl('/api/v1/siteops/imprest'), {
      method: 'POST',
      headers: { authorization: `Bearer ${d.cred('site')}`, 'content-type': 'application/json', ...hygiene(d.address), ...(key === null ? {} : { 'idempotency-key': key }) },
      body: JSON.stringify(body),
      signal,
    }).then(
      async (r) => ({ status: r.status, text: await r.text() }),
      (e: unknown) => (signal.aborted ? ('timeout' as const) : Promise.reject(e)),
    );
  const within = async (ms: number, body: Obj, key: string | null): Promise<{ status: number; text: string } | 'timeout'> => {
    const abandon = new AbortController();
    const timer = setTimeout(() => abandon.abort(), ms);
    try {
      return await post(body, key, abandon.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  await withAlt({ PG_POOL_MAX: '1' }, 't290', async (alt) => {
    const outcome = await alt.outcome(90_000);
    expect(outcome.kind, `the API starts with a pool of one: ${outcome.logs.slice(-400)}`).toBe('up');
    // the control: a keyless create takes no claim (ADR-0017), so it is served on the one connection
    const control = await within(10_000, { projectId: project.id, purpose: `${purpose} keyless`, amountRequested: RS(1_000) }, null);
    expect(control === 'timeout' ? 'timeout' : control.status, 'a keyless create is served at pool 1, so only the claim can be at fault').toBe(201);
    // the same create with a key
    const keyedPurpose = `${purpose} keyed`;
    const keyed = await within(10_000, { projectId: project.id, purpose: keyedPurpose, amountRequested: RS(1_001) }, d.key('pool1'));
    const rows = Number(await db.value('SELECT count(*)::int FROM siteops.imprest_requests WHERE tenant_id = $1 AND purpose = $2', [d.tenant.id, keyedPurpose]));
    await bug('RPT-D-1', {
      symptom: async () => {
        // the claim waits for a connection the request itself holds: it never answers, and nothing is written
        expect(keyed, 'the keyed create hangs').toBe('timeout');
        expect(rows).toBe(0);
      },
      fixed: async () => {
        // claimed and stored on the request's own transaction (report row D-1's fix): served on the one connection
        expect(keyed === 'timeout' ? 'timeout' : keyed.status, keyed === 'timeout' ? '' : keyed.text.slice(0, 200)).toBe(201);
        expect(rows, 'one row for the keyed create').toBe(1);
      },
    });
  });
});

test('T-SEC-291 · Operator provisioning mints a working admin for a typed, unverified email', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS + 120_000);
  const slug = `rg-secd-prov-${RUN.slice(-8)}`;
  const adminEmail = `typed.${slug}@regress.example`;
  let created: ApiResponse<Obj> | null = null;
  for (let i = 0; i < 40 && created === null; i += 1) {
    const res = await d.call<Obj>(OPERATOR, 'POST', '/platform/v1/tenants', { slug, legalName: `Typed admin Interiors Private Limited · ${RUN}`, appOrigin: ORIGIN.web, adminEmail, adminExternalId: adminEmail });
    if (res.status === 201) created = res;
    else if (res.status === 409 && /too many provisioning/i.test(res.text)) await sleep(7_000);
    else throw new Error(`provisioning: ${String(res.status)} ${res.text.slice(0, 300)}`);
  }
  if (created === null) throw new Error('provisioning stayed throttled');
  // Plan deviation: the plan types the address in the admin app's Provision form. The form posts exactly this body;
  // the API is the unit under test, and the form is covered by the admin module.
  const event = await db.one('SELECT outcome, tenant_id::text AS tenant_id FROM tenancy.provisioning_events WHERE slug = $1', [slug]);
  expect(event).toMatchObject({ outcome: 'created', tenant_id: created.body['tenantId'] });
  const whoami = await d.call<Obj>(adminEmail, 'GET', '/api/v1/purchase-orders/whoami');
  await bug('RPT-C-10', {
    symptom: async () => {
      expect(whoami.status, 'the typed address signs in at once: it was never verified').toBe(200);
    },
    fixed: async () => {
      expect(whoami.status, whoami.text).toBe(401);
      expect(whoami.body).toMatchObject({ code: 'AUTH_INVALID', message: 'Those credentials are not valid.' });
    },
  });
});

test('T-SEC-292 · Operator provisioning limit: the 11th attempt in a minute is refused', async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 240_000);
  // the budget is per API process and counts every attempt, refused ones included (platform.ts `tooManyAttempts` runs
  // before the body is read), so ten empty bodies spend it without making ten tenants
  await sleep(61_000);
  const answers: ApiResponse<Obj>[] = [];
  for (let i = 0; i < 11; i += 1) answers.push(await d.call<Obj>(OPERATOR, 'POST', '/platform/v1/tenants', {}));
  expect(answers.slice(0, 10).map((r) => r.status), 'the first ten are read and refused as invalid').toEqual(Array.from({ length: 10 }, () => 400));
  expect(answers[10]?.status, answers[10]?.text).toBe(409);
  expect(answers[10]?.body).toMatchObject({ code: 'CONFLICT', message: 'Too many provisioning attempts. Try again shortly.' });
  // let the minute pass, so the tests that provision after this one are not refused
  await sleep(61_000);
});

/** The throwaway API on port 4090, always removed. */
async function withAlt<T>(env: Record<string, string>, label: string, fn: (alt: AltApi) => Promise<T>): Promise<T> {
  const alt = await altApi(env, label);
  try {
    return await fn(alt);
  } finally {
    await alt.stop();
  }
}

const altUrl = (path: string): string => `http://localhost:${String(ALT_API_PORT)}${path}`;

test('T-SEC-293 · Unsafe runtime role: the API keeps serving as a superuser; /readyz only reports it', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 240_000);
  // The postgres superuser of compose's own variables (`docker-compose.yml`: POSTGRES_USER cog), its password from the
  // environment the stack runs with, never printed. It reaches postgres directly, bypassing the pooler.
  const superuser = `postgres://cog:${process.env['E2E_PG_PASSWORD'] ?? 'cog_local_dev'}@postgres:5432/${process.env['E2E_REGRESS_DB'] ?? 'cog_regress'}`;
  await withAlt({ DATABASE_URL: superuser }, 't293', async (alt) => {
    const outcome = await alt.outcome(90_000);
    await bug('RPT-C-29', {
      symptom: async () => {
        expect(outcome.kind, `the API starts and serves: ${outcome.logs.slice(-400)}`).toBe('up');
        const ready = await request<{ status: string; checks: Array<{ name: string; ok: boolean; error?: string }> }>(null, 'GET', altUrl('/readyz'));
        expect(ready.status, 'readyz only reports it').toBe(503);
        expect(ready.body.checks[0]).toMatchObject({ name: 'postgres', ok: false, error: 'connected as cog, expected app_runtime' });
        const counts = await request<Obj>(d.cred('admin'), 'GET', altUrl('/api/v1/shell/counts'), undefined, { headers: hygiene(d.address) });
        expect(counts.status, `every tenant route still answers: ${counts.text.slice(0, 200)}`).toBe(200);
      },
      fixed: async () => {
        // the API refuses to serve a database role that is not the safe runtime role: it logs why and exits with 1 (`from-env.ts`, RPT-C-29)
        expect(outcome.kind, `the API exits: ${outcome.logs.slice(-400)}`).toBe('exited');
        if (outcome.kind !== 'exited') return;
        expect(outcome.code).toBe(1);
        expect(outcome.logs).toContain('refusing to serve: the database role is not the safe runtime role (RPT-C-29)');
      },
    });
  });
});

test('T-SEC-294 · /readyz leaks raw database error text', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 240_000);
  // Plan deviation: a database that refuses at once (port 1 on the container itself), not `nohost`. Inside docker the
  // name lookup for `nohost` outlasts the health check's 2 s timeout, so /readyz reports its own "timed out after"
  // text and the driver never speaks (observed 2026-10-25); a refused connection gets the driver's message at once.
  await withAlt({ DATABASE_URL: 'postgres://x@127.0.0.1:1/x' }, 't294', async (alt) => {
    const outcome = await alt.outcome(90_000);
    expect(outcome.kind, `the API starts with a database it cannot reach: ${outcome.logs.slice(-400)}`).toBe('up');
    const ready = await request<{ status: string; checks: Array<{ ok: boolean; error?: string }> }>(null, 'GET', altUrl('/readyz'), undefined, { headers: hygiene(d.address) });
    expect(ready.status, ready.text.slice(0, 300)).toBe(503);
    await bug('RPT-D-13', {
      symptom: async () => {
        expect(ready.body.checks[0]?.error, 'the answer carries the driver message').toMatch(/ECONNREFUSED 127\.0\.0\.1:1/);
      },
      fixed: async () => {
        expect(ready.text, 'a status code and nothing from the driver').not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
        expect(ready.body.checks.every((c) => c.error === undefined)).toBe(true);
      },
    });
  });
});

test('T-SEC-295 · Sign-in per identifier: the 11th failure for one address in 15 min is refused', { tag: ['@bug'] }, async ({ d }) => {
  const ghost = `ghost-${RUN}-295@x.example`;
  const answers: ApiResponse<Obj>[] = [];
  for (let i = 0; i < 11; i += 1) answers.push(await request<Obj>(ghost, 'GET', '/api/v1/shell/counts', undefined, { headers: hygiene(d.address) }));
  // the eleventh is the limit, and it is right today
  expect(answers[10]?.status, answers[10]?.text).toBe(429);
  expect(answers[10]?.body).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many requests for sign-in. Try again after the time in Retry-After.' });
  expect(Number(answers[10]?.headers.get('retry-after')), 'Retry-After names the wait').toBeGreaterThan(0);
  await bug('CF-RG-47', {
    symptom: async () => {
      expect(answers.slice(0, 10).map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 403));
      expect(answers[0]?.body).toMatchObject({ code: 'TENANT_NOT_RESOLVED' });
    },
    fixed: async () => {
      expect(answers.slice(0, 10).map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 401));
      expect(answers[0]?.body).toMatchObject({ code: 'AUTH_INVALID' });
    },
  });
});

/** The sign-in windows are 900-second blocks: with under 150 s left, wait for the next one. */
async function freshWindow(): Promise<void> {
  const left = 900 - (Math.floor(Date.now() / 1000) % 900);
  if (left < 150) await sleep((left + 2) * 1000);
}

test("T-SEC-296 · Web app: one browser's 50 failed sign-ins do not lock another browser out", async ({ browser, d }) => {
  test.setTimeout(400_000);
  await freshWindow();
  // drawn over the whole 198.18.0.0/15, as the auth module does (`addressFor`), and every bucket must start empty
  const addressA = addressFor(d.testId, 1);
  const addressB = addressFor(d.testId, 2);
  expect(await bucketHits(addressBucket(addressA)), "A's bucket starts empty").toBe(0);
  expect(await bucketHits(addressBucket(addressB)), "B's bucket starts empty").toBe(0);
  try {
    const a = await anonContext(browser, 'web', { forwardedFor: addressA });
    await a.page.goto('/sign-in');
    for (let i = 0; i < 50; i += 1) {
      await submitCredential(a.page, `wrong.${String(i)}.${RUN}-296@lockout.example`);
      await expectRefused(a.page, WEB_REFUSED);
    }
    expect(await bucketHits(addressBucket(addressA)), "A's failures landed in A's own bucket").toBe(50);
    const b = await anonContext(browser, 'web', { forwardedFor: addressB });
    await signInVia(b.page, ORIGIN.web, d.cred('admin'));
    await expectLanded(b.page);
    await expect(b.page).toHaveURL(`${ORIGIN.web}/`);
    await expect(b.page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
    expect(await bucketHits(addressBucket(addressB)), 'B spent nothing').toBe(0);
  } finally {
    await closeContexts();
  }
});

test('T-SEC-297 · Web app: rotating a browser-supplied X-Forwarded-For defeats the per-browser bucket', { tag: ['@bug'] }, async ({ browser, d }) => {
  // two runs of 61 sign-ins through the form: this row's own work, not slack for a failure
  test.setTimeout(900_000);
  await freshWindow();
  // Plan note (rule 11): X-Forwarded-For cannot be varied per client; here it is varied per request by setting the
  // context's header before each sign-in, which is the attack the row names. The web app never draws the throttle's
  // refusal text, so throttling is read from `identity.rate_windows`.
  const attack = async (base: number, header: (rotating: string, fixed: string) => string) => {
    const addresses = Array.from({ length: 60 }, (_, i) => addressFor(d.testId, base + i));
    const fixedAddress = addressFor(d.testId, base + 100);
    for (const a of [...addresses, fixedAddress]) expect(await bucketHits(addressBucket(a)), `${a} starts empty`).toBe(0);
    // buckets already spent in this window by earlier rows (296 spends one on purpose) are not this row's: compare only
    // what this run newly spends
    const spentBefore = new Set((await spentSignInBuckets()).map((b) => b.bucket));
    const { context, page } = await anonContext(browser, 'web', { forwardedFor: addresses[0] ?? '' });
    await page.goto('/sign-in');
    for (const [i, address] of addresses.entries()) {
      await context.setExtraHTTPHeaders({ 'X-Forwarded-For': header(address, fixedAddress) });
      await submitCredential(page, `rotate.${String(base)}.${String(i)}.${RUN}-297@lockout.example`);
      await expectRefused(page, WEB_REFUSED);
    }
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': fixedAddress });
    await submitCredential(page, `rotate.last.${String(base)}.${RUN}-297@lockout.example`);
    // the buckets as the 61 sign-ins left them, read before the probe below, which is itself a failure charged to the
    // last address
    const spent = (await spentSignInBuckets()).filter((b) => !spentBefore.has(b.bucket));
    const rotated = await Promise.all(addresses.map((a) => bucketHits(addressBucket(a))));
    const fixedHits = await bucketHits(addressBucket(fixedAddress));
    // the API's own answer from the last address: refused (429) once its bucket is at the limit
    const probe = await request<Obj>(`ghost-${RUN}-297-${String(base)}@x.example`, 'GET', '/api/v1/shell/counts', undefined, { headers: { 'x-cog-browser-address': fixedAddress, 'x-cog-server-key': SERVER_KEY } });
    return { spent, rotated, fixedHits, probe };
  };
  try {
    // A browser with a proxy in front of the app: the proxy appends what it saw, so one browser is one address however it
    // rotates what it writes.
    const proxied = await attack(10, (rotating, fixed) => `${rotating}, ${fixed}`);
    await bug('RPT-C-8', {
      symptom: async () => {
        expect(proxied.spent, 'no address bucket newly reached its limit').toEqual([]);
      },
      fixed: async () => {
        // counted against the browser's one address, which reached its limit before the 60th
        expect(proxied.spent.length, 'exactly one bucket newly at its limit').toBe(1);
        expect(proxied.fixedHits, 'the address the proxy saw').toBe(50);
        expect(proxied.rotated, 'and nothing against what the browser wrote').toEqual(Array.from({ length: 60 }, () => 0));
        expect(proxied.probe.status, 'refused as rate limited').toBe(429);
      },
    });
    // A browser with no proxy in front of the app, as here: the whole header is what the browser wrote, and nothing tells
    // the app otherwise. What fronts an app is a hosting decision (CF-RG-106, held).
    const bare = await attack(300, (rotating) => rotating);
    await bug('CF-RG-106', {
      symptom: async () => {
        expect(bare.spent, 'no address bucket newly reached its limit').toEqual([]);
        // the probe's session is nobody's, and its address's bucket never filled: answered as nobody (401, since CF-RG-47's fix
        // in ecff95d; 403 before it), never as rate limited (429)
        expect(bare.probe.status, 'and the last address is not refused as rate limited').toBe(401);
        expect(bare.rotated, 'every failure fell in a bucket of its own').toEqual(Array.from({ length: 60 }, () => 1));
      },
      fixed: async () => {
        expect(bare.spent.length, 'exactly one bucket newly at its limit').toBe(1);
        expect(bare.probe.status, 'refused as rate limited').toBe(429);
      },
    });
  } finally {
    await closeContexts();
  }
});
