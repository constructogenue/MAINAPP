import type { ActionKey, ModuleKey } from '@cog/contracts';

/**
 * WHAT EVERY STAFF ROUTE NEEDS (RPT-B-1, N-01).
 *
 * `requireStaff` checks the principal's kind and nothing else, so until this table existed 94 of 134 mutating routes
 * and every read answered any staff login, a login holding no role included. Each staff route under `/api/v1` is
 * declared here by method and path exactly as Hono registers it, and `authorize` (authorize.ts) checks the caller's
 * entitlements against the entry before the handler runs:
 *
 * - `module`: the role must reach it (Settings › Roles, the module grants). These are the keys the web's route
 *   manifest (`apps/web/lib/routes.ts`) gates the matching screen on, so a screen and its data agree.
 * - `action`: the role must also hold the named power.
 * - `refusedBy`: the action is checked, and refused in its own words, by the guard in that file (a handler that held
 *   the rule before this table did). `authorize` still checks the module; the action's refusal is the guard's, so a
 *   route answers in one voice. `route-grants.test.ts` reads the file and fails unless it checks that action.
 * - `byEntity`: for a route keyed by a record type (comments, approval history), the module that record lives in.
 * - `open`: any staff login, with the reason. Only the caller's own data, a read every screen needs, or an
 *   aggregate that narrows itself to what the caller reaches.
 *
 * `what` is how the refusal names what was refused: "You cannot <what>."
 *
 * `services/host/tests/route-grants.test.ts` fails on a staff route that is not here, and on an entry no route
 * matches, so a route added later cannot be unguarded by omission. A request that matches no entry is refused (the
 * middleware fails closed).
 */
export type RouteGrant =
  | { readonly module: ModuleKey; readonly action?: ActionKey; readonly what: string; readonly refusedBy?: string }
  | { readonly module: null; readonly action: ActionKey; readonly what: string; readonly refusedBy?: string }
  | {
      readonly byEntity: Readonly<Record<string, ModuleKey>>;
      readonly what: string;
      /** A record type outside the map: refused here, or left to a handler that refuses it with its own closed set. */
      readonly otherTypes: 'refuse' | 'handler';
    }
  | { readonly open: string };

const m = (module: ModuleKey, what: string): RouteGrant => ({ module, what });
const ma = (module: ModuleKey, action: ActionKey, what: string): RouteGrant => ({ module, action, what });
const a = (action: ActionKey, what: string): RouteGrant => ({ module: null, action, what });
/** The action is the handler's to refuse (`refusedBy`, a path under `services/`); `what` is the handler's own wording. */
const held = (module: ModuleKey | null, action: ActionKey, what: string, refusedBy: string): RouteGrant =>
  module === null ? { module, action, what, refusedBy } : { module, action, what, refusedBy };
const open = (why: string): RouteGrant => ({ open: why });

const SELF = "the caller's own data";
const EVERY_SCREEN = 'a read every screen needs, whatever the role';
const NARROWED = 'an aggregate that narrows itself to the modules the caller reaches';

/** The record types comments and approval history are kept against, and the module each lives in. */
const RECORD_MODULE: Readonly<Record<string, ModuleKey>> = {
  project: 'projects',
  purchase_order: 'purchase_orders',
  change_order: 'change_orders',
  boq_item: 'boq',
  payment_request: 'payments',
  lead: 'crm',
  // the two other subjects the default chains decide (`DEFAULT_CHAINS`)
  site_imprest: 'site_controls',
  boq_schedule: 'boq',
};

const V = '/api/v1';

// the guards that held a route's action before this table, and answer for it in their own words (`refusedBy`)
const MONEY = 'host/src/api/money.ts';
const COMPANY = 'host/src/api/company.ts';
const PEOPLE = 'host/src/api/people.ts';
const TRADES = 'host/src/api/trade-packages.ts';
const ID_ROUTES = 'identity/src/api/routes.ts';

