import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { createVendorInput, type TenantContext, type TenantId } from '@cog/contracts';
import { idempotency } from './idempotency.js';
import { limitBody } from './body-limit.js';
import { limitInvitesCreated, recordAddress, requestAddress, type RateLimiter, type RateLimits } from './rate-limit.js';
import type pg from 'pg';
import { createLogger, databaseCheck, liveness, defaultTracer, identify, objectStoreFromEnv, isFault, recordFailure, SpanKind, SpanStatusCode, CTX_TENANT, CTX_TRACE_ID, readiness, systemContext, tenantMiddleware, tenantOf, toErrorResponse, txOf, withTenant, type Logger, type ObjectStore, type PrincipalResolver, type Tracer, requestIdFor, SAFE_MESSAGES } from '@cog/service-kit';
import {
  projectRoutes,
  clientRoutes,
  briefRoutes,
  deliverableRoutes,
  selectionRoutes,
  substitutionRoutes,
  agreementRoutes,
  procurementPlanRoutes,
  joineryRoutes,
  milestoneRoutes,
  handoverRoutes,
  warrantyRoutes,
  timesheetRoutes,
  clientActionRoutes,
  listTradePackages,
  refuseIfReadOnly,
  boqLineQuantities,
  scheduleRoutes,
  recalculateProjectSchedule,
  commandCentreRoutes,
} from '@cog/projects';
import { hrmsRoutes } from '@cog/hrms';
import { acceptInvite, hashInviteToken, identityRoutes, loadEntitlements, loadPrincipalRoles, openSession } from '@cog/identity';
import { siteopsRoutes, dprSyncRoutes } from '@cog/siteops';
import { moduleEnabled, tenancyRoutes, type OptionalModuleKey } from '@cog/tenancy';
import { workflowRoutes, escalationRoutes } from '@cog/workflow';
import { allocateNumber, createVendor, orderedOnBoqLines, purchaseOrderRoutes } from '@cog/procurement';
import { connectorRoutes, type ConnectorAuthenticator, type VoucherQueue } from '@cog/finance';
import { approvalRoutes } from './api/approvals.js';
import { askWhenBoqWaits, askWhenSent, decisionRoutes } from './api/decisions.js';
import { todayRoutes } from './api/today.js';
import { chainRoutes } from './api/chains.js';
import { teamRoutes } from './api/team.js';
import { commentRoutes, historyOfRecord } from './api/comments.js';
import { moduleRoutes, moduleGate, externalDecisionGate } from './api/modules.js';
import { numberSeriesRoutes } from './api/number-series.js';
import { tradePackageRoutes } from './api/trade-packages.js';
import { companyRoutes } from './api/company.js';
import { connectorKeyRoutes } from './api/connector-keys.js';
import { inviteRoleCeiling, peopleRoutes } from './api/people.js';
import { financeRoutes, ocrBillRoutes } from '@cog/finance';
import { moneyRoutes } from './api/money.js';
import { shellRoutes } from './api/shell.js';
import { vendorDeclarationRoutes } from './api/vendor-declarations.js';
import { portalRoutes, requireStaff } from './api/portal.js';
import { inviteRoutes } from './api/invite.js';
import { platformRoutes } from './api/platform.js';
import { purchaseOrderDocumentRoutes } from './api/purchase-order-document.js';
import { taxInvoiceDocumentRoutes } from './api/tax-invoice-document.js';
import { requireAction } from './api/require-action.js';
import { authorize } from './api/authorize.js';
import { auditTrail } from './api/audit-trail.js';
import { exportRoutes } from './api/exports.js';
import { openApiText } from './api/openapi.js';
import { isVaultRecord, letGoStagedUploadOnRefusal, stampFiledProject } from './api/document-project.js';
import { sessionRoutes } from './api/session.js';
import { auditAgreementSigned } from './api/agreement-signed-audit.js';
import { tellWhenSentBack } from './api/order-sent-back.js';
import { auditClientDecision } from './api/variation-decision-audit.js';
import { clientDecisionEvidenceRoutes, keepDecidedVariationRecords, requireClientDecisionEvidence } from './api/client-decision-evidence.js';
import { staffAssignee } from './api/task-assignee.js';
import { roleChangeGuard } from './api/role-change-guard.js';
import type { ExportQueue, RenderQueue } from '@cog/worker';
import { recordLabels } from './api/record-labels.js';
import { peopleNamed } from './api/people-named.js';

/**
 * The composition root.
 *
 * The one place permitted to import every service — `apps` may not, and no
 * service may import another. `services/host` is deliberately absent from the
 * `SERVICES` array in `eslint.config.mjs`, and that absence is the mechanism.
 *
 * Building the app is separated from starting the server so a test can drive
 * the real router — with the real middleware — rather than a hand-assembled
 * imitation of it. That distinction matters: a test-only `setTenant` helper
 * proves the wrapper works and proves nothing about the wiring, and the wiring
 * is what somebody gets wrong by mounting a route one line above the middleware.
 */

/**
 * Prefixes that sit behind the tenant middleware.
 *
 * Exported so the route audit can check against it rather than re-deriving it
 * from the same wiring it exists to verify.
 */
export const TENANT_SCOPED_PREFIXES = ['/api/v1'] as const;

