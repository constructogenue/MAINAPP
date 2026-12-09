import { db, sqlFixture, orderVersion } from '../support/db';
import { RUN } from '../support/env';
import { POOL_ROLES, PROVISION_WAIT_MS, type Role } from '../support/tenants';
import { bug, isOpen } from '../support/known-bugs';
import { OPERATOR, authz, countWhere, expect, expectDeciderCanDecide, grantsOf, makePo, poChainRoles, poDecider, setHash, test, type Obj, type Sec } from './_helpers-a';

/**
 * T-SEC-129 … T-SEC-135: invite redemption, the four platform-operator routes, the route audit's neighbour
 * (the purchase-order chain), all at the API (plan 70, section (a)). The operator routes run against this
 * worker's `platform` tenant (the plan's `rg-sec-platform`): the operator may change its role model, plan and
 * export, and nothing else in the suite looks at it.
 */

const principalRows = async (sec: Sec, email: string): Promise<{ count: number; roles: string }> => {
  const rows = await db.many('SELECT roles::text AS roles FROM identity.principals WHERE tenant_id = $1 AND (external_id = $2 OR email = $2)', [sec.tenant.id, email]);
  return { count: rows.length, roles: rows.map((r) => String(r['roles'])).join(';') };
};

// 129 -------------------------------------------------------------------------
// Plan steps 1 and 2: the invited address redeems its own invite; the zero-role login, then a different verified identity,
// each redeem a fresh token minted for somebody else.
test('T-SEC-129 · POST /invite/v1/accept: only the invited address redeems an invite; a different identity holding the token is refused', { tag: ['@bug'] }, async ({ sec }) => {
  const mint = async (email: string): Promise<string> => {
    const invited = await sec.must<{ url: string }>('admin', 'POST', '/api/v1/identity/invites', { email, kind: 'staff', roles: ['sales'], displayName: 'Invited salesperson' }, 201, 'invite');
    const token = new URL(invited.url).searchParams.get('invite');
    if (token === null) throw new Error(`the invite URL carries no token: ${invited.url}`);
    return token;
  };
  const address = (tag: string): string => `${tag}.${sec.code('a', 20).toLowerCase()}@regress.example`;
  // 1) the invited address redeems its own invite
  const invitee = address('invitee');
  const accepted = await sec.call(invitee, 'POST', '/invite/v1/accept', { token: await mint(invitee) });
  expect(accepted.status, accepted.text).toBe(201);
  const created = await principalRows(sec, invitee);
  expect(created.count, 'one principal was created for the invited address').toBe(1);
  expect(created.roles).toBe('{sales}');

  // 2a) the zero-role login (an existing, verified identity of this tenant) redeems a fresh token minted for another address.
  //     Plan deviation: the plan says 403. services/host/src/api/invite.ts:51-58 answers ONE 400 VALIDATION_FAILED for every reason
  //     (deliberately, so a caller cannot tell why), so that is asserted, and asserted in both states: this is not RPT-C-1's symptom.
  //     The login already holds a principal, so it cannot become a second one (an identity-conflict refusal); the token is untouched.
  const REFUSED_WORDS = 'That invitation cannot be used. Ask for a new one.';
  const zeroLogin = sec.cred('zero');
  const zeroNamed = address('named-zero');
  const zeroToken = await mint(zeroNamed);
  const zeroBefore = await principalRows(sec, zeroLogin);
  const zeroRes = await sec.call(zeroLogin, 'POST', '/invite/v1/accept', { token: zeroToken });
  expect(zeroRes.status, `the zero-role login redeeming ${zeroNamed}'s token: ${zeroRes.text}`).toBe(400);
  expect((zeroRes.body as Obj)['code']).toBe('VALIDATION_FAILED');
  expect((zeroRes.body as Obj)['message']).toBe(REFUSED_WORDS);
  expect((await principalRows(sec, zeroNamed)).count, 'no principal for the address the zero-role login was not invited as').toBe(0);
  expect(await principalRows(sec, zeroLogin), "the zero-role login's own principal and roles are as they were").toEqual(zeroBefore);
  const pending = await db.value('SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1 AND email = $2 AND accepted_at IS NULL', [sec.tenant.id, zeroNamed]);
  expect(Number(pending), 'the invite was not consumed by the refused redemption').toBe(1);
  const rightful = await sec.call(zeroNamed, 'POST', '/invite/v1/accept', { token: zeroToken });
  expect(rightful.status, `the invited address redeeming the same token afterwards: ${rightful.text}`).toBe(201);
  expect((await principalRows(sec, zeroNamed)).count, 'and the principal is made for the invited address').toBe(1);

  // 2b) a different verified identity holding a fresh token
  const thief = address('other');
  const otherNamed = address('named-other');
  const otherRes = await sec.call(thief, 'POST', '/invite/v1/accept', { token: await mint(otherNamed) });
  const forOtherNamed = await principalRows(sec, otherNamed);
  const forThief = await principalRows(sec, thief);
  await bug('RPT-C-1', {
    symptom: async () => {
      // a verified identity holding the token redeems it: the principal is made, with the invite's roles, for the identity that was not invited
      expect(otherRes.status, `${thief} redeeming ${otherNamed}'s token: ${otherRes.text}`).toBe(201);
      expect(forThief, 'a principal for the identity that was not invited').toEqual({ count: 1, roles: '{sales}' });
      // (the principal carries the invite's address as its email and the redeeming identity as its login: one row, found by either)
      expect(forOtherNamed, 'it is the principal of the address the token was minted for').toEqual(forThief);
    },
    fixed: async () => {
      // the same deliberate 400, in the same words (invite.ts:51-58); the plan's 403 is not what the endpoint is built to say
      expect(otherRes.status, otherRes.text).toBe(400);
      expect((otherRes.body as Obj)['code']).toBe('VALIDATION_FAILED');
      expect((otherRes.body as Obj)['message']).toBe(REFUSED_WORDS);
      expect(forThief.count, 'no principal for the identity that was not invited').toBe(0);
      expect(forOtherNamed.count, 'nor for the address the token was minted for').toBe(0);
    },
  });
});

