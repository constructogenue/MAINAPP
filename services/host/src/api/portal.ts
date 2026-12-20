import { auditClientDecision } from './variation-decision-audit.js';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, clientDeliverableReviewInput, clientSelectionDecisionInput, paiseWire } from '@cog/contracts';
import { CTX_TENANT, readPage, tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import {
  findPrincipalOfKind,
  loadPrincipalScope,
  PrincipalNotFound,
  type PrincipalScope,
} from '@cog/identity';
import { currentTenantName, moduleEnabled } from '@cog/tenancy';
import { notify, notifiableStaff } from '@cog/workflow';
import {
  getVendor,
  listBillsForVendor,
  listOrdersForVendor,
  orderLinesForVendor,
  recordAcceptance,
  submitBill,
  vendorOfOrderInScope,
  todayInIndia,
  VendorPortalRefused,
  VendorOrderNotTheirs,
} from '@cog/procurement';
import {
  clientDrawingCount,
  clientProjectSummary,
  listBriefs,
  listDeliverables,
  listSelections,
  reviewDeliverable,
  decideSelection,
  setBriefStatus,
  clientVariations,
  decideChangeOrderAsClient,
  ChangeOrderConflict,
  ChangeOrderError,
  ChangeOrderNotFound,
  ProjectDecisionsClosed,
  projectStateOf,
  takesDecisions,
  toChangeOrderResponse,
} from '@cog/projects';
import { clientSiteProgress } from '@cog/siteops';
import { idempotency } from '../idempotency.js';
import { ClientInvoiceNotFound, getClientInvoice, listClientInvoices, listVendorPayments, receivablesSummary } from '@cog/finance';
import type { ObjectStore } from '@cog/service-kit';
import type { RenderQueue } from '@cog/worker';
import { invoiceDocumentView, latestTaxInvoiceRender, renderTaxInvoice, renderingRefusal } from './tax-invoice-document.js';
import { auditTrail } from './audit-trail.js';

/**
 * The portals: a separate route surface for principals who are not staff.
 *
 * **This is the trust boundary M6 is about, and it is a policy, not a screen.**
 * `identity.principals.kind` has carried `vendor` and `client` since migration
 * `0003`, but nothing narrowed such a principal to its own rows — so a vendor
 * login created before this file existed would have seen everything its tenant
 * sees, including every other vendor's pricing. M6.md: *"A `vendor` principal
 * today would see everything its tenant sees. That is the central piece of work
 * in this milestone and it is a policy problem, not a UI problem."*
 *
 * Three properties, and each is here rather than in an app:
 *
 *   1. **A separate prefix.** `/api/v1/portal/...` is the only surface a
 *      non-staff principal may reach. The internal tree carries `requireStaff`,
 *      so a vendor credential presented to `/api/v1/purchase-orders` is refused
 *      — not filtered, refused.
 *   2. **The subject id comes from the LINK, never from the request.** A vendor
 *      cannot name a vendor id and a client cannot name a project id; both are
 *      read from `identity.principal_links` inside the transaction, under RLS.
 *      A route that took the id from the path would be an access control the
 *      caller supplies the input to.
 *   3. **A principal with no link is scoped to nothing**, and every list is
 *      therefore empty rather than unfiltered. The failure direction of a
 *      missing grant is no data, not all data.
 *
 * Composition, so it lives in the host: the entitlement is `identity`'s, the
 * orders are `procurement`'s, the project and its variations are `projects`',
 * the site progress is `siteops`'. No service may import another. **Host
 * orchestrates and does not compute** — every figure below was produced by the
 * service that owns it, and this file does no arithmetic at all.
 */

const CTX_SCOPE = 'portalScope' as const;

function requestId(c: Context): string {
  return requestIdFor(c);
}

function refuse(c: Context, message: string): Response {
  return c.json(
    { code: 'FORBIDDEN' as const, message, requestId: requestId(c) },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}

function notFound(c: Context): Response {
  return c.json(
    { code: 'NOT_FOUND' as const, message: 'Not here.', requestId: requestId(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

/** A 400 for a page the list cannot honour — the cursor it was given is not one it issued. */
function pageRefused(c: Context, message: string): Response {
  return c.json(
    { code: 'VALIDATION_FAILED' as const, message, requestId: requestId(c) },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/**
 * The internal tree is for staff only.
 *
 * Mounted on `/api/v1` **before** the service routes, so it applies to every
 * one of them including any added later. A vendor or client credential is
 * refused with a reason rather than silently returning an empty list — the two
 * are different situations and only one of them is a misconfiguration.
 *
 * `connector` is refused here too: the connector authenticates on its own
 * prefix with a per-tenant key and has no business on a user route.
 */
/**
 * Put the REAL principal kind on the context (COG-01).
 *
 * `principal-resolver.ts` labels every resolved principal `kind: 'staff'`,
 * whatever it is. It has to: the resolver runs before any tenant exists, and
 * `identity.resolve_principal` deliberately returns two ids and nothing else so
 * that the one unscoped query in the system cannot enumerate anybody. The kind
 * is simply not knowable there.
 *
 * **No authorization decision ever read that label** — `requireStaff` and
 * `requireKind` below both load the true kind from the database, inside the
 * tenant context, which is why this was never an escalation. What it was is an
 * AUDIT LOG THAT MISATTRIBUTES WHO DID SOMETHING: `workflow.audit` recorded
 * `actorKind: 'staff'` for a client's action, and `design-build.ts:267`
 * recorded a client's deliverable review as `reviewerKind: 'internal'`.
 *
 * Latent while the only non-staff principals came from the demo seed. Migration
 * `0080` made it reachable in production, because a tenant admin can now mint a
 * client login from the settings screen.
 *
 * **Corrected here rather than at the resolver**, which would mean widening
 * `resolve_principal` — forbidden by its own comment in migration `0003`, and
 * rightly — or moving where the single `TenantContext` is constructed, which is
 * ADR-0006 blast radius. Both middlewares below already hold the answer, so
 * this costs no extra query: it writes back the context they have just proved.
 */
function correctPrincipalKind(c: Context, scope: PrincipalScope): void {
  const ctx = tenantOf(c);
  if (ctx.principal.kind === scope.kind) return;
  c.set(CTX_TENANT, {
    ...ctx,
    principal: { ...ctx.principal, kind: scope.kind },
  });
}

export function requireStaff(): MiddlewareHandler {
  return async (c, next) => {
    const ctx = tenantOf(c);
    let scope: PrincipalScope;
    try {
      scope = await loadPrincipalScope(txOf(c), ctx.principal.id);
    } catch (error) {
      if (error instanceof PrincipalNotFound) return refuse(c, 'That principal is not here.');
      throw error;
    }
    if (scope.disabled) return refuse(c, 'That account is disabled.');
    if (scope.kind !== 'staff') {
      return refuse(
        c,
        `This is the staff application. A ${scope.kind} account signs in at its own portal.`,
      );
    }
    correctPrincipalKind(c, scope);
    await next();
  };
}

/** Every portal route runs behind this: the kind is checked, the scope is loaded. */
function requireKind(kind: 'vendor' | 'client'): MiddlewareHandler {
  return async (c, next) => {
    const ctx = tenantOf(c);
    let scope: PrincipalScope;
    try {
      scope = await loadPrincipalScope(txOf(c), ctx.principal.id);
    } catch (error) {
      if (error instanceof PrincipalNotFound) return refuse(c, 'That principal is not here.');
      throw error;
    }
    if (scope.disabled) return refuse(c, 'That account is disabled.');
    if (scope.kind !== kind) {
      return refuse(c, `This portal is for ${kind} accounts.`);
    }
    // The audit trail says `client` for a client from here on, not `staff`.
    correctPrincipalKind(c, scope);
    c.set(CTX_SCOPE, scope);
    await next();
  };
}

function scopeOf(c: Context): PrincipalScope {
  const scope: unknown = c.get(CTX_SCOPE);
  if (scope === undefined) {
    // Unreachable through the router: `requireKind` sets it on every route
    // below. Thrown rather than defaulted, because a default here would be a
    // scope nobody granted.
    throw new Error('portal scope was not resolved; requireKind did not run');
  }
  return scope as PrincipalScope;
}

const acceptanceInput = z.object({
  decision: z.enum(['accepted', 'rejected']),
  remarks: z.string().max(2000).optional(),
});

const billInput = z.object({
  purchaseOrderId: z.uuid(),
  billNumber: z.string().trim().min(1).max(64),
  amountClaimed: paiseWire.regex(/^[1-9][0-9]*$/, 'a claim must be a positive amount of paise'),
  periodFrom: z.iso.date().optional(),
  periodTo: z.iso.date().optional(),
  narrative: z.string().max(4000).optional(),
});

const clientDecisionInput = z.object({
  decision: z.enum(['approve', 'reject']),
  signedBy: z.string().min(1).max(200),
  expectedVersion: z.number().int().min(1),
});

export function portalRoutes(options: { readonly renders?: RenderQueue | undefined; readonly storage?: ObjectStore | undefined } = {}): Hono {
  const app = new Hono();

  /**
   * Who is signed in, for the portal's bar and head: identity says which
   * kind and which subjects, procurement names the vendor, projects name the
   * client's projects, tenancy names the firm. Staff are refused — a portal
   * whoami answered to a staff credential would be a staff screen wearing
   * the portal's chrome.
   */
  app.get('/whoami', async (c) => {
    const tx = txOf(c);
    const ctx = tenantOf(c);
    let scope: PrincipalScope;
    try {
      scope = await loadPrincipalScope(tx, ctx.principal.id);
    } catch (error) {
      if (error instanceof PrincipalNotFound) return refuse(c, 'That principal is not here.');
      throw error;
    }
    if (scope.kind !== 'vendor' && scope.kind !== 'client') return refuse(c, 'This is a portal, and that login is not a portal login.');
    const person = await findPrincipalOfKind(tx, scope.kind, scope.principalId);
    const firm = await currentTenantName(tx);
    if (scope.kind === 'vendor') {
      // every firm the login acts for, by name (CF-RG-45): a login linked to two vendors sees both firms' orders and bills,
      // and naming one of them (the lowest id) told it they were all that firm's
      const names: string[] = [];
      for (const vendorId of scope.subjectIds) {
        const vendor = await getVendor(tx, vendorId).catch(() => null);
        if (vendor !== null) names.push(vendor.name);
      }
      names.sort((a, b) => a.localeCompare(b, 'en-IN'));
      const last = names.pop();
      const organisation = last === undefined ? '' : names.length === 0 ? last : `${names.join(', ')} and ${last}`;
      return c.json({
        kind: 'vendor' as const,
        name: person?.displayName ?? person?.email ?? '',
        email: person?.email ?? '',
        organisation,
        firm,
        projects: [],
      });
    }
    const projects = [];
    const clientNames: string[] = [];
    for (const projectId of scope.subjectIds) {
      const project = await clientProjectSummary(tx, projectId);
      if (project !== null) {
        projects.push({ id: project.id, name: project.name });
        clientNames.push(project.clientName);
      }
    }
    // every client the login's projects are for, by name (CF-RG-45), as a vendor login's firms are; a client linked to
    // nothing yet, as anybody just invited is, has no organisation to name
    const clients = [...new Set(clientNames.filter((n) => n !== ''))].sort((a, b) => a.localeCompare(b, 'en-IN'));
    const lastClient = clients.pop();
    return c.json({
      kind: 'client' as const,
      name: person?.displayName ?? person?.email ?? '',
      email: person?.email ?? '',
      organisation: lastClient === undefined ? '' : clients.length === 0 ? lastClient : `${clients.join(', ')} and ${lastClient}`,
      firm,
      projects,
    });
  });

  // ------------------------------------------------------------- vendor ----

  const vendor = new Hono();
  vendor.use('*', requireKind('vendor'));
  vendor.use('*', idempotency());
  // the trail, as on the staff sub-app (`audit-trail.ts`)
  vendor.use('*', auditTrail());

  /**
   * Every order issued to this vendor, and no others.
   *
   * The ids come from the scope. A vendor linked to nothing sees an empty list,
   * which is the correct answer to "show me my orders" when nobody has said
   * which vendor they are.
   */
  vendor.get('/orders', async (c) => {
    const page = readPage(c);
    if ('error' in page) return pageRefused(c, page.error);
    const paged = await listOrdersForVendor(txOf(c), scopeOf(c).subjectIds, page);
    return c.json({
      items: paged.items,
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
      summary: paged.summary,
    });
  });

  vendor.get('/orders/:orderId/lines', async (c) => {
    const orderId = c.req.param('orderId');
    if (!z.uuid().safeParse(orderId).success) return notFound(c);

    const tx = txOf(c);
    for (const vendorId of scopeOf(c).subjectIds) {
      const lines = await orderLinesForVendor(tx, vendorId, orderId);
      if (lines !== null) return c.json({ items: lines });
    }
    // Not "forbidden": a vendor asking about an order that is not theirs learns
    // nothing about whether it exists.
    return notFound(c);
  });

  /** Accept or reject an order. Append-only — a later answer does not overwrite. */
  vendor.post('/orders/:orderId/acceptance', async (c) => {
    const orderId = c.req.param('orderId');
    if (!z.uuid().safeParse(orderId).success) return notFound(c);

    const parsed = acceptanceInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: 'accepted or rejected, and nothing else.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    const scope = scopeOf(c);
    if (scope.subjectIds.length === 0) return refuse(c, 'This account is not linked to a vendor.');
    // the vendor this order was issued to, among the login's links (CF-RG-44)
    const vendorId = await vendorOfOrderInScope(txOf(c), orderId, scope.subjectIds);
    // another vendor's order, another tenant's, or nobody's: the same 404 as reading its lines (CF-RG-41), no oracle
    if (vendorId === null) return notFound(c);

    const recorded = await recordAcceptance(txOf(c), tenantOf(c), {
      vendorId,
      purchaseOrderId: orderId,
      decision: parsed.data.decision,
      ...(parsed.data.remarks === undefined ? {} : { remarks: parsed.data.remarks }),
    });
    // whoever raised the order is told, in the answer's own transaction (CF-PO-07): an answer nobody hears of is the one
    // chased by phone. The answer is the control; a notice that cannot be delivered does not veto it (`notifiableStaff`)
    const [order] = await txOf(c).query<{ number: string; created_by: string }>(
      `SELECT number, created_by FROM procurement.purchase_orders WHERE id = $1`,
      [orderId],
    );
    if (order !== undefined) {
      const vendor = await getVendor(txOf(c), vendorId);
      for (const recipient of await notifiableStaff(txOf(c), [order.created_by])) {
        await notify(txOf(c), tenantOf(c).tenantId, {
          recipientId: recipient,
          actorId: tenantOf(c).principal.id,
          // the vendor's decision on the order: the kind a decision on one is told by
          kind: 'approval_decided',
          summary:
            parsed.data.decision === 'accepted'
              ? `${vendor.name} accepted ${order.number}.`
              : `${vendor.name} rejected ${order.number}${(parsed.data.remarks ?? '').trim() === '' ? '.' : `: ${(parsed.data.remarks ?? '').trim()}`}`,
          entityType: 'purchase_order',
          entityId: orderId,
        });
      }
    }
    return c.json(recorded, 201);
  });

  vendor.get('/bills', async (c) => {
    const page = readPage(c);
    if ('error' in page) return pageRefused(c, page.error);
    const paged = await listBillsForVendor(txOf(c), scopeOf(c).subjectIds, page);
    return c.json({
      items: paged.items,
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
    });
  });

  /**
   * Payments to this vendor: what was paid against which bill, what was
   * deducted and what was withheld. Every row says whether a value behind it is
   * still provisional (ADR-0014, addendum). Narrowed to the vendors this login
   * is linked to, like every vendor read; another vendor's payments are simply
   * not in the list.
   */
  vendor.get('/payments', async (c) => {
    const page = readPage(c);
    if ('error' in page) return pageRefused(c, page.error);
    const paged = await listVendorPayments(txOf(c), page, { vendorIds: scopeOf(c).subjectIds });
    return c.json({
      items: paged.items.map((p) => ({
        id: p.id,
        number: p.number,
        kind: p.kind,
        billNumber: p.billNumber,
        paidOn: p.paidOn,
        reference: p.reference,
        grossAmount: p.grossAmount,
        tdsSection: p.tdsSection,
        tdsRateBp: p.tdsRateBp,
        tdsAmount: p.tdsAmount,
        tdsReason: p.tdsReason,
        retentionWithheld: p.retentionWithheld,
        netPaid: p.netPaid,
        provisional: p.provisional,
      })),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
    });
  });

  /**
   * Submit a running-account bill.
   *
   * The claim is stored exactly as sent. **Nothing derives from it** — no TDS,
   * no netting, no approved amount — because those are CA-01..CA-08 and the
   * rules behind them are unverified. The wire string is passed straight to
   * procurement, which parses it: this file has no `@cog/money` dependency and
   * therefore cannot handle a monetary value even to convert one.
   */
  vendor.post('/bills', async (c) => {
    const parsed = billInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: parsed.error.issues[0]?.message ?? 'That bill was not accepted.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    const vendorIds = scopeOf(c).subjectIds;
    if (vendorIds.length === 0) return refuse(c, 'This account is not linked to a vendor.');
    // the vendor this order was issued to, among the login's links (CF-RG-44)
    const vendorId = await vendorOfOrderInScope(txOf(c), parsed.data.purchaseOrderId, vendorIds);
    // another vendor's order, another tenant's, or nobody's: the same 404 as reading its lines (CF-RG-41), no oracle
    if (vendorId === null) return notFound(c);

    const submitted = await submitBill(txOf(c), tenantOf(c), {
      vendorId,
      purchaseOrderId: parsed.data.purchaseOrderId,
      billNumber: parsed.data.billNumber,
      amountClaimedWire: parsed.data.amountClaimed,
      ...(parsed.data.periodFrom === undefined ? {} : { periodFrom: parsed.data.periodFrom }),
      ...(parsed.data.periodTo === undefined ? {} : { periodTo: parsed.data.periodTo }),
      ...(parsed.data.narrative === undefined ? {} : { narrative: parsed.data.narrative }),
    });
    return c.json(submitted, 201);
  });

  // a path this portal does not have is not here, as any other missing path is: left to fall through, the staff tree met it
  // and told the login "this is the staff application" (CF-RG-84)
  vendor.all('*', (c) => notFound(c));
  app.route('/vendor', vendor);

  // ------------------------------------------------------------- client ----

  const client = new Hono();
  client.use('*', requireKind('client'));
  client.use('*', idempotency());
  client.use('*', auditTrail());

  /**
   * Progress 360: the client's own projects, with what is happening on site.
   *
   * Composition of three services and **no money beyond the contract value the
   * client itself signed**. There is no committed spend, no BOQ cost, no
   * margin, and no billing percentage — the legacy computes the last of those
   * as billed over contract and caps it at 100, so an over-billed project reads
   * as exactly complete.
   */
  /**
   * What the server resolved this caller to be.
   *
   * The internal tree has had one of these since M1 for the same reason: it
   * proves the middleware ran and says what it decided, which is what you want
   * when diagnosing a 403 in an environment nobody can attach a debugger to.
   *
   * It is also the only place COG-01 is observable. `principal-resolver.ts`
   * labels every principal `staff`; `requireKind` corrects that from the
   * database. Without an endpoint that echoes the resolved kind, the correction
   * can only be tested through something that happens to record it — and today
   * no portal route writes an audit row, so there is nothing to look at.
   */
  client.get('/whoami', (c) => {
    const ctx = tenantOf(c);
    return c.json({
      principalId: ctx.principal.id,
      principalKind: ctx.principal.kind,
      requestId: ctx.requestId,
    });
  });

  client.get('/projects', async (c) => {
    const tx = txOf(c);
    const items = [];
    for (const projectId of scopeOf(c).subjectIds) {
      const project = await clientProjectSummary(tx, projectId);
      if (project === null) continue; // a link to a project that is gone grants nothing
      const [drawings, site] = await Promise.all([
        clientDrawingCount(tx, projectId),
        clientSiteProgress(tx, projectId),
      ]);
      items.push({
        ...project,
        drawingsIssued: drawings,
        reportedDays: site.reportedDays,
        lastReportOn: site.lastReportOn,
        measurementsRecorded: site.measurementsRecorded,
      });
    }
    return c.json({ items });
  });

  /**
   * The client's design surface (J-08): the brief as issued to them, the deliverables out for their review and the
   * selections waiting on them, on a project they are linked to, each only while the firm has that workflow on. Before it
   * the portal had none, and every design decision was typed in by staff "as it came in another way".
   */
  client.get('/projects/:projectId/design', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const tx = txOf(c);
    const [briefOn, deliverablesOn, selectionsOn, { state }] = await Promise.all([
      moduleEnabled(tx, 'design_brief'),
      moduleEnabled(tx, 'design_deliverables'),
      moduleEnabled(tx, 'room_selections'),
      projectStateOf(tx, projectId),
    ]);
    // the last version the client was sent, newest first: a draft is the practice's own and is never shown. A sent version
    // the practice has started revising is superseded by that draft, and is still what the client was sent (B8)
    const brief = briefOn ? ((await listBriefs(tx, projectId)).find((b) => b.status !== 'draft') ?? null) : null;
    return c.json({
      decisionsOpen: takesDecisions(state),
      brief:
        brief === null
          ? null
          : {
              id: brief.id,
              version: brief.version,
              status: brief.status as 'issued' | 'acknowledged' | 'superseded',
              engagementType: brief.engagementType,
              scopeSummary: brief.scopeSummary,
              budgetMinPaise: brief.budgetMinPaise,
              budgetMaxPaise: brief.budgetMaxPaise,
              targetStartDate: brief.targetStartDate,
              targetCompletionDate: brief.targetCompletionDate,
              approvalAuthority: brief.approvalAuthority,
              rooms: brief.rooms,
              statements: brief.statements,
              acknowledgedAt: brief.acknowledgedAt,
            },
      deliverables: deliverablesOn
        ? (await listDeliverables(tx, projectId))
            .filter((d) => d.status === 'submitted')
            .map((d) => ({ id: d.id, name: d.name, stage: d.stage, versionLabel: d.versionLabel, fileUrl: d.fileUrl }))
        : [],
      selections: selectionsOn
        ? (await listSelections(tx, projectId))
            .filter((x) => x.status === 'proposed')
            .map((x) => ({ id: x.id, roomLabel: x.roomLabel, itemName: x.itemName, modelSku: x.modelSku, finish: x.finish, decisionDeadline: x.decisionDeadline }))
        : [],
    });
  });

  /**
   * A design decision on a project that no longer takes the client's decisions (handed over, closed, lost): refused before
   * anything is read, in words said to a client, naming no project code (B7). The page draws nothing to decide then.
   */
  async function designDecisionsClosed(c: Context, projectId: string): Promise<Response | null> {
    const { state } = await projectStateOf(txOf(c), projectId);
    if (takesDecisions(state)) return null;
    const why = state === 'handed_over' ? 'This project has been handed over' : `This project is ${state === 'lost' ? 'lost' : 'closed'}`;
    return c.json({ code: 'CONFLICT' as const, message: `${why}, so decisions on its design are no longer taken here.`, requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
  }

  /** The client acknowledges the brief issued to them, in their own name: the acknowledgement is theirs (RPT-D-27). */
  client.post('/projects/:projectId/brief/:briefId/acknowledge', async (c) => {
    const projectId = c.req.param('projectId');
    const briefId = c.req.param('briefId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(briefId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const tx = txOf(c);
    if (!(await moduleEnabled(tx, 'design_brief'))) return notFound(c);
    const closed = await designDecisionsClosed(c, projectId);
    if (closed !== null) return closed;
    // the brief must be on the project the client was just checked against, and one the client was sent
    const [on] = await tx.query<{ status: string }>(`SELECT status FROM projects.client_briefs WHERE id = $1 AND project_id = $2 FOR UPDATE`, [briefId, projectId]);
    if (on === undefined || on.status === 'draft') return notFound(c);
    // a second press, or a page drawn before the practice started revising it: said to the client in their own terms, as the
    // deliverable's and the selection's are, never the practice's ("save a change to create the next one")
    if (on.status === 'acknowledged') return c.json({ code: 'CONFLICT' as const, message: 'You have acknowledged this brief already.', requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
    if (on.status === 'superseded') {
      return c.json(
        { code: 'CONFLICT' as const, message: 'The design team is revising this brief, so there is nothing to acknowledge until they send the next version.', requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    await setBriefStatus(tx, tenantOf(c), briefId, 'acknowledged', 'client');
    return c.json({ ok: true });
  });

  /** The client reviews a deliverable out for review, through the review the practice records (`reviewDeliverable`). */
  client.post('/projects/:projectId/deliverables/:deliverableId/review', async (c) => {
    const projectId = c.req.param('projectId');
    const deliverableId = c.req.param('deliverableId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(deliverableId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const parsed = clientDeliverableReviewInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const long = parsed.error.issues.some((i) => i.path[0] === 'feedback' && i.code === 'too_big');
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: long ? 'Say what to change in 2,000 characters or fewer.' : 'Approve it, or ask for a revision and say what to change.', requestId: requestId(c) },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    const tx = txOf(c);
    if (!(await moduleEnabled(tx, 'design_deliverables'))) return notFound(c);
    const closed = await designDecisionsClosed(c, projectId);
    if (closed !== null) return closed;
    const [on] = await tx.query<{ status: string }>(`SELECT status FROM projects.design_deliverables WHERE id = $1 AND project_id = $2`, [deliverableId, projectId]);
    if (on === undefined) return notFound(c);
    if (on.status !== 'submitted') return c.json({ code: 'CONFLICT' as const, message: 'That drawing is not out for your review now.', requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
    if (parsed.data.decision === 'revision_requested' && (parsed.data.feedback ?? '') === '') {
      return c.json({ code: 'VALIDATION_FAILED' as const, message: 'Say what to change, so the next revision makes it.', requestId: requestId(c) }, HTTP_STATUS.VALIDATION_FAILED as 400);
    }
    await reviewDeliverable(tx, tenantOf(c), deliverableId, { decision: parsed.data.decision, feedback: parsed.data.feedback ?? '', reviewerKind: 'client' });
    return c.json({ ok: true });
  });

  /** The client decides a selection waiting on them, through the decision the practice records (`decideSelection`). */
  client.post('/projects/:projectId/selections/:selectionId/decide', async (c) => {
    const projectId = c.req.param('projectId');
    const selectionId = c.req.param('selectionId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(selectionId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const parsed = clientSelectionDecisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const long = parsed.error.issues.some((i) => i.path[0] === 'note' && i.code === 'too_big');
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: long ? 'Keep the note to 2,000 characters or fewer.' : 'Approve it, or ask for an alternative.', requestId: requestId(c) },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    const tx = txOf(c);
    if (!(await moduleEnabled(tx, 'room_selections'))) return notFound(c);
    const closed = await designDecisionsClosed(c, projectId);
    if (closed !== null) return closed;
    const [on] = await tx.query<{ status: string }>(`SELECT status FROM projects.room_selections WHERE id = $1 AND project_id = $2`, [selectionId, projectId]);
    if (on === undefined) return notFound(c);
    if (on.status !== 'proposed') return c.json({ code: 'CONFLICT' as const, message: 'That selection is not waiting on your decision now.', requestId: requestId(c) }, HTTP_STATUS.CONFLICT as 409);
    await decideSelection(tx, tenantOf(c), selectionId, parsed.data.decision, `Decided by the client in their portal. ${parsed.data.note ?? ''}`.trim());
    return c.json({ ok: true });
  });

  client.get('/projects/:projectId/variations', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const { state } = await projectStateOf(txOf(c), projectId);
    return c.json({
      items: await clientVariations(txOf(c), projectId),
      decisionsOpen: takesDecisions(state),
      handedOver: state === 'handed_over',
    });
  });

  /**
   * Billing for the client's OWN project: its tax invoices, what was received
   * and what is still due. A project this login is not linked to is not found.
   * Each invoice says whether its rate is still provisional (ADR-0014,
   * addendum). Bounded at 200 invoices — a project's running bills.
   */
  client.get('/projects/:projectId/billing', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);
    const tx = txOf(c);
    const invoices = await listClientInvoices(tx, { limit: 200, cursor: null, before: false }, { projectIds: [projectId], docType: 'tax_invoice' });
    const summary = await receivablesSummary(tx, todayInIndia(new Date()), { projectIds: [projectId] });
    return c.json({
      invoices: invoices.items.map((i) => ({
        id: i.id,
        number: i.number,
        invoiceDate: i.invoiceDate,
        expectedOn: i.expectedOn,
        certifiedOn: i.certifiedOn,
        description: i.description,
        taxable: i.taxable,
        cgst: i.cgst,
        sgst: i.sgst,
        igst: i.igst,
        roundOff: i.roundOff,
        total: i.total,
        received: i.received,
        balance: i.balance,
        provisional: i.provisional,
        state: i.state,
      })),
      invoiced: summary.invoiced,
      received: summary.received,
      balance: summary.balance,
    });
  });

  /**
   * One of the client's own tax invoices as a document (O-03): the render the contractor's staff get, for an invoice on a
   * project this login is linked to. Anything else is not found: another project's invoice, another firm's, one that is not
   * there. The client gets the PDF's link and never the render's inputs.
   */
  const ownInvoice = async (c: Context): Promise<Awaited<ReturnType<typeof getClientInvoice>> | null> => {
    const projectId = c.req.param('projectId') ?? '';
    const invoiceId = c.req.param('invoiceId') ?? '';
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(invoiceId).success) return null;
    if (!scopeOf(c).subjectIds.includes(projectId)) return null;
    try {
      const invoice = await getClientInvoice(txOf(c), invoiceId);
      return invoice.projectId === projectId ? invoice : null;
    } catch (error) {
      if (error instanceof ClientInvoiceNotFound) return null;
      throw error;
    }
  };
  client.post('/projects/:projectId/invoices/:invoiceId/document', async (c) => {
    const invoice = await ownInvoice(c);
    if (invoice === null) return notFound(c);
    try {
      const render = await renderTaxInvoice(c, invoice, options.renders);
      return c.json(invoiceDocumentView(render, invoice.number, null, false), render.state === 'rendered' ? 200 : 202);
    } catch (error) {
      const refusal = renderingRefusal(c, error);
      if (refusal !== null) return refusal;
      throw error;
    }
  });
  client.get('/projects/:projectId/invoices/:invoiceId/document', async (c) => {
    const invoice = await ownInvoice(c);
    if (invoice === null) return notFound(c);
    try {
      return c.json(invoiceDocumentView(await latestTaxInvoiceRender(c, invoice.id), invoice.number, options.storage ?? null, false));
    } catch (error) {
      const refusal = renderingRefusal(c, error);
      if (refusal !== null) return refusal;
      throw error;
    }
  });

  /**
   * Sign off a variation.
   *
   * The decision goes to `decideChangeOrder` — projects' own rule — so the
   * client path and the staff path record a decision the same way, once, with
   * the same refusal on a second attempt (CO-04).
   */
  // On the trail, in the decision's own transaction, as a decision recorded by staff is: it raises the contract value.
  client.use('/projects/:projectId/variations/:changeOrderId/decide', auditClientDecision());
  client.post('/projects/:projectId/variations/:changeOrderId/decide', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!z.uuid().safeParse(changeOrderId).success) return notFound(c);
    if (!scopeOf(c).subjectIds.includes(projectId)) return notFound(c);

    const parsed = clientDecisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: 'A decision, a signatory and the version you are deciding on.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    // the change order must be on the project the client was just checked against (report row C-5)
    const decided = await decideChangeOrderAsClient(
      txOf(c),
      projectId,
      changeOrderId,
      parsed.data.decision,
      parsed.data.signedBy,
      parsed.data.expectedVersion,
      // the client signing in the portal records it themselves (RPT-C-28)
      tenantOf(c).principal.id,
    );
    // through the same response as the staff route: money leaves as a digit-only string, and a BigInt cannot be serialised
    // at all, which made this answer 500 and roll back on every call (RPT-F-8)
    return c.json(toChangeOrderResponse(decided));
  });

  // a path this portal does not have is not here, as any other missing path is: left to fall through, the staff tree met it
  // and told the login "this is the staff application" (CF-RG-84)
  client.all('*', (c) => notFound(c));
  app.route('/client', client);
  // and a path under the portal that is neither portal's, as the two above: not the staff tree's "this is the staff
  // application" (CF-RG-84)
  app.all('*', (c) => notFound(c));

  app.onError((error, c) => {
    if (error instanceof VendorPortalRefused) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof ChangeOrderNotFound) return notFound(c);
    if (error instanceof VendorOrderNotTheirs) return notFound(c);
    // already decided, still a draft, or on a closed project: a refusal, not a failure (CF-RG-75, CF-RG-76)
    if (error instanceof ChangeOrderConflict || error instanceof ChangeOrderError || error instanceof ProjectDecisionsClosed) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    throw error;
  });

  return app;
}
