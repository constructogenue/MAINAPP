import type { TenantTx } from '@cog/service-kit';
import { projectOfRecord, type ProjectRecordKind } from '@cog/projects';
import { projectOfProcurementRecord, type ProcurementRecordKind } from '@cog/procurement';
import { findVendorPayment, projectOfFinanceRecord, type FinanceRecordKind } from '@cog/finance';
import { projectOfSiteopsRecord, type SiteopsRecordKind } from '@cog/siteops';
import { projectOfWorkflowRecord, type WorkflowRecordKind } from '@cog/workflow';

/**
 * HOW EVERY STAFF ROUTE MEETS THE PROJECT SCOPE (ADR-0018, RPT-C-13).
 *
 * A staff login reaches a project when it is on the project's team, or when its role holds `see_all_projects`.
 * `authorize` decides the caller's scope once per request and applies the shape declared here, keyed exactly as
 * `ROUTE_GRANTS` is. A route outside the caller's scope answers 404 "Not here.", the answer another tenant's record
 * gets, so the scope never confirms that a project exists.
 *
 * - `path`: `:projectId` is in the path.
 * - `body`: the JSON body names `projectId` (a body without one is left to the route's own validation).
 * - `record`: the path names one record; its service says which project it belongs to. `noProject` says who reaches a
 *   record that belongs to none: `firm` (only a caller who sees every project) or `anyone` (a personal task).
 * - `bodyRecord`: the JSON body names one record by `field` (retention against an order); resolved as `record` is.
 * - `fileOn`: the body names a project, the record a file hangs on (`entityType`, `entityId`), or both: every one of them
 *   must be inside the scope, or a file named for an own project could hang on another's variation.
 * - `entity`: `:entityType/:entityId` name the record (comments, approval history).
 * - `list`: rows across projects; the handler passes `projectScopeOf(c)` to the service, which filters by it.
 * - `created`: makes a new project (`POST /projects`, a lead's handover); the handler puts a scoped creator on its team.
 * - `every`: registers kept for the whole firm (TDS challans and Form 26Q, filed per deductor; the audit log). A caller
 *   who does not see every project is refused them, with the reason, rather than shown a part that reads as the whole.
 *   Every other aggregate (ageing, money by month, cash against payables, rate deviations) is a `list`: a scoped
 *   caller's figure is the sum over its projects (ADR-0018 decision 6).
 * - `firm`: not project data, with the reason.
 *
 * On every shape but `firm`, a `projectId` query parameter is checked too. `route-projects.test.ts` fails on a route
 * in `ROUTE_GRANTS` with no shape here, and on a shape no route has, so a route added later cannot skip the scope.
 */
export type Resolver = (tx: TenantTx, id: string) => Promise<string | null | undefined>;

export interface RecordRule {
  /** The path parameter that names the record. */
  readonly param: string;
  readonly resolve: Resolver;
  readonly noProject: 'firm' | 'anyone';
}

export interface BodyRecordRule {
  /** The body field that names the record. */
  readonly field: string;
  readonly resolve: Resolver;
}

export type ProjectShape =
  | { readonly path: true }
  | { readonly body: true }
  | { readonly record: RecordRule }
  | { readonly bodyRecord: BodyRecordRule }
  | { readonly fileOn: true }
  | { readonly entity: true }
  | { readonly list: true }
  | { readonly created: true }
  | { readonly every: string }
  | { readonly firm: string };

const PATH: ProjectShape = { path: true };
const BODY: ProjectShape = { body: true };
const LIST: ProjectShape = { list: true };
const CREATED: ProjectShape = { created: true };
const ENTITY: ProjectShape = { entity: true };
const firm = (why: string): ProjectShape => ({ firm: why });
const every = (what: string): ProjectShape => ({ every: what });
const rec = (param: string, resolve: Resolver, noProject: RecordRule['noProject'] = 'firm'): ProjectShape => ({
  record: { param, resolve, noProject },
});

const bodyRec = (field: string, resolve: Resolver): ProjectShape => ({ bodyRecord: { field, resolve } });

const projectsRecord = (kind: ProjectRecordKind): Resolver => (tx, id) => projectOfRecord(tx, kind, id);
const procurementRecord = (kind: ProcurementRecordKind): Resolver => (tx, id) => projectOfProcurementRecord(tx, kind, id);
const financeRecord = (kind: FinanceRecordKind): Resolver => (tx, id) => projectOfFinanceRecord(tx, kind, id);
const siteopsRecord = (kind: SiteopsRecordKind): Resolver => (tx, id) => projectOfSiteopsRecord(tx, kind, id);
const workflowRecord = (kind: WorkflowRecordKind): Resolver => (tx, id) => projectOfWorkflowRecord(tx, kind, id);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A voucher's project is its order's (ADR-0018): finance says which order it paid, procurement which project the order is
 * on. No such voucher, or an id that cannot be one, is `undefined`: the handler's own not-found. A voucher whose order does
 * not resolve is on no project (`null`): only a caller who sees every project reaches it, never one scoped to some.
 */
const paymentRecord: Resolver = async (tx, id) => {
  if (!UUID.test(id)) return undefined;
  const payment = await findVendorPayment(tx, id);
  return payment === null ? undefined : ((await procurementRecord('purchaseOrder')(tx, payment.purchaseOrderId)) ?? null);
};

/**
 * A kind filed on the project itself, by the project's id: that project, or none (`null`) when no project has the id. Never
 * the id unchecked: a file or a comment stamped with a project that does not exist is on nothing anyone can open.
 */