/** A slug of its own for each attempt: `sec.code()` cuts its counter off at six characters, so every call used to send the same one. */
let slugs = 0;
const slugOf = (sec: Sec): string => {
  slugs += 1;
  return `rg-sec-prov-${RUN.slice(-8)}-${sec.testId.slice(-3)}-${String(slugs)}`;
};

const tenantsWith = async (slug: string): Promise<string> => String(await db.value('SELECT count(*)::int FROM tenancy.tenants WHERE slug = $1', [slug]));
const eventsFor = async (slug: string): Promise<string> =>
  String(await db.value(`SELECT count(*)::int FROM tenancy.provisioning_events t WHERE position($1 in to_jsonb(t)::text) > 0`, [slug]));

/** The platform routes refuse a tenant's own person in these words (`services/host/src/api/platform.ts`). */
const PLATFORM_ONLY = 'This is the platform console.';

// 130 -------------------------------------------------------------------------
// Plan deviation (none in what is asserted): the platform allows ten provisioning attempts a minute, shared by every worker and
// every module's tenants, and answers 409 past that. The calls wait it out, as provisionTenant does, and the test gets that wait
// on top of its timeout.
test('T-SEC-130 · POST /platform/v1/tenants: only the platform operator provisions; a tenant administrator, director and zero-role are refused', async ({ secPlatform: sec }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS);
  await authz(sec, {
    refused: [['tenant admin', sec.cred('admin')], ['tenant director', sec.cred('director')], 'zero'],
    prepare: async () => {
      // a slug of its own for each attempt, and the before/after counts are that attempt's: a refused call that provisioned would add a tenant and its events
      const slug = slugOf(sec);
      const adminEmail = `admin.${slug}@regress.example`;
      return {
        method: 'POST',
        path: '/platform/v1/tenants',
        body: { slug, legalName: `${slug} Interiors Private Limited`, appOrigin: 'http://localhost:3000', adminEmail, adminExternalId: adminEmail },
        as: OPERATOR,
        status: 201,
        refusal: PLATFORM_ONLY,
        waitOutThrottle: true,
        watch: async () => `${await tenantsWith(slug)}|${await eventsFor(slug)}`,
        verify: async () => {
          expect(await tenantsWith(slug), `the tenant ${slug} was provisioned, once`).toBe('1');
        },
      };
    },
  });
});