export const ROUTE_GRANTS: Readonly<Record<string, RouteGrant>> = {
  // ── design-build (the tenant's optional switches are checked before this, by `moduleGate`) ──
  [`GET ${V}/design-build/agreement/projects/:projectId`]: m('client_billing', 'see the commercial agreement'),
  [`PUT ${V}/design-build/agreement/projects/:projectId`]: m('client_billing', 'change the commercial agreement'),
  [`PUT ${V}/design-build/agreement/projects/:projectId/stages`]: m('client_billing', 'change the payment stages'),
  [`POST ${V}/design-build/agreement/projects/:projectId/status`]: m('client_billing', "change the agreement's status"),
  [`PUT ${V}/design-build/brief/:briefId/rooms`]: m('design_build', "change the brief's rooms"),
  [`DELETE ${V}/design-build/brief/:briefId/rooms/:roomId`]: m('design_build', 'remove a room from the brief'),
  [`POST ${V}/design-build/brief/:briefId/rooms/:roomId/rename`]: m('design_build', 'rename a room in the brief'),
  [`POST ${V}/design-build/brief/:briefId/statements`]: m('design_build', 'add to the brief'),
  [`DELETE ${V}/design-build/brief/:briefId/statements/:statementId`]: m('design_build', 'remove from the brief'),
  [`POST ${V}/design-build/brief/:briefId/status`]: m('design_build', "change the brief's status"),
  [`GET ${V}/design-build/brief/projects/:projectId`]: m('design_build', 'see the brief'),
  [`PUT ${V}/design-build/brief/projects/:projectId`]: m('design_build', 'save the brief'),
  [`GET ${V}/design-build/client-actions/projects/:projectId`]: m('client_billing', "see the client's actions"),
  [`POST ${V}/design-build/client-actions/projects/:projectId`]: m('client_billing', 'record a client action'),
  [`POST ${V}/design-build/deliverables/:deliverableId/review`]: m('design_build', 'review a deliverable'),
  [`POST ${V}/design-build/deliverables/:deliverableId/submit`]: m('design_build', 'issue a deliverable'),
  [`GET ${V}/design-build/deliverables/projects/:projectId`]: m('design_build', 'see the design deliverables'),
  [`POST ${V}/design-build/deliverables/projects/:projectId`]: m('design_build', 'add a deliverable'),
  [`POST ${V}/design-build/handover/items/:itemId/rectify`]: m('projects', 'close a handover item'),
  [`GET ${V}/design-build/handover/projects/:projectId`]: m('projects', 'see the handover'),
  [`POST ${V}/design-build/handover/projects/:projectId/issue`]: m('projects', 'issue the handover'),
  [`POST ${V}/design-build/handover/projects/:projectId/items`]: m('projects', 'raise a handover item'),
  [`GET ${V}/design-build/joinery/projects/:projectId`]: m('design_build', 'see the joinery packages'),
  [`POST ${V}/design-build/joinery/projects/:projectId`]: m('design_build', 'add a joinery package'),
  [`POST ${V}/design-build/joinery/stages/:stageId/complete`]: m('design_build', 'sign off a joinery stage'),
  [`POST ${V}/design-build/milestones/:milestoneId/progress`]: m('projects', 'record milestone progress'),
  [`GET ${V}/design-build/milestones/projects/:projectId`]: m('projects', 'see the milestones'),
  [`POST ${V}/design-build/milestones/projects/:projectId`]: m('projects', 'add a milestone'),
  [`GET ${V}/design-build/milestones/this-week`]: m('projects', "see this week's milestones"),
  [`GET ${V}/design-build/procurement-plan/projects/:projectId`]: m('purchase_orders', 'see the procurement plan'),
  [`POST ${V}/design-build/selections/:selectionId/decide`]: m('design_build', 'decide a selection'),
  [`POST ${V}/design-build/selections/:selectionId/revise`]: m('design_build', 'change a selection'),
  [`POST ${V}/design-build/selections/:selectionId/substitutions`]: m('design_build', 'propose an alternative'),
  [`GET ${V}/design-build/selections/projects/:projectId`]: m('design_build', 'see the selections'),
  [`POST ${V}/design-build/selections/projects/:projectId`]: m('design_build', 'add a selection'),
  [`POST ${V}/design-build/substitutions/:substitutionId/decide`]: m('design_build', 'decide an alternative'),
  [`GET ${V}/design-build/timesheets/projects/:projectId`]: m('project_team', 'see the timesheets'),
  [`POST ${V}/design-build/timesheets/projects/:projectId`]: m('project_team', 'record time'),
  [`POST ${V}/design-build/warranty/:caseId/decide`]: m('projects', 'decide a warranty claim'),
  [`GET ${V}/design-build/warranty/projects/:projectId`]: m('projects', 'see the warranty claims'),
  [`POST ${V}/design-build/warranty/projects/:projectId`]: m('projects', 'raise a warranty claim'),

  // ── finance ──
  [`GET ${V}/finance/tax-rates`]: open(EVERY_SCREEN + ': the GST rates every order and invoice form offers'),
  [`POST ${V}/finance/tax-rates`]: a('manage_settings', 'record a tax rate'),
  [`POST ${V}/exports/:list`]: a('export_data', 'export lists'),
  [`GET ${V}/finance/tds-thresholds`]: m('payments', 'see the TDS thresholds'),

  // ── identity ──
  [`GET ${V}/identity/invites`]: a('manage_users', 'see invitations'),
  [`POST ${V}/identity/invites`]: a('manage_users', 'send invitations'),
  [`GET ${V}/identity/me`]: open(SELF),
  [`GET ${V}/identity/me/entitlements`]: open(SELF),
  // every login's address, portal logins included: under `local` sign-in an address is the credential (RPT-C-12)
  [`GET ${V}/identity/principals`]: a('manage_users', 'see every login'),
  [`GET ${V}/identity/roles`]: open(EVERY_SCREEN + ': the role names the chains and the people list show'),
  [`POST ${V}/identity/roles`]: held(null, 'manage_users', 'change roles', ID_ROUTES),
  [`DELETE ${V}/identity/roles/:roleKey`]: held(null, 'manage_users', 'change roles', ID_ROUTES),
  [`PUT ${V}/identity/roles/:roleKey/grants`]: held(null, 'manage_users', 'change roles', ID_ROUTES),

  // ── money ──
  [`POST ${V}/money/bills/:billId/pay`]: held('payments', 'approve_payment', 'pay bills', MONEY),
  // money in (client billing) and out (payments) together: the handler refuses a role holding only one half
  [`GET ${V}/money/by-month`]: m('payments', 'see money in and out'),
  [`GET ${V}/money/client-invoices`]: m('client_billing', 'see client invoices'),
  [`GET ${V}/money/projects/:projectId/billable`]: m('client_billing', 'see what an invoice may bill'),
  [`GET ${V}/money/client-invoices/:invoiceId`]: m('client_billing', 'see client invoices'),
  [`POST ${V}/money/client-invoices`]: m('client_billing', 'raise invoices'),
  [`POST ${V}/money/client-invoices/:invoiceId/cancel`]: m('client_billing', 'cancel invoices'),
  [`POST ${V}/money/client-invoices/:invoiceId/send`]: m('client_billing', 'send client billing documents'),
  [`POST ${V}/money/client-invoices/:invoiceId/convert`]: m('client_billing', 'convert quotes and proforma invoices'),
  [`POST ${V}/money/client-invoices/:invoiceId/receipts`]: m('client_billing', 'record receipts'),
  [`GET ${V}/money/client-invoices/:invoiceId/document`]: m('client_billing', "download an invoice's document"),
  [`POST ${V}/money/client-invoices/:invoiceId/document`]: m('client_billing', "prepare an invoice's document"),
  [`GET ${V}/money/client-invoices/ageing`]: m('client_billing', 'see what clients owe'),
  [`GET ${V}/money/payments`]: m('payments', 'see payments'),
  [`GET ${V}/money/payments/:paymentId`]: m('payments', 'see payments'),
  [`GET ${V}/money/payment-requests`]: m('payments', 'see payment requests'),
  [`POST ${V}/money/payment-requests`]: m('payments', 'raise a payment request'),
  [`POST ${V}/money/payment-requests/:requestId/decide`]: m('payments', 'approve or reject a payment request'),
  [`POST ${V}/money/payment-requests/:requestId/remit`]: m('payments', 'remit a payment request'),
  [`POST ${V}/money/payment-requests/:requestId/post`]: m('payments', 'post a payment request'),
  [`PATCH ${V}/money/payment-requests/:requestId`]: m('payments', 'edit a payment request'),
  [`GET ${V}/money/projects/:projectId/inflows`]: m('client_billing', 'see project inflows'),
  [`POST ${V}/money/projects/:projectId/inflows`]: m('client_billing', 'record client inflow'),
  [`GET ${V}/money/retention`]: m('payments', 'see retention'),
  [`GET ${V}/money/retention/:holdingId`]: m('payments', 'see retention'),
  [`POST ${V}/money/retention/:holdingId/release`]: held('payments', 'approve_payment', 'release retention', MONEY),
  [`GET ${V}/money/tds/26q`]: m('payments', 'see the 26Q'),
  [`GET ${V}/money/gst/estimate`]: open("the firm's works-contract GST rate on a pre-GST total the caller already holds: a BOQ document prints it"),
  [`GET ${V}/money/tds/challan`]: m('payments', 'see the TDS challan'),

  // ── notifications ──
  // a person's own notifications, whatever their role, zero-role included (T-SEC-081, T-SEC-082)
  [`GET ${V}/notifications`]: open(SELF),
  [`POST ${V}/notifications/:id/read`]: open(SELF),
  [`POST ${V}/notifications/read-all`]: open(SELF),

  // ── projects: the firm's projects ──
  // the switcher on every page and every record name their project from this; the All projects page is gated in the web
  [`GET ${V}/projects`]: m('dashboard', 'see the projects'),
  [`POST ${V}/projects`]: m('projects', 'create a project'),
  // its code, name, client, state and contract value: the header every page under a project draws, for every
  // role given any section of it (N-03). Cost and margin are not in it; they are the rollup's (`projects`)
  [`GET ${V}/projects/:projectId`]: open(EVERY_SCREEN + ": a project's header (with its contract value), drawn on every page under it"),
  [`PATCH ${V}/projects/:projectId`]: m('projects', 'edit project details'),
  [`POST ${V}/projects/:projectId/state`]: m('projects', "change a project's stage"),
  [`DELETE ${V}/projects/:projectId`]: m('projects', 'delete a project'),
  [`GET ${V}/projects/:projectId/team`]: m('project_team', 'see the project team'),
  [`POST ${V}/projects/:projectId/team`]: ma('project_team', 'manage_users', 'change project teams'),
  [`DELETE ${V}/projects/:projectId/team/:principalId`]: ma('project_team', 'manage_users', 'change project teams'),
  // the bill of quantities
  [`GET ${V}/projects/:projectId/boq`]: m('boq', 'see the bill of quantities'),
  [`GET ${V}/projects/:projectId/lead-handover`]: m('projects', 'see what sales handed over'),
  [`POST ${V}/projects/:projectId/boq`]: m('boq', 'add a BOQ line'),
  [`DELETE ${V}/projects/:projectId/boq/:itemId`]: m('boq', 'delete a BOQ line'),
  [`PATCH ${V}/projects/:projectId/boq/:itemId`]: m('boq', 'change a BOQ line'),
  // variations and drawings
  [`GET ${V}/projects/:projectId/change-orders`]: m('change_orders', 'see the variations'),
  [`POST ${V}/projects/:projectId/change-orders`]: m('change_orders', 'raise a variation'),
  // a client's decision raises the contract value: it needs the power, and names who recorded it (RPT-C-28)
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/decide`]: ma('change_orders', 'record_client_decision', "record a client's decision"),
  [`GET ${V}/projects/:projectId/change-orders/:changeOrderId/evidence`]: m('change_orders', "see a variation's evidence"),
  [`PUT ${V}/projects/:projectId/change-orders/:changeOrderId`]: m('change_orders', 'change a variation'),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/revise`]: m('change_orders', 'revise a variation'),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/withdraw`]: m('change_orders', 'withdraw a variation'),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/submit`]: m('change_orders', 'send a variation'),
  [`GET ${V}/projects/change-orders/unsigned`]: m('change_orders', 'see unsigned variations'),
  [`GET ${V}/projects/:projectId/drawings`]: m('design_build', 'see the drawings'),
  [`POST ${V}/projects/:projectId/drawings`]: m('design_build', 'register a drawing'),
  [`POST ${V}/projects/:projectId/drawings/:drawingId/withdraw`]: m('design_build', 'withdraw a drawing'),
  // estimation and takeoff
  [`GET ${V}/projects/:projectId/takeoff`]: m('estimation', 'see the takeoff'),
  [`POST ${V}/projects/:projectId/takeoff`]: m('estimation', 'start a takeoff sheet'),
  [`PUT ${V}/projects/:projectId/takeoff/:sheetId/items`]: m('estimation', 'change a takeoff sheet'),
  [`GET ${V}/projects/:projectId/takeoff/:sheetId/summary`]: m('estimation', 'see a takeoff summary'),
  [`GET ${V}/projects/:projectId/takeoff/:sheetId/items`]: m('estimation', 'see a takeoff sheet'),
  [`GET ${V}/projects/estimation/items`]: m('estimation', 'see the rate analyses'),
  [`POST ${V}/projects/estimation/items`]: m('estimation', 'save a rate analysis'),
  [`DELETE ${V}/projects/estimation/items/:itemId`]: m('estimation', 'delete a rate analysis'),
  // leads
  [`GET ${V}/projects/leads`]: m('crm', 'see the leads'),
  [`GET ${V}/clients`]: m('projects', 'see the clients'),
  [`POST ${V}/clients`]: m('projects', 'add a client'),
  [`GET ${V}/clients/:clientId`]: m('projects', 'see a client'),
  [`PATCH ${V}/clients/:clientId`]: m('projects', 'change a client'),
  [`DELETE ${V}/clients/:clientId`]: m('projects', 'delete a client'),
  [`POST ${V}/projects/leads`]: m('crm', 'add a lead'),
  [`DELETE ${V}/projects/leads/:leadId`]: m('crm', 'delete a lead'),
  [`GET ${V}/projects/leads/:leadId`]: m('crm', 'see a lead'),
  [`PATCH ${V}/projects/leads/:leadId`]: m('crm', 'change a lead'),
  [`GET ${V}/projects/leads/:leadId/activities`]: m('crm', "see a lead's activity"),
  [`POST ${V}/projects/leads/:leadId/activities`]: m('crm', 'log an activity'),
  [`GET ${V}/projects/leads/:leadId/contacts`]: m('crm', "see a lead's contacts"),
  [`POST ${V}/projects/leads/:leadId/contacts`]: m('crm', 'add a contact'),
  [`DELETE ${V}/projects/leads/:leadId/contacts/:contactId`]: m('crm', 'remove a contact'),
  [`POST ${V}/projects/leads/:leadId/convert`]: m('crm', 'convert a lead'),
  [`GET ${V}/projects/leads/:leadId/duplicates`]: m('crm', 'see likely duplicates'),
  [`POST ${V}/projects/leads/:leadId/handover`]: m('crm', 'hand a lead over to delivery'),
  [`POST ${V}/projects/leads/:leadId/lost`]: m('crm', 'close a lead as lost'),
  [`POST ${V}/projects/leads/:leadId/merge`]: m('crm', 'merge leads'),
  [`GET ${V}/projects/leads/:leadId/merges`]: m('crm', "see a lead's merges"),
  [`GET ${V}/projects/leads/pipeline-summary`]: m('crm', 'see the pipeline'),

  // ── purchase orders ──
  [`GET ${V}/purchase-orders`]: m('purchase_orders', 'see purchase orders'),
  [`POST ${V}/purchase-orders`]: ma('purchase_orders', 'create_po', 'raise purchase orders'),
  [`GET ${V}/purchase-orders/:id`]: m('purchase_orders', 'see purchase orders'),
  [`PATCH ${V}/purchase-orders/:id`]: ma('purchase_orders', 'create_po', 'change purchase orders'),
  [`DELETE ${V}/purchase-orders/:id`]: ma('purchase_orders', 'create_po', 'delete purchase orders'),
  [`GET ${V}/purchase-orders/:id/approval-steps`]: m('purchase_orders', "see an order's approval steps"),
  // the module, `approve_po` and the stage's role, refused in the engine's one voice by approvals.ts (`mayDecide`)
  // the other chains (J-12): the module the subject lives in, and then the step's role, in the engine (`decisions.ts`), as an
  // order's decision has its module and then its stage's role. A type that is not a chain's subject is the handler's 404
  [`GET ${V}/approvals/waiting`]: open(NARROWED),
  [`GET ${V}/approvals/:entityType/:entityId/steps`]: { byEntity: RECORD_MODULE, what: "see this record's approval steps", otherTypes: 'handler' },
  [`POST ${V}/approvals/:entityType/:entityId/approve`]: { byEntity: RECORD_MODULE, what: 'decide this', otherTypes: 'handler' },
  [`POST ${V}/approvals/:entityType/:entityId/decline`]: { byEntity: RECORD_MODULE, what: 'decide this', otherTypes: 'handler' },
  [`POST ${V}/purchase-orders/:id/approve`]: held(null, 'approve_po', 'approve purchase orders', 'host/src/api/approvals.ts'),
  [`POST ${V}/purchase-orders/:id/decline`]: held(null, 'approve_po', 'decline purchase orders', 'host/src/api/approvals.ts'),
  [`GET ${V}/purchase-orders/:id/document`]: m('purchase_orders', "download an order's document"),
  [`POST ${V}/purchase-orders/:id/document`]: m('purchase_orders', "prepare an order's document"),
  [`GET ${V}/purchase-orders/:id/lines`]: m('purchase_orders', "see an order's lines"),
  [`PATCH ${V}/purchase-orders/:id/number`]: ma('purchase_orders', 'create_po', 'renumber purchase orders'),
  [`GET ${V}/purchase-orders/:id/terms`]: m('purchase_orders', 'see purchase order terms'),
  [`PATCH ${V}/purchase-orders/:id/terms`]: ma('purchase_orders', 'create_po', 'edit purchase order terms'),
  [`POST ${V}/purchase-orders/:id/submit`]: ma('purchase_orders', 'create_po', 'send purchase orders for approval'),
  [`POST ${V}/purchase-orders/:id/cancel`]: ma('purchase_orders', 'create_po', 'cancel purchase orders'),
  [`POST ${V}/purchase-orders/from-boq`]: ma('purchase_orders', 'create_po', 'raise purchase orders'),
  [`GET ${V}/purchase-orders/next-number`]: m('purchase_orders', 'see the next order number'),
  [`POST ${V}/purchase-orders/price`]: ma('purchase_orders', 'create_po', 'price purchase orders'),
  [`GET ${V}/purchase-orders/whoami`]: open(SELF),
  // vendor bills and retention: accounts payable (`approve_payment`; Decisions for the owner, cluster 1)
  [`GET ${V}/purchase-orders/bills`]: m('payments', 'see vendor bills'),
  [`POST ${V}/purchase-orders/bills/:billId/acknowledge`]: ma('payments', 'approve_payment', 'acknowledge vendor bills'),
  [`POST ${V}/purchase-orders/bills/:billId/return`]: ma('payments', 'approve_payment', 'return vendor bills'),
  [`GET ${V}/purchase-orders/bills/ageing`]: m('payments', 'see what is owed to vendors'),
  [`GET ${V}/purchase-orders/bills/:billId`]: m('payments', 'see vendor bills'),
  [`GET ${V}/purchase-orders/retention`]: m('payments', 'see retention'),
  [`POST ${V}/purchase-orders/retention`]: ma('payments', 'approve_payment', 'record retention'),
  // agreed rates
  [`GET ${V}/purchase-orders/rate-contracts`]: m('vendors', 'see agreed rates'),
  [`POST ${V}/purchase-orders/rate-contracts`]: m('vendors', 'record agreed rates'),
  [`DELETE ${V}/purchase-orders/rate-contracts/:contractId`]: m('vendors', 'delete agreed rates'),
  [`GET ${V}/purchase-orders/rate-contracts/:contractId`]: m('vendors', 'see agreed rates'),
  [`PUT ${V}/purchase-orders/rate-contracts/:contractId`]: m('vendors', 'change agreed rates'),
  [`GET ${V}/purchase-orders/rate-deviations`]: m('vendors', 'see rate deviations'),
  // stock
  [`GET ${V}/purchase-orders/stock`]: m('inventory', 'see stock'),
  [`GET ${V}/purchase-orders/stock/costing-policy`]: m('inventory', 'see the stock costing policy'),
  [`POST ${V}/purchase-orders/stock/issues`]: m('inventory', 'issue stock'),
  [`GET ${V}/purchase-orders/stock/items`]: m('inventory', 'see stock items'),
  [`POST ${V}/purchase-orders/stock/items`]: m('inventory', 'define a stock item'),
  [`GET ${V}/purchase-orders/stock/locations`]: m('inventory', 'see stock locations'),
  [`POST ${V}/purchase-orders/stock/locations`]: ma('inventory', 'manage_settings', 'register a stock location'),
  [`POST ${V}/purchase-orders/stock/locations/:locationId/retire`]: ma('inventory', 'manage_settings', 'retire a stock location'),
  [`POST ${V}/purchase-orders/stock/receipts`]: m('inventory', 'record a stock receipt'),
  [`GET ${V}/purchase-orders/stock/receivable-lines`]: m('inventory', 'see what can be received'),
  [`POST ${V}/purchase-orders/stock/receipts/:movementId/check-in`]: m('inventory', 'check in a stock receipt'),
  [`GET ${V}/purchase-orders/stock/receipts/awaiting`]: m('inventory', 'see receipts waiting to be checked in'),
  [`POST ${V}/purchase-orders/stock/transfers`]: m('inventory', 'transfer stock'),
  // vendors
  [`GET ${V}/purchase-orders/vendors`]: m('vendors', 'see vendors'),
  [`POST ${V}/purchase-orders/vendors`]: m('vendors', 'register vendors'),
  [`DELETE ${V}/purchase-orders/vendors/:vendorId`]: m('vendors', 'delete vendors'),
  [`GET ${V}/purchase-orders/vendors/:vendorId`]: m('vendors', 'see vendors'),
  [`PATCH ${V}/purchase-orders/vendors/:vendorId`]: m('vendors', 'change vendors'),
  [`PUT ${V}/purchase-orders/vendors/:vendorId/tds-profile`]: ma('vendors', 'approve_payment', "change a vendor's TDS profile"),
  [`GET ${V}/purchase-orders/vendors/:vendorId/transporter-declarations`]: m('vendors', "see a vendor's transporter declarations"),
  [`POST ${V}/purchase-orders/vendors/:vendorId/transporter-declarations`]: ma('vendors', 'approve_payment', 'record transporter declarations'),

  // ── records ──
  [`GET ${V}/records/:entityType/:entityId/comments`]: { byEntity: RECORD_MODULE, what: 'see the comments on this record', otherTypes: 'handler' },
  [`POST ${V}/records/:entityType/:entityId/comments`]: { byEntity: RECORD_MODULE, what: 'comment on this record', otherTypes: 'handler' },

  // ── rollups ──
  [`GET ${V}/rollups/projects`]: m('projects', "see the projects' figures"),
  [`GET ${V}/rollups/rate-analysis`]: m('estimation', 'see the rate analysis'),
  [`GET ${V}/rollups/rate-library`]: m('estimation', 'see the rate library'),

  // ── settings: reads every screen needs are open; writes need the power ──
  // who signs for one project, for the Overview's Team card: the project's, not the client directory (RPT-C-12)
  [`GET ${V}/projects/:projectId/signatories`]: m('projects', 'see who signs for the project'),
  [`GET ${V}/settings/client-accounts`]: ma('client_billing', 'manage_users', 'see client access'),
  [`POST ${V}/settings/client-accounts/:principalId/projects`]: held('client_billing', 'manage_users', 'change who sees what', PEOPLE),
  [`DELETE ${V}/settings/client-accounts/:principalId/projects/:projectId`]: held('client_billing', 'manage_users', 'change who sees what', PEOPLE),
  [`GET ${V}/settings/company`]: open(EVERY_SCREEN + ': the company name and registration every document prints'),
  [`PUT ${V}/settings/company`]: held(null, 'manage_settings', "change the organisation's details", COMPANY),
  [`GET ${V}/settings/connector-keys`]: a('manage_settings', 'see the Tally connector keys'),
  [`POST ${V}/settings/connector-keys`]: a('manage_settings', 'issue a Tally connector key'),
  [`DELETE ${V}/settings/connector-keys/:keyId`]: a('manage_settings', 'revoke a Tally connector key'),
  [`GET ${V}/settings/modules`]: open(EVERY_SCREEN + ': which optional workflows are on, which every menu reads'),
  [`PUT ${V}/settings/modules/:key`]: held(null, 'manage_settings', 'change which modules are switched on', 'host/src/api/modules.ts'),
  [`GET ${V}/settings/number-series`]: open(EVERY_SCREEN + ': how the next document number reads'),
  [`PUT ${V}/settings/number-series/:moduleType`]: held(null, 'manage_settings', 'change how documents are numbered', 'host/src/api/number-series.ts'),
  [`GET ${V}/settings/operational`]: open(EVERY_SCREEN + ': the working week and thresholds the screens use'),
  [`PUT ${V}/settings/operational`]: held(null, 'manage_settings', 'change the operational defaults', COMPANY),
  // the staff directory with addresses (RPT-C-12): the top bar reads `GET /identity/me`, a picker `/shell/colleagues`
  [`GET ${V}/settings/people`]: a('manage_users', 'see the people directory'),
  [`POST ${V}/settings/invitations/:inviteId/withdraw`]: a('manage_users', 'withdraw an invitation'),
  [`POST ${V}/settings/people/:principalId/roles`]: a('manage_users', 'give a person a role'),
  [`DELETE ${V}/settings/people/:principalId/roles/:roleKey`]: a('manage_users', 'take a role from a person'),
  [`POST ${V}/settings/people/:principalId/disable`]: a('manage_users', 'disable a person'),
  [`POST ${V}/settings/people/:principalId/enable`]: a('manage_users', 'let a disabled person back in'),
  [`POST ${V}/settings/tax/statutory-values`]: held(null, 'manage_settings', 'change the statutory values', COMPANY),
  [`GET ${V}/settings/tax-setup`]: open(EVERY_SCREEN + ': whether the tax answers are complete, which the money screens show'),
  [`PUT ${V}/settings/tax-setup`]: held(null, 'manage_settings', 'change the answers about your business', COMPANY),
  [`POST ${V}/settings/tax-setup/complete`]: held(null, 'manage_settings', 'change the tax review', COMPANY),
  [`GET ${V}/settings/terminology`]: open(EVERY_SCREEN + ': the words the tenant uses'),
  [`PUT ${V}/settings/terminology`]: held(null, 'manage_settings', 'change the words this organisation uses', COMPANY),
  [`GET ${V}/settings/trade-packages`]: open(EVERY_SCREEN + ': the trades every BOQ, rate and order picker offers'),
  [`POST ${V}/settings/trade-packages`]: held(null, 'manage_settings', 'change the trade list', TRADES),
  [`PUT ${V}/settings/trade-packages/:tradePackageId`]: held(null, 'manage_settings', 'change the trade list', TRADES),
  [`GET ${V}/settings/vendor-accounts`]: ma('vendors', 'manage_users', 'see vendor access'),
  [`POST ${V}/settings/vendor-accounts/:principalId/vendors`]: held('vendors', 'manage_users', 'change who sees what', PEOPLE),
  [`DELETE ${V}/settings/vendor-accounts/:principalId/vendors/:vendorId`]: held('vendors', 'manage_users', 'change who sees what', PEOPLE),

  // ── shell: the frame every page draws ──
  [`GET ${V}/shell/colleagues`]: open(SELF + ': the person and the staff on their own project teams (`shell.ts`)'),
  [`GET ${V}/shell/names`]: open('names for the staff ids a screen already holds, never a list of people (`shell.ts`)'),
  [`GET ${V}/shell/counts`]: open(NARROWED + ': each count is for a module the caller reaches'),
  [`GET ${V}/shell/history`]: open(SELF),
  [`POST ${V}/shell/history`]: open(SELF),
  [`GET ${V}/shell/my-projects`]: open(SELF),
  [`GET ${V}/shell/preferences`]: open(SELF),
  [`PATCH ${V}/shell/preferences`]: open(SELF),
  [`GET ${V}/shell/quick-create`]: open(NARROWED + ' (`shell.ts`, by module and action)'),
  [`GET ${V}/shell/search`]: open(NARROWED + ' (`shell.ts`, by module)'),
  [`GET ${V}/shell/views`]: open(SELF),
  [`POST ${V}/shell/views`]: open(SELF),
  [`DELETE ${V}/shell/views/:viewId`]: open(SELF),

  // ── site ──
  [`GET ${V}/siteops/daily-reports`]: m('operations', 'see daily reports'),
  [`POST ${V}/siteops/daily-reports`]: m('operations', 'file a daily report'),
  [`POST ${V}/siteops/daily-reports/:reportId/submit`]: m('operations', 'file a daily report'),
  [`POST ${V}/siteops/imprest`]: m('site_controls', 'request imprest'),
  [`POST ${V}/siteops/imprest/:imprestId/decline`]: ma('site_controls', 'approve_payment', 'decline imprest'),
  [`POST ${V}/siteops/imprest/:imprestId/reconcile`]: m('site_controls', 'reconcile imprest'),
  [`POST ${V}/siteops/imprest/:imprestId/sanction`]: ma('site_controls', 'approve_payment', 'sanction imprest'),
  [`GET ${V}/siteops/imprest/:projectId`]: m('site_controls', 'see imprest'),
  [`GET ${V}/siteops/issues`]: m('operations', 'see site issues'),
  [`POST ${V}/siteops/issues`]: m('operations', 'raise a site issue'),
  [`POST ${V}/siteops/issues/:issueId/resolve`]: m('operations', 'resolve a site issue'),
  [`POST ${V}/siteops/measurements`]: m('site_controls', 'record a measurement'),
  [`GET ${V}/siteops/measurements/:projectId`]: m('site_controls', 'see measurements'),
  [`GET ${V}/siteops/recce/:recceId`]: m('site_controls', 'see a recce'),
  [`POST ${V}/siteops/recces`]: m('site_controls', 'record a recce'),
  [`POST ${V}/siteops/recce/:recceId/submit`]: m('site_controls', 'submit a recce'),
  [`POST ${V}/siteops/recce/:recceId/approve`]: m('site_controls', 'approve a recce'),
  [`GET ${V}/siteops/recces/:projectId`]: m('site_controls', 'see the recces'),
  [`GET ${V}/siteops/today`]: m('operations', "see today on site"),
  [`GET ${V}/siteops/weekly/:projectId`]: m('operations', 'see the weekly report'),

  // ── tenancy ──
  [`GET ${V}/tenancy/settings`]: open(EVERY_SCREEN + ": the tenant's own configuration"),

  // ── today ──
  // each figure answers to the module it is read from, not to Today: a figure from a module the role does not reach
  // is that module read by another name. The hero and the weekly series mix modules, so their handlers leave out
  // what the caller does not reach (`today.ts`); the setup card is six done-or-not steps, no figure.
  [`GET ${V}/today/blocked-approvals`]: m('purchase_orders', 'see the orders waiting for approval'),
  [`GET ${V}/today/cash-against-payables`]: m('payments', "see this week's payables"),
  [`GET ${V}/today/hero`]: m('dashboard', 'see Today'),
  [`GET ${V}/today/margin-at-risk`]: m('projects', 'see the margin at risk'),
  [`GET ${V}/today/setup`]: m('dashboard', 'see Today'),
  [`GET ${V}/today/spend-by-trade`]: m('purchase_orders', 'see spend by trade'),
  [`GET ${V}/today/weekly`]: m('dashboard', 'see Today'),

  // ── workflow ──
  [`GET ${V}/workflow/audit`]: a('manage_settings', 'see the activity log'),
  [`GET ${V}/workflow/chains`]: open(EVERY_SCREEN + ': the approval steps an order and its approvals pane name'),
  [`PUT ${V}/workflow/chains/:entityType`]: held(null, 'manage_settings', 'change an approval chain', 'host/src/api/chains.ts'),
  [`GET ${V}/workflow/documents`]: m('documents', 'see documents'),
  [`POST ${V}/workflow/documents`]: ma('documents', 'upload_document', 'upload documents'),
  [`DELETE ${V}/workflow/documents/:documentId`]: ma('documents', 'delete_document', 'delete documents'),
  [`GET ${V}/workflow/documents/:documentId/download`]: m('documents', 'download documents'),
  [`POST ${V}/workflow/documents/uploads`]: ma('documents', 'upload_document', 'upload documents'),
  [`GET ${V}/workflow/history/:entityType/:entityId`]: { byEntity: RECORD_MODULE, what: "see this record's approval history", otherTypes: 'refuse' },
  [`GET ${V}/workflow/tasks`]: m('dashboard', 'see tasks'),
  [`POST ${V}/workflow/tasks`]: m('dashboard', 'create tasks'),
  [`DELETE ${V}/workflow/tasks/:taskId`]: m('dashboard', 'delete tasks'),
  [`PATCH ${V}/workflow/tasks/:taskId`]: m('dashboard', 'change tasks'),

  // ── hrms ──
  [`GET ${V}/hrms/bootstrap`]: m('projects', 'open HRMS workspace'),
  [`GET ${V}/hrms/dashboard-kpis`]: m('projects', 'see HRMS dashboard KPIs'),
  [`GET ${V}/hrms/absent-report`]: m('projects', 'see absent employee report'),
  [`GET ${V}/hrms/org-chart`]: m('projects', 'see org chart'),
  [`GET ${V}/hrms/departments`]: m('projects', 'see departments'),
  [`POST ${V}/hrms/departments`]: ma('projects', 'manage_users', 'manage departments'),
  [`GET ${V}/hrms/employees`]: m('projects', 'see employees'),
  [`POST ${V}/hrms/employees`]: ma('projects', 'manage_users', 'manage employees'),
  [`PUT ${V}/hrms/employees/:id`]: ma('projects', 'manage_users', 'manage employees'),
  [`DELETE ${V}/hrms/employees/:id`]: ma('projects', 'manage_users', 'delete employees'),
  [`POST ${V}/hrms/employees/:id/separate`]: ma('projects', 'manage_users', 'separate employees'),
  [`GET ${V}/hrms/employees/:id/availability`]: m('projects', 'check employee availability'),
  [`GET ${V}/hrms/onboarding-tasks`]: m('projects', 'see onboarding tasks'),
  [`POST ${V}/hrms/onboarding-tasks`]: m('projects', 'manage onboarding tasks'),
  [`PATCH ${V}/hrms/onboarding-tasks/:id`]: m('projects', 'manage onboarding tasks'),
  [`DELETE ${V}/hrms/onboarding-tasks/:id`]: m('projects', 'manage onboarding tasks'),
  [`GET ${V}/hrms/documents`]: m('projects', 'see employee documents'),
  [`POST ${V}/hrms/documents`]: m('projects', 'manage employee documents'),
  [`POST ${V}/hrms/documents/:id/verify`]: m('projects', 'verify employee documents'),
  [`DELETE ${V}/hrms/documents/:id`]: m('projects', 'manage employee documents'),
  [`GET ${V}/hrms/letters`]: m('projects', 'see HR letters'),
  [`POST ${V}/hrms/letters`]: m('projects', 'generate HR letters'),
  [`DELETE ${V}/hrms/letters/:id`]: m('projects', 'manage HR letters'),
  [`GET ${V}/hrms/shifts`]: m('projects', 'see shifts'),
  [`POST ${V}/hrms/shifts`]: m('projects', 'manage shifts'),
  [`PUT ${V}/hrms/shifts/:id`]: m('projects', 'manage shifts'),
  [`DELETE ${V}/hrms/shifts/:id`]: m('projects', 'manage shifts'),
  [`GET ${V}/hrms/holidays`]: m('projects', 'see holidays'),
  [`POST ${V}/hrms/holidays`]: m('projects', 'manage holidays'),
  [`DELETE ${V}/hrms/holidays/:id`]: m('projects', 'manage holidays'),
  [`GET ${V}/hrms/leave-types`]: m('projects', 'see leave types'),
  [`POST ${V}/hrms/leave-types`]: m('projects', 'manage leave types'),
  [`GET ${V}/hrms/leave-balances`]: m('projects', 'see leave balances'),
  [`GET ${V}/hrms/leaves`]: m('projects', 'see leave requests'),
  [`POST ${V}/hrms/leaves`]: m('projects', 'apply for leave'),
  [`POST ${V}/hrms/leaves/:id/review`]: m('projects', 'review leave requests'),
  [`GET ${V}/hrms/comp-off`]: m('projects', 'see comp-off requests'),
  [`POST ${V}/hrms/comp-off`]: m('projects', 'apply for comp-off'),
  [`POST ${V}/hrms/comp-off/:id/review`]: m('projects', 'review comp-off requests'),
  [`GET ${V}/hrms/attendance`]: m('projects', 'see attendance'),
  [`POST ${V}/hrms/attendance`]: m('projects', 'mark attendance'),
  [`POST ${V}/hrms/attendance/punch`]: m('projects', 'punch attendance with photo and location'),
  [`GET ${V}/hrms/attendance/monthly`]: m('projects', 'see monthly attendance'),
  [`POST ${V}/hrms/attendance/monthly/lock`]: m('projects', 'lock monthly attendance'),
  [`GET ${V}/hrms/attendance/regularizations`]: m('projects', 'see attendance regularization requests'),
  [`POST ${V}/hrms/attendance/regularizations/:id/review`]: m('projects', 'review attendance regularization requests'),
  // Employee self-service (/hrms/me/*) — strictly scoped server-side to caller's own employee record
  [`GET ${V}/hrms/me/bootstrap`]: open(SELF),
  [`GET ${V}/hrms/me/attendance`]: open(SELF),
  [`POST ${V}/hrms/me/attendance/punch`]: open(SELF),
  [`POST ${V}/hrms/me/attendance/regularize`]: open(SELF),
  [`GET ${V}/hrms/me/expenses`]: open(SELF),
  [`POST ${V}/hrms/me/expenses`]: open(SELF),
  [`GET ${V}/hrms/me/documents`]: open(SELF),
  [`POST ${V}/hrms/me/documents`]: open(SELF),
  [`GET ${V}/hrms/me/salary`]: open(SELF),
  [`GET ${V}/hrms/me/announcements`]: open(SELF),
  [`GET ${V}/hrms/expenses`]: m('projects', 'see expense claims'),
  [`POST ${V}/hrms/expenses`]: m('projects', 'submit expense claims'),
  [`POST ${V}/hrms/expenses/:id/review`]: m('projects', 'review expense claims'),
  [`DELETE ${V}/hrms/expenses/:id`]: m('projects', 'delete expense claims'),
  [`GET ${V}/hrms/salary-structures`]: ma('payments', 'approve_payment', 'see salary structures'),
  [`POST ${V}/hrms/salary-structures`]: ma('payments', 'approve_payment', 'manage salary structures'),
  [`GET ${V}/hrms/payroll-adjustments`]: ma('payments', 'approve_payment', 'see payroll adjustments'),
  [`POST ${V}/hrms/payroll-adjustments`]: ma('payments', 'approve_payment', 'manage payroll adjustments'),
  [`DELETE ${V}/hrms/payroll-adjustments/:id`]: ma('payments', 'approve_payment', 'manage payroll adjustments'),
  [`GET ${V}/hrms/payslips`]: ma('payments', 'approve_payment', 'see payslips'),
  [`POST ${V}/hrms/payslips/generate`]: ma('payments', 'approve_payment', 'generate payslips'),
  [`POST ${V}/hrms/payslips/:id/status`]: ma('payments', 'approve_payment', 'manage payslip status'),
  [`GET ${V}/hrms/tax-declarations`]: ma('payments', 'approve_payment', 'see tax declarations'),
  [`POST ${V}/hrms/tax-declarations`]: m('projects', 'submit tax declarations'),
  [`POST ${V}/hrms/tax-declarations/:id/review`]: ma('payments', 'approve_payment', 'review tax declarations'),
  [`GET ${V}/hrms/pf-ecr`]: ma('payments', 'approve_payment', 'export PF ECR data'),
  [`GET ${V}/hrms/fnf-settlements`]: ma('payments', 'approve_payment', 'see F&F settlements'),
  [`POST ${V}/hrms/fnf-settlements`]: ma('payments', 'approve_payment', 'manage F&F settlements'),
  [`GET ${V}/hrms/performance`]: m('projects', 'see employee performance'),
  [`GET ${V}/hrms/appraisal-cycles`]: m('projects', 'see appraisal cycles'),
  [`POST ${V}/hrms/appraisal-cycles`]: m('projects', 'manage appraisal cycles'),
  [`GET ${V}/hrms/appraisal-goals`]: m('projects', 'see appraisal goals'),
  [`POST ${V}/hrms/appraisal-goals`]: m('projects', 'manage appraisal goals'),
  [`GET ${V}/hrms/appraisals`]: m('projects', 'see appraisals'),
  [`POST ${V}/hrms/appraisals/review`]: m('projects', 'review appraisals'),
  [`GET ${V}/hrms/loans`]: m('projects', 'see loans and advances'),
  [`POST ${V}/hrms/loans`]: m('projects', 'apply for loans and advances'),
  [`POST ${V}/hrms/loans/:id/review`]: m('projects', 'review loans and advances'),
  [`GET ${V}/hrms/assets`]: m('projects', 'see company assets'),
  [`POST ${V}/hrms/assets`]: m('projects', 'manage company assets'),
  [`DELETE ${V}/hrms/assets/:id`]: m('projects', 'manage company assets'),
  [`GET ${V}/hrms/helpdesk`]: m('projects', 'see HR helpdesk tickets'),
  [`POST ${V}/hrms/helpdesk`]: m('projects', 'create HR helpdesk tickets'),
  [`PATCH ${V}/hrms/helpdesk/:id`]: m('projects', 'manage HR helpdesk tickets'),
  [`GET ${V}/hrms/announcements`]: m('projects', 'see HR announcements'),
  [`POST ${V}/hrms/announcements`]: m('projects', 'manage HR announcements'),
  [`DELETE ${V}/hrms/announcements/:id`]: m('projects', 'manage HR announcements'),
  [`GET ${V}/hrms/settings`]: m('projects', 'see HRMS settings'),
  [`POST ${V}/hrms/settings`]: m('projects', 'manage HRMS settings'),

  // ── command centre & scheduling ──
  [`GET ${V}/projects/command-centre`]: m('projects', 'view the management command centre'),
  [`GET ${V}/projects/templates/commercial-interior`]: m('projects', 'view schedule templates'),
  [`GET ${V}/projects/:projectId/schedule`]: m('projects', 'view project schedule'),
  [`POST ${V}/projects/:projectId/schedule/apply-template`]: m('projects', 'edit project schedule'),
  [`POST ${V}/projects/:projectId/wbs`]: m('projects', 'edit project WBS'),
  [`POST ${V}/projects/:projectId/schedule/activities`]: m('projects', 'edit project schedule'),
  [`PATCH ${V}/projects/:projectId/schedule/activities/:activityId`]: m('projects', 'edit project schedule'),
  [`POST ${V}/projects/:projectId/schedule/dependencies`]: m('projects', 'edit project schedule'),
  [`DELETE ${V}/projects/:projectId/schedule/dependencies/:depId`]: m('projects', 'edit project schedule'),
  [`POST ${V}/projects/:projectId/schedule/baselines`]: m('projects', 'freeze schedule baseline'),
  [`POST ${V}/projects/:projectId/schedule/recalculate`]: m('projects', 'recalculate project schedule'),
  [`GET ${V}/projects/:projectId/schedule/calendar`]: m('projects', 'view project schedule'),
  [`PUT ${V}/projects/:projectId/schedule/calendar`]: m('projects', 'edit project schedule'),
  [`POST ${V}/projects/:projectId/schedule/wizard`]: m('projects', 'edit project schedule'),
  [`GET ${V}/projects/:projectId/schedule/resources`]: m('projects', 'view project schedule'),
  [`GET ${V}/projects/:projectId/schedule/activities/:activityId/readiness`]: m('projects', 'view project schedule'),
  [`GET ${V}/projects/:projectId/reports/progress`]: m('projects', 'view project progress reports'),

  // ── schedule-driven DPR & my tasks ──
  [`GET ${V}/siteops/my-tasks`]: m('operations', 'view assigned tasks'),
  [`GET ${V}/siteops/dpr-sheet`]: m('operations', 'view DPR sheet'),
  [`GET ${V}/siteops/dpr-submissions`]: m('operations', 'view DPR submissions'),
  [`POST ${V}/siteops/dpr-submissions`]: m('operations', 'submit schedule DPR'),
  [`POST ${V}/siteops/dpr-submissions/:id/review`]: m('operations', 'review schedule DPR'),
  [`GET ${V}/siteops/recovery-plans`]: m('operations', 'view delay recovery plans'),
  [`POST ${V}/siteops/recovery-plans`]: m('operations', 'submit delay recovery plan'),

  // ── escalations & report distributions ──
  [`GET ${V}/workflow/escalations/rules`]: m('projects', 'view escalation rules'),
  [`PUT ${V}/workflow/escalations/rules`]: a('manage_settings', 'configure escalation rules'),
  [`POST ${V}/workflow/escalations/sweep`]: m('projects', 'run escalation sweep'),
  [`GET ${V}/workflow/notifications/deliveries`]: a('manage_settings', 'view notification delivery logs'),
  [`GET ${V}/workflow/report-distributions`]: m('projects', 'view report distributions'),
  [`POST ${V}/workflow/report-distributions`]: m('projects', 'configure report distributions'),

  // ── invoice ocr ──
  [`GET ${V}/finance/ocr-invoices`]: m('payments', 'view OCR invoice queue'),
  [`POST ${V}/finance/ocr-invoices`]: m('payments', 'upload OCR invoice'),
  [`POST ${V}/finance/ocr-invoices/:id/review`]: m('payments', 'review OCR invoice'),
};