const projectItself: Resolver = async (tx, id) => (await projectsRecord('project')(tx, id)) ?? null;

/**
 * The kinds filed on the project itself (`projectItself`, and a site report filed on its project). For these, "on no
 * project" (`null`) means no project has the id, never a record that belongs to none, so a file on one would hang on
 * nothing: the vault refuses it (CF-MNY-09, `isVaultRecord`).
 */
export const FILED_ON_THE_PROJECT: ReadonlySet<string> = new Set(['boq_schedule', 'drawing', 'agreement', 'selection', 'site_report']);

/**
 * The record types comments, approval history and files name (`RECORD_MODULE` in `route-grants.ts`, `FOLDER` in the
 * document vault), and how each reaches its project. `lead` comes before any project, and a `vendor` belongs to the whole
 * firm. A type with no table of its own here resolves to none, so only a caller who
 * sees every project reaches it. **A type not listed reaches nobody who is scoped** (`authorize.ts`): unlisted would
 * otherwise mean unchecked, and a file named for an own project could hang on another's record.
 */
export const ENTITY_PROJECT: Readonly<Record<string, Resolver | 'no project'>> = {
  project: projectsRecord('project'),
  purchase_order: procurementRecord('purchaseOrder'),
  change_order: projectsRecord('changeOrder'),
  boq_item: projectsRecord('boqItem'),
  site_imprest: siteopsRecord('imprest'),
  // a daily report's project, or, filed against the project rather than one of its reports, that project
  site_report: async (tx, id) => (await siteopsRecord('report')(tx, id)) ?? (await projectItself(tx, id)),
  lead: 'no project',
  vendor: 'no project',
  // a payment's subject is the bill; a BOQ's is the project itself (J-12)
  payment_request: procurementRecord('bill'),
  boq_schedule: projectItself,
  // the vault's kinds filed on the project itself (O-08): placed here, so a scoped login files them on its own project and
  // the registration's stamp reads the same answer the scope check did
  drawing: projectItself,
  agreement: projectItself,
  selection: projectItself,
};

const V = '/api/v1';