// 131 -------------------------------------------------------------------------
// The restore adds the default roles a tenant lacks. No route deletes a role (retiring keeps its row), so before each attempt a default
// role no login holds is removed with `sqlFixture` (app_runtime holds DELETE on identity.role_catalog and role_grants,
// 0024_role_catalog_and_grants.sql): the allowed restore brings it back with its grants, a refused one must not.
test('T-SEC-131 · POST /platform/v1/tenants/:tenantId/role-model: only the platform operator restores a role model; a tenant administrator, director and zero-role are refused', async ({ secPlatform: sec }) => {
  const UNUSED = 'designer';
  const restore = (): Promise<unknown> => sec.call(OPERATOR, 'POST', `/platform/v1/tenants/${sec.tenant.id}/role-model`);
  const catalog = async (): Promise<string> =>
    `${await setHash(sec, 'identity.role_catalog', 'tenant_id', sec.tenant.id)}|${await setHash(sec, 'identity.role_grants', 'tenant_id', sec.tenant.id)}`;
  const held = async (): Promise<{ role: string; grants: string }> => ({
    role: await countWhere(sec, 'identity.role_catalog', 'role_key', UNUSED),
    grants: await countWhere(sec, 'identity.role_grants', 'role_key', UNUSED),
  });
  try {
    await restore();
    const whole = await held();
    expect(whole.role, `${UNUSED} is a default role of this tenant`).toBe('1');
    // the designer's defaults (packages/contracts/src/authz.ts): nine modules by its job (N-06) and `upload_document`
    expect(whole.grants, `${UNUSED} holds its default grants`).toBe('10');
    await authz(sec, {
      refused: [['tenant admin', sec.cred('admin')], ['tenant director', sec.cred('director')], 'zero'],
      prepare: async () => {
        await sqlFixture(
          `remove the unused default role ${UNUSED}: no route deletes a role, and the restore needs something to bring back`,
          sec.tenant.id,
          'WITH g AS (DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2) DELETE FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2',
          [UNUSED],
        );
        expect(await held(), `${UNUSED} is gone before the attempt`).toEqual({ role: '0', grants: '0' });
        return {
          method: 'POST',
          path: `/platform/v1/tenants/${sec.tenant.id}/role-model`,
          as: OPERATOR,
          status: 200,
          refusal: PLATFORM_ONLY,
          watch: catalog,
          check: (res) => {
            expect(res.body['tenantId']).toBe(sec.tenant.id);
            expect(res.body['roles'], 'ten roles after the restore').toBe(10);
            expect(res.body['chains']).toBe(5);
          },
          verify: async () => {
            expect(await held(), `the restore brought ${UNUSED} back, with its grants`).toEqual(whole);
          },
        };
      },
    });
  } finally {
    // leave the tenant whole whatever happened above
    await restore();
  }
});