export interface AppOptions {
  readonly pool: pg.Pool;
  readonly resolver: PrincipalResolver;
  readonly logger?: Logger;
  /**
   * Whether the database role the pool connects as is known to be safe (RPT-C-29; `from-env.ts` `guardRuntimeRole`). Every
   * tenant route answers 503 until it says `safe`: a superuser or BYPASSRLS role would switch every tenant policy off. Absent
   * (a test that builds the app on a role it made itself) means nothing is gated.
   */
  readonly runtimeRole?: RuntimeRoleGate;
  /**
   * Whether statutory outputs computed from provisional rows are produced as
   * drafts (ADR-0014, addendums). Only `'draft'` produces them; absent refuses
   * them with `PROVISIONAL_OUTPUT_REFUSED`. Read from `STATUTORY_OUTPUTS` once,
   * in `index.ts`, and passed here — so a process nobody configured refuses,
   * and a test states which world it is in rather than inheriting one.
   */
  readonly statutoryOutputs?: 'draft';
  /**
   * The back office. Absent means `/platform/v1` is not mounted at all, which
   * is the correct state for a deployment that does not serve it — an
   * unmounted route cannot be misconfigured.
   */
  readonly platform?: {
    readonly verify: (request: Request) => Promise<{ externalId: string } | null>;
    /** Provisioning attempts per minute, per process. Default 10, floor 1. */
    readonly provisionAttemptLimit?: number | undefined;
  };
  /** Where a vendor's and a client's invitation link should open. Absent, the firm's own origin. */
  readonly portalOrigins?: { readonly vendor?: string | undefined; readonly client?: string | undefined };
  /**
   * Issuing and ending the sessions browsers hold (RPT-B-2). Absent means
   * `/session/v1` is not mounted.
   */
  readonly sessions?: {
    readonly verify: (request: Request) => Promise<{ externalId: string } | null>;
  };
  /**
   * Invitation redemption. Absent means `/invite/v1` is not mounted, the same
   * shape as `platform` — a deployment that does not redeem invitations should
   * not carry the one route that runs before a principal exists.
   */
  readonly invite?: {
    readonly verify: (request: Request) => Promise<{ externalId: string } | null>;
  };
  /**
   * Where document bytes live. Absent is storage with no settings: every
   * upload and download is refused naming what is missing, and nothing falls
   * back to anywhere.
   */
  readonly storage?: ObjectStore;
  /**
   * Where a document render's job goes (pg-boss, `@cog/worker`). Absent: a
   * render asked for is refused with 503, naming why, and nothing is queued.
   */
  readonly renders?: RenderQueue;
  /** Where a tenant export's job goes (later-list item 12). Absent: refused with 503. */
  readonly exports?: ExportQueue;
  /**
   * Where spans go (`tracingFromEnv`). Absent is OpenTelemetry's no-op: spans
   * are made and dropped, which is also what an unset
   * `OTEL_EXPORTER_OTLP_ENDPOINT` gives.
   */
  readonly tracer?: Tracer;
  /**
   * The rate limits besides sign-in and the API per tenant, which the resolver
   * counts (`createPrincipalResolver`): invitations sent and accepted, per
   * tenant, and the client address the sign-in buckets are keyed on. Absent,
   * none of these is counted.
   */
  readonly rateLimit?: {
    readonly limiter: RateLimiter;
    readonly limits: RateLimits;
    /** `TRUST_PROXY=on`: the address is the last `X-Forwarded-For` hop. */
    readonly trustProxy: boolean;
    /**
     * `WEB_SERVER_KEY`: the apps' server credential. A request carrying it
     * may name the browser it speaks for (`rate-limit.ts`, §12 row 29).
     */
    readonly serverKey?: string | undefined;
  };
  readonly connector?: {
    readonly auth: ConnectorAuthenticator;
    readonly queue: VoucherQueue;
    readonly minConnectorVersion: string;
    readonly leaseSeconds: number;
  };
}

/** Each design-build prefix and the tenant's optional workflow it answers to (`modules` route). */
const OPTIONAL_WORKFLOW_GATES: ReadonlyArray<readonly [string, OptionalModuleKey]> = [
  ['brief', 'design_brief'],
  ['deliverables', 'design_deliverables'],
  ['selections', 'room_selections'],
  ['substitutions', 'room_selections'],
  ['agreement', 'commercial_agreement'],
  ['procurement-plan', 'procurement_plan'],
  ['joinery', 'joinery_packages'],
  ['milestones', 'delivery_milestones'],
  ['handover', 'handover'],
  ['warranty', 'warranty'],
  ['timesheets', 'design_timesheets'],
  ['client-actions', 'client_actions'],
];

/**
 * What the role check at start knows (RPT-C-29, `guardRuntimeRole` in `from-env.ts`): its answer so far, and the ask in flight,
 * which settles (whatever it found) when that ask has answered.
 */
export interface RuntimeRoleGate {
  state(): 'safe' | 'unsafe' | 'unknown';
  settled(): Promise<void>;
}

/**
 * Nothing tenant-scoped is served on a role not known to be safe (RPT-C-29). A request that arrives while the check is still
 * asking waits for its answer, up to `waitMs`: a process started for a request (a cold start) would otherwise refuse the very
 * request that started it, on a safe role. Still unknown after that (the database not reachable), or found unsafe (the
 * process is on its way out): 503, saying why. Health and readiness are outside this, and say why too.
 */