export const ROUTE_PROJECTS: Readonly<Record<string, ProjectShape>> = {
  // ── design-build ──
  [`GET ${V}/design-build/agreement/projects/:projectId`]: PATH,
  [`PUT ${V}/design-build/agreement/projects/:projectId`]: PATH,
  [`PUT ${V}/design-build/agreement/projects/:projectId/stages`]: PATH,
  [`POST ${V}/design-build/agreement/projects/:projectId/status`]: PATH,
  [`PUT ${V}/design-build/brief/:briefId/rooms`]: rec('briefId', projectsRecord('brief')),
  [`DELETE ${V}/design-build/brief/:briefId/rooms/:roomId`]: rec('briefId', projectsRecord('brief')),
  [`POST ${V}/design-build/brief/:briefId/rooms/:roomId/rename`]: rec('briefId', projectsRecord('brief')),
  [`POST ${V}/design-build/brief/:briefId/statements`]: rec('briefId', projectsRecord('brief')),
  [`DELETE ${V}/design-build/brief/:briefId/statements/:statementId`]: rec('briefId', projectsRecord('brief')),
  [`POST ${V}/design-build/brief/:briefId/status`]: rec('briefId', projectsRecord('brief')),
  [`GET ${V}/design-build/brief/projects/:projectId`]: PATH,
  [`PUT ${V}/design-build/brief/projects/:projectId`]: PATH,
  [`GET ${V}/design-build/client-actions/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/client-actions/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/deliverables/:deliverableId/review`]: rec('deliverableId', projectsRecord('deliverable')),
  [`POST ${V}/design-build/deliverables/:deliverableId/submit`]: rec('deliverableId', projectsRecord('deliverable')),
  [`GET ${V}/design-build/deliverables/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/deliverables/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/handover/items/:itemId/rectify`]: rec('itemId', projectsRecord('handoverItem')),
  [`GET ${V}/design-build/handover/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/handover/projects/:projectId/issue`]: PATH,
  [`POST ${V}/design-build/handover/projects/:projectId/items`]: PATH,
  [`GET ${V}/design-build/joinery/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/joinery/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/joinery/stages/:stageId/complete`]: rec('stageId', projectsRecord('joineryStage')),
  [`POST ${V}/design-build/milestones/:milestoneId/progress`]: rec('milestoneId', projectsRecord('milestone')),
  [`GET ${V}/design-build/milestones/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/milestones/projects/:projectId`]: PATH,
  [`GET ${V}/design-build/milestones/this-week`]: LIST,
  [`GET ${V}/design-build/procurement-plan/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/selections/:selectionId/decide`]: rec('selectionId', projectsRecord('selection')),
  [`POST ${V}/design-build/selections/:selectionId/revise`]: rec('selectionId', projectsRecord('selection')),
  [`POST ${V}/design-build/selections/:selectionId/substitutions`]: rec('selectionId', projectsRecord('selection')),
  [`GET ${V}/design-build/selections/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/selections/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/substitutions/:substitutionId/decide`]: rec('substitutionId', projectsRecord('substitution')),
  [`GET ${V}/design-build/timesheets/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/timesheets/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/warranty/:caseId/decide`]: rec('caseId', projectsRecord('warrantyCase')),
  [`GET ${V}/design-build/warranty/projects/:projectId`]: PATH,
  [`POST ${V}/design-build/warranty/projects/:projectId`]: PATH,

  // ── finance ──
  [`GET ${V}/finance/tax-rates`]: firm('the firm\'s tax tables'),
  [`POST ${V}/finance/tax-rates`]: firm('the firm\'s tax tables'),
  // the list's own reads were scoped to the caller's projects; this records what they took
  [`POST ${V}/exports/:list`]: firm('a record of what the caller exported'),
  [`GET ${V}/finance/tds-thresholds`]: firm('the firm\'s tax tables'),

  // ── identity ──
  [`GET ${V}/identity/invites`]: firm('people and roles'),
  [`POST ${V}/identity/invites`]: firm('people and roles'),
  [`GET ${V}/identity/me`]: firm('people and roles'),
  [`GET ${V}/identity/me/entitlements`]: firm('people and roles'),
  [`GET ${V}/identity/principals`]: firm('people and roles'),
  [`GET ${V}/identity/roles`]: firm('people and roles'),
  [`POST ${V}/identity/roles`]: firm('people and roles'),
  [`DELETE ${V}/identity/roles/:roleKey`]: firm('people and roles'),
  [`PUT ${V}/identity/roles/:roleKey/grants`]: firm('people and roles'),

  // ── money ──
  [`POST ${V}/money/bills/:billId/pay`]: rec('billId', procurementRecord('bill')),
  [`GET ${V}/money/by-month`]: LIST,
  [`GET ${V}/money/client-invoices`]: LIST,
  [`GET ${V}/money/projects/:projectId/billable`]: PATH,
  [`POST ${V}/money/client-invoices`]: BODY,
  [`POST ${V}/money/client-invoices/:invoiceId/cancel`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`POST ${V}/money/client-invoices/:invoiceId/send`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`POST ${V}/money/client-invoices/:invoiceId/convert`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`POST ${V}/money/client-invoices/:invoiceId/receipts`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`GET ${V}/money/client-invoices/:invoiceId/document`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`POST ${V}/money/client-invoices/:invoiceId/document`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`GET ${V}/money/client-invoices/ageing`]: LIST,
  [`GET ${V}/money/client-invoices/:invoiceId`]: rec('invoiceId', financeRecord('clientInvoice')),
  [`GET ${V}/money/payments`]: LIST,
  [`GET ${V}/money/payments/:paymentId`]: rec('paymentId', paymentRecord),
  [`GET ${V}/money/payment-requests`]: LIST,
  [`POST ${V}/money/payment-requests`]: BODY,
  [`POST ${V}/money/payment-requests/:requestId/decide`]: firm('payment requests are firm-wide treasury records'),
  [`POST ${V}/money/payment-requests/:requestId/remit`]: firm('payment requests are firm-wide treasury records'),
  [`POST ${V}/money/payment-requests/:requestId/post`]: firm('payment requests are firm-wide treasury records'),
  [`PATCH ${V}/money/payment-requests/:requestId`]: firm('payment requests are firm-wide treasury records'),
  [`GET ${V}/money/projects/:projectId/inflows`]: PATH,
  [`POST ${V}/money/projects/:projectId/inflows`]: PATH,
  [`GET ${V}/money/retention`]: LIST,
  [`GET ${V}/money/retention/:holdingId`]: rec('holdingId', procurementRecord('retentionHolding')),
  [`POST ${V}/money/retention/:holdingId/release`]: rec('holdingId', procurementRecord('retentionHolding')),
  [`GET ${V}/money/tds/26q`]: every('the firm\'s Form 26Q, filed per deductor'),
  [`GET ${V}/money/gst/estimate`]: firm("the firm's GST rate, not project data"),
  [`GET ${V}/money/tds/challan`]: every('the firm\'s TDS challans, paid per deductor'),

  // ── notifications ──
  [`GET ${V}/notifications`]: firm('the caller\'s own notifications'),
  [`POST ${V}/notifications/:id/read`]: firm('the caller\'s own notifications'),
  [`POST ${V}/notifications/read-all`]: firm('the caller\'s own notifications'),

  // ── projects ──
  [`GET ${V}/projects`]: LIST,
  [`POST ${V}/projects`]: CREATED,
  [`GET ${V}/projects/:projectId`]: PATH,
  [`PATCH ${V}/projects/:projectId`]: PATH,
  [`POST ${V}/projects/:projectId/state`]: PATH,
  [`DELETE ${V}/projects/:projectId`]: PATH,
  [`GET ${V}/projects/:projectId/team`]: firm('the team keeps its own rule: a member reads it, `manage_settings` overrides, `manage_users` changes it (ADR-0018 decision 1)'),
  [`POST ${V}/projects/:projectId/team`]: firm('the team keeps its own rule: a member reads it, `manage_settings` overrides, `manage_users` changes it (ADR-0018 decision 1)'),
  [`DELETE ${V}/projects/:projectId/team/:principalId`]: firm('the team keeps its own rule: a member reads it, `manage_settings` overrides, `manage_users` changes it (ADR-0018 decision 1)'),
  [`GET ${V}/projects/:projectId/boq`]: PATH,
  [`GET ${V}/projects/:projectId/lead-handover`]: PATH,
  [`POST ${V}/projects/:projectId/boq`]: PATH,
  [`DELETE ${V}/projects/:projectId/boq/:itemId`]: PATH,
  [`PATCH ${V}/projects/:projectId/boq/:itemId`]: PATH,
  [`GET ${V}/projects/:projectId/change-orders`]: PATH,
  [`POST ${V}/projects/:projectId/change-orders`]: PATH,
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/decide`]: PATH,
  [`GET ${V}/projects/:projectId/change-orders/:changeOrderId/evidence`]: PATH,
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/submit`]: PATH,
  [`PUT ${V}/projects/:projectId/change-orders/:changeOrderId`]: PATH,
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/revise`]: PATH,
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/withdraw`]: PATH,
  [`GET ${V}/projects/change-orders/unsigned`]: LIST,
  [`GET ${V}/projects/:projectId/drawings`]: PATH,
  [`POST ${V}/projects/:projectId/drawings`]: PATH,
  [`POST ${V}/projects/:projectId/drawings/:drawingId/withdraw`]: PATH,
  [`GET ${V}/projects/:projectId/takeoff`]: PATH,
  [`POST ${V}/projects/:projectId/takeoff`]: PATH,
  [`PUT ${V}/projects/:projectId/takeoff/:sheetId/items`]: PATH,
  [`GET ${V}/projects/:projectId/takeoff/:sheetId/summary`]: PATH,
  [`GET ${V}/projects/:projectId/takeoff/:sheetId/items`]: PATH,
  [`GET ${V}/projects/estimation/items`]: firm('the rate library, priced before any project'),
  [`POST ${V}/projects/estimation/items`]: firm('the rate library, priced before any project'),
  [`DELETE ${V}/projects/estimation/items/:itemId`]: firm('the rate library, priced before any project'),
  [`GET ${V}/projects/leads`]: firm('a lead comes before any project'),
  [`GET ${V}/clients`]: firm('a client spans across projects'),
  [`POST ${V}/clients`]: firm('a client spans across projects'),
  [`GET ${V}/clients/:clientId`]: firm('a client spans across projects'),
  [`PATCH ${V}/clients/:clientId`]: firm('a client spans across projects'),
  [`DELETE ${V}/clients/:clientId`]: firm('a client spans across projects'),
  [`POST ${V}/projects/leads`]: firm('a lead comes before any project'),
  [`DELETE ${V}/projects/leads/:leadId`]: firm('a lead comes before any project'),
  [`GET ${V}/projects/leads/:leadId`]: firm('a lead comes before any project'),
  [`PATCH ${V}/projects/leads/:leadId`]: firm('a lead comes before any project'),
  [`GET ${V}/projects/leads/:leadId/activities`]: firm('a lead comes before any project'),
  [`POST ${V}/projects/leads/:leadId/activities`]: firm('a lead comes before any project'),
  [`GET ${V}/projects/leads/:leadId/contacts`]: firm('a lead comes before any project'),
  [`POST ${V}/projects/leads/:leadId/contacts`]: firm('a lead comes before any project'),
  [`DELETE ${V}/projects/leads/:leadId/contacts/:contactId`]: firm('a lead comes before any project'),
  [`POST ${V}/projects/leads/:leadId/convert`]: BODY,
  [`GET ${V}/projects/leads/:leadId/duplicates`]: firm('a lead comes before any project'),
  [`POST ${V}/projects/leads/:leadId/handover`]: CREATED,
  [`POST ${V}/projects/leads/:leadId/lost`]: firm('a lead comes before any project'),
  [`POST ${V}/projects/leads/:leadId/merge`]: firm('a lead comes before any project'),
  [`GET ${V}/projects/leads/:leadId/merges`]: firm('a lead comes before any project'),
  [`GET ${V}/projects/leads/pipeline-summary`]: firm('a lead comes before any project'),

  // ── purchase-orders ──
  [`GET ${V}/purchase-orders`]: LIST,
  [`POST ${V}/purchase-orders`]: BODY,
  [`GET ${V}/purchase-orders/:id`]: rec('id', procurementRecord('purchaseOrder')),
  [`PATCH ${V}/purchase-orders/:id`]: rec('id', procurementRecord('purchaseOrder')),
  [`DELETE ${V}/purchase-orders/:id`]: rec('id', procurementRecord('purchaseOrder')),
  [`GET ${V}/purchase-orders/:id/approval-steps`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/:id/approve`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/:id/decline`]: rec('id', procurementRecord('purchaseOrder')),
  [`GET ${V}/purchase-orders/:id/document`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/:id/document`]: rec('id', procurementRecord('purchaseOrder')),
  [`GET ${V}/purchase-orders/:id/lines`]: rec('id', procurementRecord('purchaseOrder')),
  [`PATCH ${V}/purchase-orders/:id/number`]: rec('id', procurementRecord('purchaseOrder')),
  [`GET ${V}/purchase-orders/:id/terms`]: rec('id', procurementRecord('purchaseOrder')),
  [`PATCH ${V}/purchase-orders/:id/terms`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/:id/submit`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/:id/cancel`]: rec('id', procurementRecord('purchaseOrder')),
  [`POST ${V}/purchase-orders/from-boq`]: BODY,
  [`GET ${V}/purchase-orders/next-number`]: firm('the next number in the firm\'s series'),
  [`POST ${V}/purchase-orders/price`]: BODY,
  [`GET ${V}/purchase-orders/whoami`]: firm('the caller\'s own powers'),
  [`GET ${V}/purchase-orders/bills`]: LIST,
  [`POST ${V}/purchase-orders/bills/:billId/acknowledge`]: rec('billId', procurementRecord('bill')),
  [`POST ${V}/purchase-orders/bills/:billId/return`]: rec('billId', procurementRecord('bill')),
  [`GET ${V}/purchase-orders/bills/ageing`]: LIST,
  [`GET ${V}/purchase-orders/bills/:billId`]: rec('billId', procurementRecord('bill')),
  [`GET ${V}/purchase-orders/retention`]: LIST,
  [`POST ${V}/purchase-orders/retention`]: bodyRec('purchaseOrderId', procurementRecord('purchaseOrder')),
  [`GET ${V}/purchase-orders/rate-contracts`]: firm('agreed rates serve the firm'),
  [`POST ${V}/purchase-orders/rate-contracts`]: firm('agreed rates serve the firm'),
  [`DELETE ${V}/purchase-orders/rate-contracts/:contractId`]: firm('agreed rates serve the firm'),
  [`GET ${V}/purchase-orders/rate-contracts/:contractId`]: firm('agreed rates serve the firm'),
  [`PUT ${V}/purchase-orders/rate-contracts/:contractId`]: firm('agreed rates serve the firm'),
  [`GET ${V}/purchase-orders/rate-deviations`]: LIST,
  [`GET ${V}/purchase-orders/stock`]: firm('the firm\'s stores'),
  [`GET ${V}/purchase-orders/stock/costing-policy`]: firm('the firm\'s stores'),
  [`POST ${V}/purchase-orders/stock/issues`]: firm('the firm\'s stores'),
  [`GET ${V}/purchase-orders/stock/items`]: firm('the firm\'s stores'),
  [`POST ${V}/purchase-orders/stock/items`]: firm('the firm\'s stores'),
  [`GET ${V}/purchase-orders/stock/locations`]: firm('the firm\'s stores'),
  [`POST ${V}/purchase-orders/stock/locations`]: BODY,
  [`POST ${V}/purchase-orders/stock/locations/:locationId/retire`]: firm('the firm\'s stores'),
  // a receipt is recorded against an order line, so it is that order's project's (J-05): a scoped storekeeper receives
  // only against their projects' orders
  [`POST ${V}/purchase-orders/stock/receipts`]: bodyRec('purchaseOrderLineId', procurementRecord('orderLine')),
  // the order lines a receipt can name, narrowed to the caller's projects (J-05)
  [`GET ${V}/purchase-orders/stock/receivable-lines`]: LIST,
  [`POST ${V}/purchase-orders/stock/receipts/:movementId/check-in`]: firm('the firm\'s stores'),
  [`GET ${V}/purchase-orders/stock/receipts/awaiting`]: firm('the firm\'s stores'),
  [`POST ${V}/purchase-orders/stock/transfers`]: firm('the firm\'s stores'),
  [`GET ${V}/purchase-orders/vendors`]: LIST,
  [`POST ${V}/purchase-orders/vendors`]: firm('vendors serve the firm'),
  [`DELETE ${V}/purchase-orders/vendors/:vendorId`]: firm('vendors serve the firm'),
  [`GET ${V}/purchase-orders/vendors/:vendorId`]: firm('vendors serve the firm'),
  [`PATCH ${V}/purchase-orders/vendors/:vendorId`]: firm('vendors serve the firm'),
  [`PUT ${V}/purchase-orders/vendors/:vendorId/tds-profile`]: firm('vendors serve the firm'),
  [`GET ${V}/purchase-orders/vendors/:vendorId/transporter-declarations`]: firm('vendors serve the firm'),
  [`POST ${V}/purchase-orders/vendors/:vendorId/transporter-declarations`]: firm('vendors serve the firm'),

  // ── records ──
  // the queue is a list over the caller's projects; a subject answers to its own project, by the record it names
  [`GET ${V}/approvals/waiting`]: LIST,
  [`GET ${V}/approvals/:entityType/:entityId/steps`]: ENTITY,
  [`POST ${V}/approvals/:entityType/:entityId/approve`]: ENTITY,
  [`POST ${V}/approvals/:entityType/:entityId/decline`]: ENTITY,
  [`GET ${V}/records/:entityType/:entityId/comments`]: ENTITY,
  [`POST ${V}/records/:entityType/:entityId/comments`]: ENTITY,

  // ── rollups ──
  [`GET ${V}/rollups/projects`]: LIST,
  [`GET ${V}/rollups/rate-analysis`]: LIST,
  [`GET ${V}/rollups/rate-library`]: LIST,

  // ── projects ──
  [`GET ${V}/projects/:projectId/signatories`]: PATH,

  // ── settings ──
  [`GET ${V}/settings/client-accounts`]: firm('firm settings'),
  [`POST ${V}/settings/client-accounts/:principalId/projects`]: firm('who a client login may see is `manage_users`\'s to decide, as a team is'),
  [`DELETE ${V}/settings/client-accounts/:principalId/projects/:projectId`]: firm('who a client login may see is `manage_users`\'s to decide, as a team is'),
  [`GET ${V}/settings/company`]: firm('firm settings'),
  [`PUT ${V}/settings/company`]: firm('firm settings'),
  [`GET ${V}/settings/connector-keys`]: firm('firm settings'),
  [`POST ${V}/settings/connector-keys`]: firm('firm settings'),
  [`DELETE ${V}/settings/connector-keys/:keyId`]: firm('firm settings'),
  [`GET ${V}/settings/modules`]: firm('firm settings'),
  [`PUT ${V}/settings/modules/:key`]: firm('firm settings'),
  [`GET ${V}/settings/number-series`]: firm('firm settings'),
  [`PUT ${V}/settings/number-series/:moduleType`]: firm('firm settings'),
  [`GET ${V}/settings/operational`]: firm('firm settings'),
  [`PUT ${V}/settings/operational`]: firm('firm settings'),
  [`GET ${V}/settings/people`]: firm('firm settings'),
  [`POST ${V}/settings/invitations/:inviteId/withdraw`]: firm('firm settings'),
  [`POST ${V}/settings/people/:principalId/roles`]: firm('firm settings'),
  [`DELETE ${V}/settings/people/:principalId/roles/:roleKey`]: firm('firm settings'),
  [`POST ${V}/settings/people/:principalId/disable`]: firm('firm settings'),
  [`POST ${V}/settings/people/:principalId/enable`]: firm('firm settings'),
  [`POST ${V}/settings/tax/statutory-values`]: firm('firm settings'),
  [`GET ${V}/settings/tax-setup`]: firm('firm settings'),
  [`PUT ${V}/settings/tax-setup`]: firm('firm settings'),
  [`POST ${V}/settings/tax-setup/complete`]: firm('firm settings'),
  [`GET ${V}/settings/terminology`]: firm('firm settings'),
  [`PUT ${V}/settings/terminology`]: firm('firm settings'),
  [`GET ${V}/settings/trade-packages`]: firm('firm settings'),
  [`POST ${V}/settings/trade-packages`]: firm('firm settings'),
  [`PUT ${V}/settings/trade-packages/:tradePackageId`]: firm('firm settings'),
  [`GET ${V}/settings/vendor-accounts`]: firm('firm settings'),
  [`POST ${V}/settings/vendor-accounts/:principalId/vendors`]: firm('firm settings'),
  [`DELETE ${V}/settings/vendor-accounts/:principalId/vendors/:vendorId`]: firm('firm settings'),

  // ── shell ──
  [`GET ${V}/shell/colleagues`]: firm('the firm\'s people'),
  [`GET ${V}/shell/names`]: firm("the names of the firm's people"),
  [`GET ${V}/shell/counts`]: LIST,
  [`GET ${V}/shell/history`]: LIST,
  [`POST ${V}/shell/history`]: BODY,
  [`GET ${V}/shell/my-projects`]: LIST,
  [`GET ${V}/shell/preferences`]: firm('the caller\'s own preferences'),
  [`PATCH ${V}/shell/preferences`]: firm('the caller\'s own preferences'),
  [`GET ${V}/shell/quick-create`]: firm('what the caller may create'),
  [`GET ${V}/shell/search`]: LIST,
  [`GET ${V}/shell/views`]: firm('the caller\'s own saved views'),
  [`POST ${V}/shell/views`]: firm('the caller\'s own saved views'),
  [`DELETE ${V}/shell/views/:viewId`]: firm('the caller\'s own saved views'),

  // ── siteops ──
  [`GET ${V}/siteops/daily-reports`]: LIST,
  [`POST ${V}/siteops/daily-reports`]: BODY,
  [`POST ${V}/siteops/daily-reports/:reportId/submit`]: rec('reportId', siteopsRecord('report')),
  [`POST ${V}/siteops/imprest`]: BODY,
  [`POST ${V}/siteops/imprest/:imprestId/decline`]: rec('imprestId', siteopsRecord('imprest')),
  [`POST ${V}/siteops/imprest/:imprestId/reconcile`]: rec('imprestId', siteopsRecord('imprest')),
  [`POST ${V}/siteops/imprest/:imprestId/sanction`]: rec('imprestId', siteopsRecord('imprest')),
  [`GET ${V}/siteops/imprest/:projectId`]: PATH,
  [`GET ${V}/siteops/issues`]: LIST,
  [`POST ${V}/siteops/issues`]: BODY,
  [`POST ${V}/siteops/issues/:issueId/resolve`]: rec('issueId', siteopsRecord('issue')),
  [`POST ${V}/siteops/measurements`]: BODY,
  [`GET ${V}/siteops/measurements/:projectId`]: PATH,
  [`GET ${V}/siteops/recce/:recceId`]: rec('recceId', siteopsRecord('recce')),
  [`POST ${V}/siteops/recce/:recceId/submit`]: rec('recceId', siteopsRecord('recce')),
  [`POST ${V}/siteops/recce/:recceId/approve`]: rec('recceId', siteopsRecord('recce')),
  [`POST ${V}/siteops/recces`]: BODY,
  [`GET ${V}/siteops/recces/:projectId`]: PATH,
  [`GET ${V}/siteops/today`]: LIST,
  [`GET ${V}/siteops/weekly/:projectId`]: PATH,

  // ── tenancy ──
  [`GET ${V}/tenancy/settings`]: firm('firm settings'),

  // ── today ──
  [`GET ${V}/today/blocked-approvals`]: LIST,
  [`GET ${V}/today/cash-against-payables`]: LIST,
  [`GET ${V}/today/hero`]: LIST,
  [`GET ${V}/today/margin-at-risk`]: LIST,
  [`GET ${V}/today/setup`]: firm('the firm\'s setup checklist'),
  [`GET ${V}/today/spend-by-trade`]: LIST,
  [`GET ${V}/today/weekly`]: LIST,

  // ── workflow ──
  [`GET ${V}/workflow/audit`]: every('the firm\'s audit log'),
  [`GET ${V}/workflow/chains`]: firm('the firm\'s approval chains'),
  [`PUT ${V}/workflow/chains/:entityType`]: firm('the firm\'s approval chains'),
  [`GET ${V}/workflow/documents`]: LIST,
  [`POST ${V}/workflow/documents`]: { fileOn: true },
  [`DELETE ${V}/workflow/documents/:documentId`]: rec('documentId', workflowRecord('document')),
  [`GET ${V}/workflow/documents/:documentId/download`]: rec('documentId', workflowRecord('document')),
  [`POST ${V}/workflow/documents/uploads`]: firm('reserves an upload; registering it names the project, and is checked there'),
  [`GET ${V}/workflow/history/:entityType/:entityId`]: ENTITY,
  [`GET ${V}/workflow/tasks`]: LIST,
  [`POST ${V}/workflow/tasks`]: BODY,
  [`DELETE ${V}/workflow/tasks/:taskId`]: rec('taskId', workflowRecord('task'), 'anyone'),
  [`PATCH ${V}/workflow/tasks/:taskId`]: rec('taskId', workflowRecord('task'), 'anyone'),

  // ── hrms ──
  [`GET ${V}/hrms/bootstrap`]: firm('HRMS workspace bootstrap'),
  [`GET ${V}/hrms/dashboard-kpis`]: firm('HRMS dashboard KPIs'),
  [`GET ${V}/hrms/absent-report`]: firm('HRMS absent report'),
  [`GET ${V}/hrms/org-chart`]: firm('HRMS org chart'),
  [`GET ${V}/hrms/departments`]: firm('HRMS departments'),
  [`POST ${V}/hrms/departments`]: firm('HRMS departments'),
  [`GET ${V}/hrms/employees`]: firm('HRMS employees'),
  [`POST ${V}/hrms/employees`]: firm('HRMS employees'),
  [`PUT ${V}/hrms/employees/:id`]: firm('HRMS employees'),
  [`DELETE ${V}/hrms/employees/:id`]: firm('HRMS employees'),
  [`POST ${V}/hrms/employees/:id/separate`]: firm('HRMS employees'),
  [`GET ${V}/hrms/employees/:id/availability`]: firm('HRMS employee availability'),
  [`GET ${V}/hrms/onboarding-tasks`]: firm('HRMS onboarding tasks'),
  [`POST ${V}/hrms/onboarding-tasks`]: firm('HRMS onboarding tasks'),
  [`PATCH ${V}/hrms/onboarding-tasks/:id`]: firm('HRMS onboarding tasks'),
  [`DELETE ${V}/hrms/onboarding-tasks/:id`]: firm('HRMS onboarding tasks'),
  [`GET ${V}/hrms/documents`]: firm('HRMS employee documents'),
  [`POST ${V}/hrms/documents`]: firm('HRMS employee documents'),
  [`POST ${V}/hrms/documents/:id/verify`]: firm('HRMS employee documents'),
  [`DELETE ${V}/hrms/documents/:id`]: firm('HRMS employee documents'),
  [`GET ${V}/hrms/letters`]: firm('HRMS letters'),
  [`POST ${V}/hrms/letters`]: firm('HRMS letters'),
  [`DELETE ${V}/hrms/letters/:id`]: firm('HRMS letters'),
  [`GET ${V}/hrms/shifts`]: firm('HRMS shifts'),
  [`POST ${V}/hrms/shifts`]: firm('HRMS shifts'),
  [`PUT ${V}/hrms/shifts/:id`]: firm('HRMS shifts'),
  [`DELETE ${V}/hrms/shifts/:id`]: firm('HRMS shifts'),
  [`GET ${V}/hrms/holidays`]: firm('HRMS holiday calendar'),
  [`POST ${V}/hrms/holidays`]: firm('HRMS holiday calendar'),
  [`DELETE ${V}/hrms/holidays/:id`]: firm('HRMS holiday calendar'),
  [`GET ${V}/hrms/leave-types`]: firm('HRMS leave types'),
  [`POST ${V}/hrms/leave-types`]: firm('HRMS leave types'),
  [`GET ${V}/hrms/leave-balances`]: firm('HRMS leave balances'),
  [`GET ${V}/hrms/leaves`]: firm('HRMS leave requests'),
  [`POST ${V}/hrms/leaves`]: firm('HRMS leave requests'),
  [`POST ${V}/hrms/leaves/:id/review`]: firm('HRMS leave requests'),
  [`GET ${V}/hrms/comp-off`]: firm('HRMS comp-off requests'),
  [`POST ${V}/hrms/comp-off`]: firm('HRMS comp-off requests'),
  [`POST ${V}/hrms/comp-off/:id/review`]: firm('HRMS comp-off requests'),
  [`GET ${V}/hrms/attendance`]: firm('HRMS attendance'),
  [`POST ${V}/hrms/attendance`]: firm('HRMS attendance'),
  [`POST ${V}/hrms/attendance/punch`]: firm('HRMS attendance'),
  [`GET ${V}/hrms/attendance/monthly`]: firm('HRMS monthly attendance'),
  [`POST ${V}/hrms/attendance/monthly/lock`]: firm('HRMS monthly attendance'),
  [`GET ${V}/hrms/expenses`]: firm('HRMS expense claims'),
  [`POST ${V}/hrms/expenses`]: firm('HRMS expense claims'),
  [`POST ${V}/hrms/expenses/:id/review`]: firm('HRMS expense claims'),
  [`DELETE ${V}/hrms/expenses/:id`]: firm('HRMS expense claims'),
  [`GET ${V}/hrms/salary-structures`]: firm('HRMS salary structures'),
  [`POST ${V}/hrms/salary-structures`]: firm('HRMS salary structures'),
  [`GET ${V}/hrms/payroll-adjustments`]: firm('HRMS payroll adjustments'),
  [`POST ${V}/hrms/payroll-adjustments`]: firm('HRMS payroll adjustments'),
  [`DELETE ${V}/hrms/payroll-adjustments/:id`]: firm('HRMS payroll adjustments'),
  [`GET ${V}/hrms/payslips`]: firm('HRMS payslips'),
  [`POST ${V}/hrms/payslips/generate`]: firm('HRMS payslips'),
  [`POST ${V}/hrms/payslips/:id/status`]: firm('HRMS payslips'),
  [`GET ${V}/hrms/tax-declarations`]: firm('HRMS tax declarations'),
  [`POST ${V}/hrms/tax-declarations`]: firm('HRMS tax declarations'),
  [`POST ${V}/hrms/tax-declarations/:id/review`]: firm('HRMS tax declarations'),
  [`GET ${V}/hrms/pf-ecr`]: firm('HRMS PF ECR export'),
  [`GET ${V}/hrms/fnf-settlements`]: firm('HRMS F&F settlements'),
  [`POST ${V}/hrms/fnf-settlements`]: firm('HRMS F&F settlements'),
  [`GET ${V}/hrms/performance`]: firm('HRMS operational performance'),
  [`GET ${V}/hrms/appraisal-cycles`]: firm('HRMS appraisal cycles'),
  [`POST ${V}/hrms/appraisal-cycles`]: firm('HRMS appraisal cycles'),
  [`GET ${V}/hrms/appraisal-goals`]: firm('HRMS appraisal goals'),
  [`POST ${V}/hrms/appraisal-goals`]: firm('HRMS appraisal goals'),
  [`GET ${V}/hrms/appraisals`]: firm('HRMS appraisals'),
  [`POST ${V}/hrms/appraisals/review`]: firm('HRMS appraisals'),
  [`GET ${V}/hrms/loans`]: firm('HRMS loans and advances'),
  [`POST ${V}/hrms/loans`]: firm('HRMS loans and advances'),
  [`POST ${V}/hrms/loans/:id/review`]: firm('HRMS loans and advances'),
  [`GET ${V}/hrms/assets`]: firm('HRMS assets'),
  [`POST ${V}/hrms/assets`]: firm('HRMS assets'),
  [`DELETE ${V}/hrms/assets/:id`]: firm('HRMS assets'),
  [`GET ${V}/hrms/helpdesk`]: firm('HRMS helpdesk'),
  [`POST ${V}/hrms/helpdesk`]: firm('HRMS helpdesk'),
  [`PATCH ${V}/hrms/helpdesk/:id`]: firm('HRMS helpdesk'),
  [`GET ${V}/hrms/announcements`]: firm('HRMS announcements'),
  [`POST ${V}/hrms/announcements`]: firm('HRMS announcements'),
  [`DELETE ${V}/hrms/announcements/:id`]: firm('HRMS announcements'),
  [`GET ${V}/hrms/settings`]: firm('HRMS settings'),
  [`POST ${V}/hrms/settings`]: firm('HRMS settings'),

  // ── command centre & scheduling ──
  [`GET ${V}/projects/command-centre`]: LIST,
  [`GET ${V}/projects/templates/commercial-interior`]: firm('schedule template catalog'),
  [`GET ${V}/projects/:projectId/schedule`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/apply-template`]: PATH,
  [`POST ${V}/projects/:projectId/wbs`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/activities`]: PATH,
  [`PATCH ${V}/projects/:projectId/schedule/activities/:activityId`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/dependencies`]: PATH,
  [`DELETE ${V}/projects/:projectId/schedule/dependencies/:depId`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/baselines`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/recalculate`]: PATH,
  [`GET ${V}/projects/:projectId/schedule/calendar`]: PATH,
  [`PUT ${V}/projects/:projectId/schedule/calendar`]: PATH,
  [`POST ${V}/projects/:projectId/schedule/wizard`]: PATH,
  [`GET ${V}/projects/:projectId/schedule/resources`]: PATH,
  [`GET ${V}/projects/:projectId/schedule/activities/:activityId/readiness`]: PATH,
  [`GET ${V}/projects/:projectId/reports/progress`]: PATH,

  // ── schedule-driven DPR & my tasks ──
  [`GET ${V}/siteops/my-tasks`]: LIST,
  [`GET ${V}/siteops/dpr-sheet`]: LIST,
  [`GET ${V}/siteops/dpr-submissions`]: LIST,
  [`POST ${V}/siteops/dpr-submissions`]: BODY,
  [`POST ${V}/siteops/dpr-submissions/:id/review`]: firm('DPR submission review'),
  [`GET ${V}/siteops/recovery-plans`]: LIST,
  [`POST ${V}/siteops/recovery-plans`]: BODY,

  // ── escalations & report distributions ──
  [`GET ${V}/workflow/escalations/rules`]: firm('escalation matrix'),
  [`PUT ${V}/workflow/escalations/rules`]: firm('escalation matrix'),
  [`POST ${V}/workflow/escalations/sweep`]: LIST,
  [`GET ${V}/workflow/notifications/deliveries`]: firm('notification delivery logs'),
  [`GET ${V}/workflow/report-distributions`]: LIST,
  [`POST ${V}/workflow/report-distributions`]: BODY,

  // ── invoice ocr ──
  [`GET ${V}/finance/ocr-invoices`]: LIST,
  [`POST ${V}/finance/ocr-invoices`]: firm('OCR invoice staging'),
  [`POST ${V}/finance/ocr-invoices/:id/review`]: firm('OCR invoice approval'),
};