// 132 -------------------------------------------------------------------------
test('T-SEC-132 · PUT /platform/v1/tenants/:tenantId/plan: only the platform operator sets a plan; a tenant administrator, director and zero-role are refused', async ({ secPlatform: sec }) => {
  await authz(sec, {
    refused: [['tenant admin', sec.cred('admin')], ['tenant director', sec.cred('director')], 'zero'],
    prepare: async () => {
      const plan = sec.code('plan', 30);
      return {
        method: 'PUT',
        path: `/platform/v1/tenants/${sec.tenant.id}/plan`,
        body: { plan },
        as: OPERATOR,
        status: 200,
        refusal: PLATFORM_ONLY,
        // the plan column alone: the directory row also holds last_active_at, which moves on GET /me/entitlements (services/identity/src/api/routes.ts:272), at most every 5 minutes (0090_operator_directory_facts.sql:123); no test here calls it, but a hash of the whole row would then change for a reason that is not the route's
        watch: async () => String(await db.value("SELECT coalesce(plan, 'none') FROM tenancy.tenant_directory WHERE tenant_id = $1", [sec.tenant.id])),
        after: plan,
      };
    },
  });
});

// 133 -------------------------------------------------------------------------
test('T-SEC-133 · POST /platform/v1/tenants/:tenantId/exports: only the platform operator requests an export; a tenant administrator, director and zero-role are refused', async ({ secPlatform: sec }) => {
  await authz(sec, {
    refused: [['tenant admin', sec.cred('admin')], ['tenant director', sec.cred('director')], 'zero'],
    prepare: async () => ({
      method: 'POST',
      path: `/platform/v1/tenants/${sec.tenant.id}/exports`,
      as: OPERATOR,
      status: 202,
      refusal: PLATFORM_ONLY,
      watch: () => countWhere(sec, 'jobs.tenant_exports', 'tenant_id', sec.tenant.id),
    }),
  });
});

// 134 is in a-route-audit.api.spec.ts

// 135 -------------------------------------------------------------------------
test('T-SEC-135 · POST /purchase-orders/:id/approve consults the chain, not approve_po: a director without the stage role is refused, finance approves', async ({ sec }) => {
  const po = await makePo(sec, { state: 'pending' });
  const history = (): Promise<string> => countWhere(sec, 'workflow.approval_history', 'entity_id', po.id);
  expect(await history(), 'a pending order has no decision yet').toBe('0');
  // 1) a role that holds approve_po and that no stage of the chain names: the director, whose order's stage is finance's.
  //    CF-RG-101: once it is closed the chain may name another role (the director among them), so the refused caller is
  //    any role the grants and the chain still make one; if there is none, this fails naming why.
  const chain = await poChainRoles(sec);
  let outsider: Role | undefined;
  for (const r of ['director', ...POOL_ROLES] as const) {
    if (!chain.includes(r) && (await grantsOf(sec, r)).actions.includes('approve_po')) {
      outsider = r;
      break;
    }
  }
  if (outsider === undefined) throw new Error(`no role holds approve_po outside the purchase-order chain (${chain.join(', ')}): this row's refused caller cannot be made`);
  if (isOpen('CF-RG-101')) expect(outsider, 'the director holds approve_po and the chain names finance').toBe('director');
  const refused = await sec.call(sec.cred(outsider), 'POST', `/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(refused.status, refused.text).toBe(403);
  expect((refused.body as Obj)['code']).toBe('FORBIDDEN');
  expect((refused.body as Obj)['message'], 'refused for the role, not the requester (the order was raised by procurement)').toBe('approval refused: not-entitled');
  expect(await history(), `the ${outsider}'s refusal leaves approval_history empty`).toBe('0');
  // 2) the role the chain names approves: finance while CF-RG-101 is open (`poDecider`)
  expectDeciderCanDecide();
  const decider = await poDecider(sec);
  const decided = await sec.call(sec.cred(decider), 'POST', `/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(decided.status, decided.text).toBe(200);
  expect(await history(), `${decider} wrote exactly one decision`).toBe('1');
  expect(String(await db.value('SELECT state FROM procurement.purchase_orders WHERE id = $1', [po.id]))).toBe('approved');
});