export function runtimeRoleGate(gate: RuntimeRoleGate, waitMs = 15_000): MiddlewareHandler {
  return async (c, next) => {
    if (gate.state() === 'unknown') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([gate.settled(), new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
      clearTimeout(timer);
    }
    if (gate.state() === 'safe') return next();
    return c.json(
      { code: 'DEPENDENCY_UNAVAILABLE', message: 'The API is not serving yet: its database connection has not been confirmed safe.', requestId: requestIdFor(c) },
      503,
    );
  };
}

export function createApp(options: AppOptions): Hono {
  const logger = options.logger ?? createLogger();
  const app = new Hono();

  // One server span per request, around everything (later-list item 9). Named
  // by the route's pattern, never its path: a path carries ids and, somewhere,
  // something worse. Who asked — tenant, principal, request — is added once the
  // tenant middleware has resolved it. A failure is recorded on the span here
  // and logged once, by `onError` below, with this span's trace id.
  const tracer = options.tracer ?? defaultTracer('cog-api');
  app.use('*', async (c, next) => {
    const span = tracer.startSpan(c.req.method, { kind: SpanKind.SERVER, attributes: { 'http.request.method': c.req.method } });
    c.set(CTX_TRACE_ID as never, span.spanContext().traceId as never);
    try {
      await next();
    } finally {
      const route = c.req.routePath;
      span.updateName(`${c.req.method} ${route}`);
      span.setAttribute('http.route', route);
      span.setAttribute('http.response.status_code', c.res.status);
      const who = c.get(CTX_TENANT as never) as { tenantId: string; principal: { id: string }; requestId: string } | undefined;
      if (who !== undefined) identify(span, { tenantId: who.tenantId, principalId: who.principal.id, requestId: who.requestId });
      // a refusal is not a failure, and an error span for one buries those that are (RPT-C-21)
      if (c.error !== undefined && isFault(c.res.status, c.error)) recordFailure(span, c.error);
      else if (c.res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    }
  });

  // --- tenantless, and each for a stated reason ------------------------

  // Liveness. Touches no dependency: a probe that checks Postgres restarts
  // every container when Postgres blips, turning a recoverable hiccup into an
  // outage.
  // **Nothing this server answers may be cached, anywhere, by anything.**
  //
  // Every route below `/healthz` returns one tenant's data, resolved from the
  // caller's credential — so two people hitting the same URL must get different
  // bodies, and a cache that does not know that will hand one of them the
  // other's. Absent a header a shared cache is entitled to store an
  // authenticated response heuristically, which is why "we send no
  // `Cache-Control`" is not the same as "nothing is cached".
  //
  // The repaired legacy reached the same conclusion from the other end and
  // fixed one case — its handover records that "private attachment responses
  // are no longer publicly cacheable". A per-route header is a rule somebody
  // has to remember on the nineteenth route, so this is set once, for every
  // response, and a route that genuinely wants to be cached will have to
  // override it and say why.
  //
  // Two more on every answer. `nosniff`, so a JSON body is never sniffed into
  // something a browser would run. HSTS only when the request came over HTTPS
  // (the scheme a TLS-terminating proxy forwards, or the URL's own): over plain
  // HTTP a browser ignores it, and on localhost it would pin every port to TLS.
  // Neither reads NODE_ENV, which review mode sets to development.
  //
  // No CORS headers are sent, on purpose: no browser origin may read this API.
  // The four apps call it from their servers (`API_URL`), never from a page.
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('Vary', 'Authorization');
    c.header('X-Content-Type-Options', 'nosniff');
    const scheme = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() ?? new URL(c.req.url).protocol.replace(':', '');
    if (scheme === 'https') c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  });

  // No body past 1 MiB is parsed (RPT-C-20, `body-limit.ts`). Next's 1 MB server-action limit covers only the app's own hop; a
  // direct call had none, and ten million digits of a money string stalled the API for every tenant while they were parsed. A
  // file goes to storage by a presigned URL and never through here, and money a caller sends is at most twenty digits
  // (`paiseInput`). A screen sends one form's worth. What the limit alone bounds is what a contract leaves open: a takeoff
  // sheet's 2,000 items and their geometry (no screen saves one yet), a recce's measurements and services.
  app.use('*', limitBody());

  app.get('/healthz', (c) => c.json(liveness()));

  // Readiness. Checks dependencies AND that the runtime role is neither a
  // superuser nor BYPASSRLS — the condition under which every policy is inert.
  app.get('/readyz', async (c) => {
    // why a check failed is logged, not answered: the probe takes no credential (RPT-D-13)
    const report = await readiness([databaseCheck(options.pool)], 2000, (name, err) => logger.warn({ err, check: name }, 'a readiness check failed'));
    return c.json(report, report.status === 'ok' ? 200 : 503);
  });

  // The API's specification (RPT-E-7), built from `API_ROUTES` at the first request. PUBLIC, on purpose: it is the contract
  // every caller already compiles against and holds no tenant's data, so a client generator or a security scanner can read it
  // without a credential. Both paths are named in `TENANTLESS_ROUTES`; the second sits under `/api/v1` for the people who look
  // there, and is registered here, ahead of the `/api/v1` sub-app, so the tenant middleware never sees it.
  app.get('/openapi.json', (c) => c.body(openApiText(), 200, { 'content-type': 'application/json; charset=utf-8' }));
  app.get('/api/v1/openapi.json', (c) => c.body(openApiText(), 200, { 'content-type': 'application/json; charset=utf-8' }));

  // The connector resolves its tenant from a per-tenant bearer key inside its
  // own handlers, not from a user principal. A third case, named rather than
  // exempted. It reads and settles a tenant's vouchers, so it is behind the role gate as the tenant routes are (RPT-C-29),
  // and its key is refused for an organisation that is not active (RPT-C-19, `connectorFromEnv`).
  if (options.connector !== undefined) {
    if (options.runtimeRole !== undefined) app.use('/connector/v1/*', runtimeRoleGate(options.runtimeRole));
    app.route('/connector/v1', connectorRoutes({ ...options.connector, logger }));
  }

  // Redeeming an invitation, before the redeemer has a principal to resolve.
  //
  // Deliberately NOT under `/api/v1`: that prefix is `TENANT_SCOPED_PREFIXES`,
  // so a route mounted there counts as protected by the audit whether or not it
  // sits behind the middleware. A tenantless route on a tenantless prefix has
  // to be allowlisted by name, which is the check working rather than being
  // satisfied.
  // The same sign-in limits as a tenant's and the console's.
  const signIn =
    options.rateLimit === undefined
      ? undefined
      : {
          limiter: options.rateLimit.limiter,
          limits: options.rateLimit.limits,
          addressOf: (request: Request) => requestAddress.get(request) ?? null,
        };

  if (options.sessions !== undefined) {
    app.use('/session/v1/*', recordAddress(options.rateLimit?.trustProxy ?? false, options.rateLimit?.serverKey));
    app.route(
      '/session/v1',
      sessionRoutes({ pool: options.pool, verify: options.sessions.verify, signIn, addressOf: (request) => requestAddress.get(request) ?? null }),
    );
  }

  if (options.invite !== undefined) {
    // the client's address, for the trail the redemption writes
    app.use('/invite/v1/*', recordAddress(options.rateLimit?.trustProxy ?? false, options.rateLimit?.serverKey));
    app.route(
      '/invite/v1',
      inviteRoutes({
        pool: options.pool,
        verify: options.invite.verify,
        addressOf: (request) => requestAddress.get(request) ?? null,
        ...(options.rateLimit === undefined
          ? {}
          : { acceptLimit: { limiter: options.rateLimit.limiter, limit: options.rateLimit.limits.invitesAcceptedPerTenant } }),
      }),
    );
  }

  const DUMMY_SALT = '00000000000000000000000000000000';
  const DUMMY_HASH = scryptSync('dummy-password-for-timing-equalization', DUMMY_SALT, 64);
  const hashPassword = (password: string): string => {
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(password, salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
  };
  const verifyPassword = (password: string, storedHash: string | null): boolean => {
    if (storedHash === null || storedHash === '') {
      // Equalize timing when no password is set or user does not exist.
      scryptSync(password, DUMMY_SALT, 64);
      void DUMMY_HASH;
      return false;
    }
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) {
      scryptSync(password, DUMMY_SALT, 64);
      return false;
    }
    const expected = Buffer.from(parts[2], 'hex');
    const actual = scryptSync(password, parts[1], expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  };

  // Self-serve password-based invite acceptance: no shared AUTH_TEST_KEY / credential required.
  // The invite token proves identity for the email recorded on the invitation row.
  app.post('/invite/v1/accept-password', async (c) => {
    const requestId = requestIdFor(c);
    const addr = requestAddress.get(c.req.raw) ?? 'unknown';
    if (options.rateLimit !== undefined) {
      const addrVerdict = await options.rateLimit.limiter.hit(
        `pw-invite:addr:${createHmac('sha256', 'cog-pw-rl').update(addr).digest('hex').slice(0, 32)}`,
        options.rateLimit.limits.signInPerAddress,
      );
      if (!addrVerdict.allowed) {
        c.header('Retry-After', String(addrVerdict.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED' as const, message: 'Too many attempts. Please wait and try again.', requestId },
          429,
        );
      }
    }
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      token: z.string().min(10).max(512),
      password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: parsed.error.issues[0]?.message ?? 'Invalid invitation request.', requestId },
        400,
      );
    }

    const tokenHash = hashInviteToken(parsed.data.token);
    const { rows } = await options.pool.query<{ tenant_id: string; invite_id: string }>(
      'SELECT * FROM identity.tenant_for_invite($1)',
      [tokenHash],
    );
    const found = rows[0];
    if (found === undefined) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: 'That invitation link is invalid or expired. Ask for a new one.', requestId },
        400,
      );
    }

    const passwordHash = hashPassword(parsed.data.password);

    const accepted = await withTenant(
      options.pool,
      systemContext(found.tenant_id as TenantId, requestId),
      async (tx) => {
        const [inv] = await tx.query<{ email: string; display_name: string | null }>(
          'SELECT email, display_name FROM identity.invites WHERE id = $1 LIMIT 1',
          [found.invite_id],
        );
        if (inv === undefined) return null;
        const email = inv.email.trim().toLowerCase();
        const res = await acceptInvite(tx, {
          tenantId: found.tenant_id,
          inviteId: found.invite_id,
          externalId: email,
          verifiedAddress: email,
        });
        if (!res.ok) return null;
        await tx.query('SELECT identity.set_principal_password($1, $2, $3)', [
          found.tenant_id,
          res.principal.principalId,
          passwordHash,
        ]);
        return { kind: res.principal.kind, email: res.principal.email, externalId: email };
      },
    );

    if (accepted === null) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: 'That invitation link has already been used or expired. Ask for a new one.', requestId },
        400,
      );
    }

    const poolDb = {
      async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]> {
        const r = await options.pool.query<R>(sql, params === undefined ? [] : [...params]);
        return r.rows;
      },
    };
    const issued = await openSession(poolDb, accepted.externalId);
    return c.json(
      { token: issued.token, expiresAt: issued.expiresAt, kind: accepted.kind, email: accepted.email },
      201,
    );
  });

  // Email + Password sign-in (works for every user who set a password).
  // Rate-limited per identifier and per address, with timing-equalized verification.
  app.post('/session/v1/password', async (c) => {
    const requestId = requestIdFor(c);
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      email: z.string().email().max(254),
      password: z.string().min(1).max(128),
    });
    const parsed = schema.safeParse(body);
    const invalid = (): Response =>
      c.json({ code: 'AUTH_INVALID' as const, message: 'Invalid email or password.', requestId }, 401);
    if (!parsed.success) return invalid();

    const email = parsed.data.email.trim().toLowerCase();
    const addr = requestAddress.get(c.req.raw) ?? 'unknown';
    const idBucket = `pw-login:id:${createHmac('sha256', 'cog-pw-rl').update(email).digest('hex').slice(0, 32)}`;
    const addrBucket = `pw-login:addr:${createHmac('sha256', 'cog-pw-rl').update(addr).digest('hex').slice(0, 32)}`;

    if (options.rateLimit !== undefined) {
      const verdicts = await options.rateLimit.limiter.peekMany([
        { bucket: idBucket, limit: options.rateLimit.limits.signInPerIdentifier },
        { bucket: addrBucket, limit: options.rateLimit.limits.signInPerAddress },
      ]);
      const blocked = verdicts.find((v) => !v.allowed);
      if (blocked !== undefined) {
        c.header('Retry-After', String(blocked.retryAfterSeconds));
        return c.json(
          { code: 'RATE_LIMITED' as const, message: 'Too many failed sign-in attempts. Please wait and try again.', requestId },
          429,
        );
      }
    }

    const { rows } = await options.pool.query<{
      tenant_id: string;
      principal_id: string;
      external_id: string;
      password_hash: string;
      disabled: boolean;
    }>('SELECT * FROM identity.resolve_password_principal($1)', [email]);
    const row = rows[0];
    const ok = verifyPassword(parsed.data.password, row === undefined || row.disabled ? null : row.password_hash);
    if (!ok || row === undefined || row.disabled) {
      if (options.rateLimit !== undefined) {
        await Promise.all([
          options.rateLimit.limiter.hit(idBucket, options.rateLimit.limits.signInPerIdentifier),
          options.rateLimit.limiter.hit(addrBucket, options.rateLimit.limits.signInPerAddress),
        ]);
      }
      return invalid();
    }

    const poolDb = {
      async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]> {
        const r = await options.pool.query<R>(sql, params === undefined ? [] : [...params]);
        return r.rows;
      },
    };
    const issued = await openSession(poolDb, row.external_id);
    return c.json({ token: issued.token, expiresAt: issued.expiresAt }, 201);
  });

  // Self-serve vendor onboarding redemption under `/invite/v1` (verified by HMAC token).
  app.post('/invite/v1/vendor-onboarding', async (c) => {
    const body = await c.req.json().catch(() => null);
    const schema = createVendorInput.extend({ token: z.string().min(1) });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION', message: parsed.error.issues[0]?.message ?? 'Invalid vendor details.' } }, 400);
    }
    const parts = parsed.data.token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return c.json({ error: { code: 'INVALID_TOKEN', message: 'This onboarding link is not valid.' } }, 403);
    }
    const secret = process.env['AUTH_SECRET'] ?? process.env['SERVICE_TOKEN'];
    if (!secret) {
      return c.json({ error: { code: 'MISCONFIGURED', message: 'Vendor onboarding is not configured.' } }, 503);
    }
    const expectedSig = createHmac('sha256', secret).update(parts[0]).digest('base64url');
    const a = Buffer.from(parts[1]);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return c.json({ error: { code: 'INVALID_TOKEN', message: 'This onboarding link is not valid.' } }, 403);
    }
    let payload: { tenantId?: string; exp?: number };
    try {
      payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { tenantId?: string; exp?: number };
    } catch {
      return c.json({ error: { code: 'INVALID_TOKEN', message: 'This onboarding link is not valid.' } }, 403);
    }
    if (!payload.tenantId || !z.uuid().safeParse(payload.tenantId).success || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
      return c.json({ error: { code: 'EXPIRED_TOKEN', message: 'This onboarding link has expired. Ask the team for a fresh one.' } }, 403);
    }
    const tenantId = payload.tenantId as TenantId;
    const tenantCtx = systemContext(tenantId, requestIdFor(c));
    const { token: _token, ...vendorInput } = parsed.data;
    const created = await withTenant(options.pool, tenantCtx, async (tx) =>
      createVendor(tx, tenantCtx, vendorInput),
    );
    return c.json({ id: created.id, code: created.code, name: created.name }, 201);
  });

  // The back office, outside every tenant. A platform principal belongs to no
  // tenant, so no context is set — and because none is set, every tenant-scoped
  // policy denies this connection by construction.
  if (options.platform !== undefined) {
    // It sets one organisation at a time for its reads (an export, a principal by email), relying on the policies as the
    // tenant routes do: behind the role gate too (RPT-C-29)
    if (options.runtimeRole !== undefined) app.use('/platform/v1/*', runtimeRoleGate(options.runtimeRole));
    // The client address, for the same sign-in buckets as a tenant's (CF-RG-02).
    app.use('/platform/v1/*', recordAddress(options.rateLimit?.trustProxy ?? false, options.rateLimit?.serverKey));
    app.route(
      '/platform/v1',
      platformRoutes({
        pool: options.pool,
        logger,
        verify: options.platform.verify,
        signIn,
        exports: options.exports,
        storage: options.storage ?? objectStoreFromEnv({}),
        ...(options.platform.provisionAttemptLimit === undefined
          ? {}
          : { provisionAttemptLimit: options.platform.provisionAttemptLimit }),
      }),
    );
  }

  // --- everything else is tenant-scoped --------------------------------

  const api = new Hono();
  // Nothing tenant-scoped is served on a role not known to be safe (RPT-C-29): before the check has answered, or after it
  // found the role unsafe (the process is then on its way out); the connector's and the platform's surfaces are gated the
  // same way above. Health and readiness are outside, and say why.
  if (options.runtimeRole !== undefined) api.use('*', runtimeRoleGate(options.runtimeRole));
  // The client address, for the resolver's sign-in buckets: the middleware
  // below hands it the request and nothing else.
  api.use('*', recordAddress(options.rateLimit?.trustProxy ?? false, options.rateLimit?.serverKey));
  api.use('*', tenantMiddleware({ pool: options.pool, resolver: options.resolver, logger, addressOf: (request) => requestAddress.get(request) ?? null }));
  // An organisation that is not active (suspended or closed) is refused on every tenant and portal route, staff and portal
  // logins alike, before any handler can read or write (RPT-C-19). Asked inside the request's own transaction, where the
  // tenant is set and the row's policy lets it be read: the bootstrap lookup, which runs with no tenant, cannot.
  api.use('*', async (c, next) => {
    const [tenant] = await txOf(c).query<{ status: string }>('SELECT status FROM tenancy.tenants WHERE id = tenancy.current_tenant_id()');
    if (tenant !== undefined && tenant.status !== 'active') {
      return c.json({ code: 'TENANT_INACTIVE', message: SAFE_MESSAGES.TENANT_INACTIVE, requestId: requestIdFor(c) }, 403);
    }
    return next();
  });
  // THE PORTALS ARE MOUNTED FIRST, AND ON THEIR OWN SUB-APP.
  //
  // `/api/v1/portal/...` is the only surface a non-staff principal may reach.
  // It carries its own guard — `requireKind` — which loads the principal's
  // entitlement inside the transaction and narrows every read to the vendor or
  // project it names.
  api.route('/portal', portalRoutes({ renders: options.renders, storage: options.storage ?? objectStoreFromEnv({}) }));

  // Authenticated self-service password status & update (strictly scoped to the signed-in caller).
  // Lets an admin signed in via AUTH_TEST_KEY/SSO set a password without any default/hardcoded password,
  // and requires `currentPassword` whenever a password is already set.
  api.get('/auth/password', async (c) => {
    const ctx = tenantOf(c);
    const [row] = await txOf(c).query<{ has_password: boolean }>(
      'SELECT (password_hash IS NOT NULL) AS has_password FROM identity.principals WHERE id = $1 LIMIT 1',
      [ctx.principal.id],
    );
    return c.json({ hasPassword: row?.has_password === true });
  });

  api.post('/auth/password', async (c) => {
    const ctx = tenantOf(c);
    const requestId = requestIdFor(c);
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      currentPassword: z.string().max(128).optional(),
      newPassword: z.string().min(8, 'Password must be at least 8 characters.').max(128),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: parsed.error.issues[0]?.message ?? 'Invalid password request.', requestId },
        400,
      );
    }

    const [row] = await txOf(c).query<{ password_hash: string | null }>(
      'SELECT password_hash FROM identity.principals WHERE id = $1 LIMIT 1',
      [ctx.principal.id],
    );
    if (row === undefined) {
      return c.json({ code: 'AUTH_INVALID' as const, message: 'Account not found.', requestId }, 404);
    }
    if (row.password_hash !== null) {
      if (!parsed.data.currentPassword || !verifyPassword(parsed.data.currentPassword, row.password_hash)) {
        return c.json({ code: 'AUTH_INVALID' as const, message: 'Current password is incorrect.', requestId }, 401);
      }
    }

    const nextHash = hashPassword(parsed.data.newPassword);
    await txOf(c).query('SELECT identity.set_principal_password($1, $2, $3)', [
      ctx.tenantId,
      ctx.principal.id,
      nextHash,
    ]);
    return c.json({ ok: true });
  });

  // EVERYTHING ELSE IS STAFF ONLY, and the guard is on the sub-app rather than
  // on `api`, so it cannot also apply to the portal above — and so a service
  // route added later is behind it by construction rather than by remembering.
  //
  // A vendor credential presented here is REFUSED, not filtered to nothing:
  // "you are not staff" and "you have no data" are different situations, and
  // only one of them is a misconfiguration worth telling somebody about.
  const internal = new Hono();
  internal.use('*', requireStaff());
  // Two settings writes that live in services with no settings guard of their
  // own: registering or retiring a stock location (procurement) and recording a
  // tax rate (finance). Every other company-settings write answers to
  // `manage_settings` (chains.ts, number-series.ts, trade-packages.ts,
  // company.ts); these answered
  // to any staff login, one holding no role included (CF-RG-04). Mounted before
  // the routes, so a refused write never reaches the service.
  internal.use('/purchase-orders/stock/locations', requireAction('manage_settings', 'register a stock location'));
  internal.use('/purchase-orders/stock/locations/*', requireAction('manage_settings', 'retire a stock location'));
  internal.use('/finance/tax-rates', requireAction('manage_settings', 'record a tax rate'));
  // the Tally connector's keys: who may issue or revoke one may also see them (RPT-A-3)
  internal.use('/settings/connector-keys', requireAction('manage_settings', 'manage the Tally connector keys'));
  internal.use('/settings/connector-keys/*', requireAction('manage_settings', 'manage the Tally connector keys'));
  // The vault's two writes answer to `upload_document`, as the screen does
  // (§12 row 28). Before the routes, so a write the grant does not cover never
  // reaches workflow — nor storage.
  internal.use('/workflow/documents/uploads', requireAction('upload_document', 'upload documents'));
  internal.use('/workflow/documents', requireAction('upload_document', 'upload documents'));
  // around every check a registration meets after that grant, so whichever refuses it, its staged upload goes (RPT-C-31).
  // After the grant, not before it: a caller who may not upload is refused with storage untouched, and cannot have an
  // upload let go by naming its key.
  internal.use('/workflow/documents', letGoStagedUploadOnRefusal(options.storage ?? objectStoreFromEnv({})));
  // EVERY STAFF ROUTE ANSWERS TO ITS GRANT (RPT-B-1, N-01): the module the role must reach and the power it must hold,
  // from `route-grants.ts`, before any handler below runs. Registered ahead of every route on this sub-app, so a route
  // added later is behind it by construction; the route-grants test fails on one with no grant, and the middleware
  // refuses it meanwhile. The `requireAction` mounts above keep their own sentences, which their tests pin.
  // THE TENANT'S OPTIONAL WORKFLOWS, before `authorize`: one switched off answers 404 to everyone, so a role without
  // the grant cannot tell a workflow that is off from one it may not use (a 403 would confirm it exists). Each
  // prefix of the design-build sub-app below, and the tenant switch it answers to.
  for (const [prefix, key] of OPTIONAL_WORKFLOW_GATES) internal.use(`/design-build/${prefix}/*`, moduleGate(key));
  // signing sets what the contract is worth: on the trail, in the signing's own transaction
  internal.use('/design-build/agreement/projects/:projectId/status', auditAgreementSigned());
  internal.use('*', authorize());
  // ADR-0017: the creates the contracts mark `idempotent`, keyed by
  // `Idempotency-Key`. Behind the guards, here and on each portal's sub-app, so
  // a stored answer goes only to a caller still allowed the route: in front of
  // them, a disabled login's replay was answered from the cache (CF-RG-46).
  internal.use('*', idempotency());
  // THE TRAIL (RPT-E-3): every write on this sub-app, by the table in `audit-trail.ts`, after the handler and in its
  // transaction. Behind the guards and the idempotency check, so a refused or replayed request writes nothing.
  internal.use('*', auditTrail());
  // a document's project, decided from the record it is filed on, for workflow to stamp (O-08, 0105)
  internal.use('/workflow/documents', stampFiledProject());
  // **The composition root answering a question procurement cannot.**
  //
  // `trade_code` on a rate-contract item or a purchase-order line is a soft
  // reference to `projects.trade_packages.code` — no foreign key, because the
  // two schemas belong to two services whose migrations must stay independent.
  // Nothing checked it until this line existed, so a typo produced no contract
  // match and the deviation list reported it as "measured against nothing"
  // rather than as a mistake.
  //
  // procurement declares the port; only here can it be satisfied, because this
  // is the one module permitted to import both services. The boundary is
  // intact in both directions: procurement still imports no other service, and
  // `resolveContractForLine` still reads only procurement's own tables.
  // an edit that sends an order back tells whoever it concerned, in the edit's own transaction (RPT-D-4)
  internal.use('/purchase-orders/:id', tellWhenSentBack());
  internal.use('/purchase-orders/bills/:billId/acknowledge', askWhenSent('payment_request', (c) => c.req.param('billId') ?? ''));
  internal.route(
    '/purchase-orders',
    purchaseOrderRoutes({
      knownCodes: async (tx) =>
        new Set((await listTradePackages(tx)).map((pkg) => pkg.code.toUpperCase())),
      // an order raised by hand on a project no longer worked is refused, as one from its BOQ is (CF-PRJ-09)
      projectOpen: refuseIfReadOnly,
      // an edit of an order raised from the BOQ cannot take a line past its quantity (RPT-D-15)
      boq: { quantitiesOf: boqLineQuantities },
      paidOf: async (tx, orderIds) => {
        if (orderIds.length === 0) return new Map();
        const rows = await tx.query<{ purchase_order_id: string; paid: string }>(
          `SELECT purchase_order_id, SUM(amt)::text AS paid
             FROM (
               SELECT purchase_order_id, gross_amount AS amt
                 FROM finance.vendor_payments
                WHERE purchase_order_id = ANY($1::uuid[])
               UNION ALL
               SELECT purchase_order_id, requested_amount AS amt
                 FROM finance.payment_requests
                WHERE purchase_order_id = ANY($1::uuid[])
                  AND stage = 'remitted'
             ) combined
            GROUP BY purchase_order_id`,
          [orderIds],
        );
        return new Map(rows.map((r) => [r.purchase_order_id, r.paid]));
      },
    }),
  );
  // a client's approval recorded by staff names its evidence, judged before anything is written; then the audit row
  // for the decision, in the decision's own transaction (RPT-C-28)
  internal.use('/projects/:projectId/change-orders/:changeOrderId/decide', requireClientDecisionEvidence());
  internal.use('/projects/:projectId/change-orders/:changeOrderId/decide', auditClientDecision());
  // a request that enters a configured chain tells whoever it lands on, in its own transaction (J-12)
  internal.use('/projects/:projectId/change-orders/:changeOrderId/submit', askWhenSent('change_order', (c) => c.req.param('changeOrderId') ?? ''));
  internal.use('/projects/:projectId/boq', askWhenBoqWaits());
  internal.use('/projects/:projectId/boq/:itemId', askWhenBoqWaits());
  // the move to handed over is the handover while the tenant has Handover on (RPT-D-22)
  // and the BOQ read says what each line has on order, which procurement holds (J-04)
  internal.route('/projects', commandCentreRoutes());
  internal.route('/projects', scheduleRoutes());
  internal.route(
    '/projects',
    projectRoutes({
      handoverOn: (tx) => moduleEnabled(tx, 'handover'),
      orderedOf: (tx, ids) => orderedOnBoqLines(tx, ids, null),
      allocateNumber: async (tx, ctx, kind) => (await allocateNumber(tx, ctx, kind)).number,
    }),
  );
  internal.route(
    '/clients',
    clientRoutes({
      allocateCustomerNumber: async (tx, ctx) => (await allocateNumber(tx, ctx, 'customer')).number,
    }),
  );
  // a task is assigned to a staff login, checked here because workflow may not read identity (CF-NEW-04)
  // an approval history is read for a record this tenant has (CF-RG-43)
  internal.use('/workflow/history/:entityType/:entityId', historyOfRecord());
  internal.use('/workflow/tasks', staffAssignee());
  internal.use('/workflow/tasks/:taskId', staffAssignee());
  // a decided variation's documents are its record, kept (RPT-C-28): judged here, workflow may not read projects
  internal.use('/workflow/documents/:documentId', keepDecidedVariationRecords());
  // what is raised on a project no longer worked is refused by the projects service's own rule (RPT-D-20)
  internal.route(
    '/workflow',
    workflowRoutes({ storage: options.storage ?? objectStoreFromEnv({}), projectOpen: refuseIfReadOnly, recordLabels, peopleNamed, isRecord: isVaultRecord }),
  );
  internal.route('/workflow', escalationRoutes());
  // An order's PDF: procurement's order, tenancy's words, the worker's render
  // and queue (later-list item 13).
  internal.route('/', purchaseOrderDocumentRoutes({ queue: options.renders, storage: options.storage ?? objectStoreFromEnv({}), logger }));
  internal.route('/', taxInvoiceDocumentRoutes({ queue: options.renders, storage: options.storage ?? objectStoreFromEnv({}) }));
  internal.use('/siteops/imprest', askWhenSent('site_imprest', async (c) => ((await c.res.clone().json()) as { id: string }).id));
  internal.route('/siteops', siteopsRoutes({ projectOpen: refuseIfReadOnly }));
  internal.route('/siteops', dprSyncRoutes({ onScheduleSync: (tx, pid) => recalculateProjectSchedule(tx as never, pid) }));
  // a list taken away as a file, on the trail (RPT-E-3)
  internal.route('/', exportRoutes());
  if (options.rateLimit !== undefined) {
    internal.use('/identity/invites', limitInvitesCreated(options.rateLimit.limiter, options.rateLimit.limits.invitesCreatedPerTenant));
  }
  // who may widen a role (the payment-power ceiling) and the trail of every role change, refused ones too (RPT-C-7)
  // one mount: Hono's `/identity/roles/*` also matches `/identity/roles`, and a second would audit twice
  internal.use('/identity/roles/*', roleChangeGuard());
  internal.use('/identity/invites', inviteRoleCeiling());
  internal.route('/identity', identityRoutes(options.portalOrigins === undefined ? {} : { portalOrigins: options.portalOrigins }));
  internal.route('/tenancy', tenancyRoutes());
  internal.route('/finance', financeRoutes());
  internal.route('/finance', ocrBillRoutes());
  internal.route(
    '/hrms',
    hrmsRoutes({
      canReadPayroll: async (c) => {
        const tx = txOf(c);
        const roles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
        const { modules, actions } = await loadEntitlements(tx, roles);
        return modules.includes('payments') && actions.includes('approve_payment');
      },
    }),
  );
  // Composition: the approval engine is workflow's, the aggregate is
  // procurement's, and only the host may import both (M1/D5).
  internal.route('/', approvalRoutes());
  // and the other chains: a variation's review, a payment, an imprest's sanction, a BOQ (J-12)
  internal.route('/', decisionRoutes());
  // Today's hero and stats: four services, one screen. Composition again.
  internal.route('/', todayRoutes());
  internal.route('/', shellRoutes());
  internal.route('/', chainRoutes());
  internal.route('/', teamRoutes());
  internal.route('/', commentRoutes());
  internal.route('/', moduleRoutes());
  internal.route('/', numberSeriesRoutes());
  internal.route('/', tradePackageRoutes());
  internal.route('/', companyRoutes());
  internal.route('/', connectorKeyRoutes());
  internal.route('/', peopleRoutes());
  // Paying vendors: procurement's bill, tenancy's answers, finance's rules.
  internal.route('/', moneyRoutes({ draftStatutoryOutputs: options.statutoryOutputs === 'draft' }));
  // A transporter's declaration: procurement's record, workflow's evidence.
  internal.route('/', vendorDeclarationRoutes());
  // A variation's evidence: projects' variation, workflow's documents (RPT-C-28).
  internal.route('/', clientDecisionEvidenceRoutes());
  // ── the eleven design-build workflows —
  //
  // **Each one is behind its own gate, and every gate defaults to OFF.**
  // A tenant that has not switched a module on gets 404 from all of its
  // routes — not 403, because a module nobody enabled has no permission
  // question to answer and a 403 would confirm the feature exists.
  //
  // The gate is applied HERE rather than inside each handler, for the same
  // reason `requireStaff` is on the sub-app: a route added later is behind
  // it by construction instead of by somebody remembering. It is also the
  // only place it CAN be applied — whether a module is on lives in
  // `services/tenancy`, and `services/projects` may not read it (M1/D5).
  const designBuild = new Hono();
  designBuild.route('/brief', briefRoutes());
  designBuild.route('/deliverables', deliverableRoutes());
  designBuild.route('/selections', selectionRoutes());
  // Deciding a substitution is part of the selections module: it changes a
  // selection's price. Gated on the same key, mounted apart so a
  // substitution id cannot be paired with the wrong selection id.
  designBuild.route('/substitutions', substitutionRoutes());
  designBuild.route('/agreement', agreementRoutes());
  designBuild.route('/procurement-plan', procurementPlanRoutes());
  designBuild.route('/joinery', joineryRoutes());
  designBuild.route('/milestones', milestoneRoutes());
  designBuild.route('/handover', handoverRoutes());
  designBuild.route('/warranty', warrantyRoutes());
  designBuild.route('/timesheets', timesheetRoutes());
  // Recording a decision here APPLIES it in whichever module owns the
  // subject, so that module has to be on too. Gating the prefix is not
  // enough when the write lands somewhere the prefix does not name.
  designBuild.use('/client-actions/*', externalDecisionGate());
  designBuild.route('/client-actions', clientActionRoutes());
  internal.route('/design-build', designBuild);

  api.route('/', internal);

  app.route('/api/v1', api);

  app.onError((error, c) => {
    // The request id the tenant middleware gave this request, when it got that far.
    const who = c.get(CTX_TENANT as never) as { requestId: string } | undefined;
    const requestId = who?.requestId ?? requestIdFor(c);
    const traceId = c.get(CTX_TRACE_ID as never) as string | undefined;
    // logged once, here, with the span's trace id; the span records it in the middleware above
    const { status, body } = toErrorResponse(error, requestId, traceId === undefined ? logger : logger.child({ traceId }));
    return c.json(body, status as 500);
  });

  return app;
}
