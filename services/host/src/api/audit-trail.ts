import type { Context, MiddlewareHandler } from 'hono';
import { tenantOf, txOf, type TenantTx } from '@cog/service-kit';
import { auditRecord, insertAuditRecord } from '@cog/workflow';
import { handlerKey, routeParams } from './authorize.js';

/**
 * The tenant's trail of what was done (RPT-E-3): one row of `workflow.audit_events` for each business action a request
 * performs, naming who did it, to which record, in which request, with the record as it was and as it became.
 *
 * Every write the API answers on `/api/v1` is in `AUDITED` below, by the route that runs it: audited, with the record it
 * changes and how to read it, or exempt, with the reason. A route in neither fails `audit-trail.test.ts`, so a route added
 * later is put on the trail or excused by somebody, never forgotten. The services cannot import workflow, so the trail is
 * written here, after the handler, in the request's own transaction: an action that does not commit leaves no row. An
 * answer that names no record it changed (a finder that finds none) writes none either.
 *
 * The record is read twice from the database, before the handler and after it, in that transaction, rather than taken
 * from the request: what the trail shows is what was stored. A column whose name says it holds a secret, or a tax or bank
 * identifier (`SECRET`), is redacted, since the trail is append-only and kept for years: its value is `[redacted]`, the
 * word `forJsonb` writes for the keys it knows, and `redacted_changed` names those the action changed, so a PAN changing is
 * on the trail and the PAN is not.
 *
 * Writers that were here first keep their own rows, and their routes are exempt so the action is not written twice: the
 * approval engine's decisions, the role-change guard, the people routes, a client's decision on a variation, an
 * agreement's signing (its status route is audited, and skips the request that signed it). An invitation is on the trail
 * as sent; when it makes a role's first holder the ceiling writes `invite.first_holder` beside it, a second fact.
 */

type Row = Record<string, unknown>;

/** Where a value comes from: the path, the request's body, the handler's answer, the tenant, or the record's own id. */
type Source =
  | { readonly param: string }
  | { readonly body: string }
  | { readonly answer: string }
  | { readonly answerIds: string }
  | { readonly tenant: true }
  | { readonly id: true };

/** How the record is read: one row by a key, with rows that hang off it, or a query of its own (its `args`, by default the record's id as `$1`). */
type Snapshot =
  | {
      readonly table: string;
      readonly key: string;
      /** A uuid key is checked before it is asked for: Postgres refusing a cast aborts the request's transaction. */
      readonly text?: true;
      readonly children?: ReadonlyArray<{ readonly as: string; readonly table: string; readonly key: string } | { readonly as: string; readonly sql: string }>;
    }
  | { readonly sql: string; readonly args?: readonly Source[]; readonly many?: true; readonly text?: true };

/** How the record's id is found when no single source holds it. */
type Finder =
  /** A query after the handler (or before, for a record the handler removes), its arguments from the request. */
  | { readonly find: string; readonly args: readonly Source[]; readonly when: 'before' | 'after'; readonly text?: true }
  /**
   * The row the handler added under a parent: the ids under it before, against the ids after that this transaction wrote
   * (`created_at` is the transaction's `now()`), so a row another request commits in between is not named as this one.
   */
  | { readonly created: string; readonly under: string; readonly of: Source };

interface Audited {
  readonly type: string;
  readonly verb: string;
  readonly id: Source | Finder;
  readonly snap: Snapshot;
  /** A request this route answers that another writer has already put on the trail. */
  readonly skip?: (before: Row | null, after: Row | null) => boolean;
}

interface Exempt {
  readonly exempt: string;
}

const V = '/api/v1';

const P = (param: string): Source => ({ param });
const A = (answer = 'id'): Source => ({ answer });
const B = (body: string): Source => ({ body });
const TENANT: Source = { tenant: true };
const ID: Source = { id: true };

/** One row by its id, with what hangs off it. */
function row(table: string, children: NonNullable<Extract<Snapshot, { table: string }>['children']> = []): Snapshot {
  return { table, key: 'id', children };
}
/** The tenant's one row of a table. */
const single = (table: string): Snapshot => ({ table, key: 'tenant_id' });
const under = (as: string, table: string, key: string): { as: string; table: string; key: string } => ({ as, table, key });

const audited = (type: string, verb: string, id: Source | Finder, snap: Snapshot, skip?: Audited['skip']): Audited =>
  skip === undefined ? { type, verb, id, snap } : { type, verb, id, snap, skip };
const exempt = (reason: string): Exempt => ({ exempt: reason });

const ENGINE = "the approval engine writes the decision's own row (`recordApproval`)";
const ROLE_GUARD = 'the role-change guard writes the change (`role-change-guard.ts`)';
const PEOPLE = 'the people routes write their own rows (`people.ts`)';
const OWN = "a person's own inbox and screen, which change no business record";
const CONNECTOR_KEYS = 'the connector-key routes write their own records, with the prefix and never the key (`connector-keys.ts`)';

const AGREEMENT_OF_PROJECT: Finder = {
  find: 'SELECT id::text AS id FROM projects.commercial_agreements WHERE project_id = $1',
  args: [P('projectId')],
  when: 'after',
};
const BRIEF_OF_PROJECT: Finder = { find: 'SELECT id::text AS id FROM projects.client_briefs WHERE project_id = $1', args: [P('projectId')], when: 'before' };
const AGREEMENT = row('projects.commercial_agreements', [under('stages', 'projects.agreement_stages', 'agreement_id')]);
const DELIVERABLE = row('projects.design_deliverables', [under('reviews', 'projects.design_reviews', 'deliverable_id')]);
const ORDER = row('procurement.purchase_orders', [under('lines', 'procurement.purchase_order_lines', 'purchase_order_id')]);
const RATE_CONTRACT = row('procurement.rate_contracts', [under('items', 'procurement.rate_contract_items', 'contract_id')]);
const LEAD = row('projects.leads');
const MEMBER: Snapshot = {
  sql: 'SELECT * FROM projects.project_members WHERE principal_id = $1 AND project_id = $2',
  args: [ID, P('projectId')],
};
const LINK = (subject: Source): Finder => ({
  find: 'SELECT id::text AS id FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2',
  args: [P('principalId'), subject],
  when: 'before',
});
/** A grant of a link that was already there grants nothing (`linkPrincipal` keeps the one it finds). */
const ALREADY_LINKED: Audited['skip'] = (before) => before !== null;
const MOVEMENT_ADDED: Finder = { created: 'procurement.stock_movements', under: 'stock_item_id', of: B('stockItemId') };

export const AUDITED: Readonly<Record<string, Audited | Exempt>> = {
  // ---------------------------------------------------------------- design-build
  [`PUT ${V}/design-build/agreement/projects/:projectId`]: audited('commercial_agreement', 'saved', { ...AGREEMENT_OF_PROJECT, when: 'before' }, AGREEMENT),
  [`PUT ${V}/design-build/agreement/projects/:projectId/stages`]: audited('commercial_agreement', 'stages_saved', { ...AGREEMENT_OF_PROJECT, when: 'before' }, AGREEMENT),
  // signing is `commercial_agreement.signed`, written by `auditAgreementSigned` with what the contract became
  [`POST ${V}/design-build/agreement/projects/:projectId/status`]: audited('commercial_agreement', 'status_changed', { ...AGREEMENT_OF_PROJECT, when: 'before' }, AGREEMENT, (_b, a) => a?.['status'] === 'signed'),
  [`PUT ${V}/design-build/brief/:briefId/rooms`]: audited('brief_room', 'saved', A(), row('projects.brief_rooms')),
  [`DELETE ${V}/design-build/brief/:briefId/rooms/:roomId`]: audited('brief_room', 'removed', P('roomId'), row('projects.brief_rooms')),
  [`POST ${V}/design-build/brief/:briefId/rooms/:roomId/rename`]: audited('brief_room', 'renamed', P('roomId'), row('projects.brief_rooms')),
  [`POST ${V}/design-build/brief/:briefId/statements`]: audited('brief_statement', 'added', A(), row('projects.brief_statements')),
  [`DELETE ${V}/design-build/brief/:briefId/statements/:statementId`]: audited('brief_statement', 'removed', P('statementId'), row('projects.brief_statements')),
  [`POST ${V}/design-build/brief/:briefId/status`]: audited('client_brief', 'status_changed', P('briefId'), row('projects.client_briefs')),
  [`PUT ${V}/design-build/brief/projects/:projectId`]: audited('client_brief', 'saved', BRIEF_OF_PROJECT, row('projects.client_briefs')),
  [`POST ${V}/design-build/client-actions/projects/:projectId`]: audited('client_decision', 'recorded', A(), row('projects.client_decisions')),
  [`POST ${V}/design-build/deliverables/:deliverableId/review`]: audited('design_deliverable', 'reviewed', P('deliverableId'), DELIVERABLE),
  [`POST ${V}/design-build/deliverables/:deliverableId/submit`]: audited('design_deliverable', 'submitted', P('deliverableId'), DELIVERABLE),
  [`POST ${V}/design-build/deliverables/projects/:projectId`]: audited('design_deliverable', 'added', A(), DELIVERABLE),
  [`POST ${V}/design-build/handover/items/:itemId/rectify`]: audited('handover_item', 'rectified', P('itemId'), row('projects.handover_items')),
  // the handover moves the project too (CF-PRJ-06): its state is on the entry beside the record
  [`POST ${V}/design-build/handover/projects/:projectId/issue`]: audited('handover_record', 'issued', A(), row('projects.handover_records', [
    { as: 'project', sql: 'SELECT p.id, p.code, p.state, p.handed_over_on FROM projects.projects p JOIN projects.handover_records h ON h.project_id = p.id WHERE h.id = $1' },
  ])),
  [`POST ${V}/design-build/handover/projects/:projectId/items`]: audited('handover_item', 'added', A(), row('projects.handover_items')),
  [`POST ${V}/design-build/joinery/projects/:projectId`]: audited('joinery_package', 'added', A(), row('projects.joinery_packages', [under('stages', 'projects.joinery_stages', 'package_id')])),
  [`POST ${V}/design-build/joinery/stages/:stageId/complete`]: audited('joinery_stage', 'completed', P('stageId'), row('projects.joinery_stages')),
  [`POST ${V}/design-build/milestones/:milestoneId/progress`]: audited('delivery_milestone', 'progressed', P('milestoneId'), row('projects.delivery_milestones')),
  [`POST ${V}/design-build/milestones/projects/:projectId`]: audited('delivery_milestone', 'added', A(), row('projects.delivery_milestones')),
  [`POST ${V}/design-build/selections/:selectionId/decide`]: audited('room_selection', 'decided', P('selectionId'), row('projects.room_selections')),
  [`POST ${V}/design-build/selections/:selectionId/revise`]: audited('room_selection', 'revised', P('selectionId'), row('projects.room_selections')),
  [`POST ${V}/design-build/selections/:selectionId/substitutions`]: audited('selection_substitution', 'proposed', A(), row('projects.selection_substitutions')),
  [`POST ${V}/design-build/selections/projects/:projectId`]: audited('room_selection', 'added', A(), row('projects.room_selections')),
  // an approval moves the selection's price and lead time and raises a variation for the difference (J-09): both on the
  // entry. The variation is the one created in this request's transaction (`created_at = now()`, the transaction's start),
  // so the snapshot before the handler has none and the one after names exactly what this decision raised
  [`POST ${V}/design-build/substitutions/:substitutionId/decide`]: audited('selection_substitution', 'decided', P('substitutionId'), row('projects.selection_substitutions', [
    { as: 'selection', sql: 'SELECT s.id, s.model_sku, s.unit_price_paise, s.lead_time_weeks FROM projects.room_selections s JOIN projects.selection_substitutions x ON x.tenant_id = s.tenant_id AND x.selection_id = s.id WHERE x.id = $1' },
    { as: 'variation', sql: 'SELECT co.id, co.number, co.cost_impact FROM projects.change_orders co JOIN projects.room_selections s ON s.tenant_id = co.tenant_id AND s.project_id = co.project_id JOIN projects.selection_substitutions x ON x.tenant_id = s.tenant_id AND x.selection_id = s.id WHERE x.id = $1 AND co.created_at = now()' },
  ])),
  [`POST ${V}/design-build/timesheets/projects/:projectId`]: audited('design_timesheet', 'recorded', A(), row('projects.design_timesheets')),
  [`POST ${V}/design-build/warranty/:caseId/decide`]: audited('warranty_case', 'decided', P('caseId'), row('projects.warranty_cases')),
  [`POST ${V}/design-build/warranty/projects/:projectId`]: audited('warranty_case', 'logged', A(), row('projects.warranty_cases')),

  // ---------------------------------------------------------------- settings, people and identity
  [`POST ${V}/finance/tax-rates`]: audited('tax_rate', 'added', A(), row('finance.tax_rates')),
  [`POST ${V}/identity/invites`]: audited(
    'invite',
    'sent',
    { find: 'SELECT id::text AS id FROM identity.invites WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1', args: [B('email')], when: 'after', text: true },
    row('identity.invites'),
  ),
  [`POST ${V}/identity/roles`]: exempt(ROLE_GUARD),
  [`DELETE ${V}/identity/roles/:roleKey`]: exempt(ROLE_GUARD),
  [`PUT ${V}/identity/roles/:roleKey/grants`]: exempt(ROLE_GUARD),
  [`POST ${V}/settings/invitations/:inviteId/withdraw`]: exempt(PEOPLE),
  [`POST ${V}/settings/connector-keys`]: exempt(CONNECTOR_KEYS),
  [`DELETE ${V}/settings/connector-keys/:keyId`]: exempt(CONNECTOR_KEYS),
  [`POST ${V}/settings/people/:principalId/roles`]: exempt(PEOPLE),
  [`DELETE ${V}/settings/people/:principalId/roles/:roleKey`]: exempt(PEOPLE),
  [`POST ${V}/settings/people/:principalId/disable`]: exempt(PEOPLE),
  [`POST ${V}/settings/people/:principalId/enable`]: exempt(PEOPLE),
  [`POST ${V}/settings/client-accounts/:principalId/projects`]: audited('principal_link', 'granted', LINK(B('projectId')), row('identity.principal_links'), ALREADY_LINKED),
  [`DELETE ${V}/settings/client-accounts/:principalId/projects/:projectId`]: audited('principal_link', 'revoked', LINK(P('projectId')), row('identity.principal_links')),
  [`POST ${V}/settings/vendor-accounts/:principalId/vendors`]: audited('principal_link', 'granted', LINK(B('vendorId')), row('identity.principal_links'), ALREADY_LINKED),
  [`DELETE ${V}/settings/vendor-accounts/:principalId/vendors/:vendorId`]: audited('principal_link', 'revoked', LINK(P('vendorId')), row('identity.principal_links')),
  [`PUT ${V}/settings/company`]: audited('company_profile', 'changed', TENANT, single('tenancy.company_profile')),
  [`PUT ${V}/settings/modules/:key`]: audited('module', 'switched', P('key'), {
    // an optional module with no row is off (`tenancy/application/modules.ts`)
    sql: 'SELECT $1::text AS module_key, COALESCE((SELECT enabled FROM tenancy.tenant_modules WHERE module_key = $1), false) AS enabled',
    text: true,
  }),
  [`PUT ${V}/settings/number-series/:moduleType`]: audited('number_series', 'changed', P('moduleType'), { table: 'procurement.number_series', key: 'module_type', text: true }),
  [`PUT ${V}/settings/operational`]: audited('operational_defaults', 'changed', TENANT, single('tenancy.operational_defaults')),
  [`POST ${V}/settings/tax/statutory-values`]: audited('statutory_values', 'added', TENANT, {
    sql: `SELECT (SELECT COALESCE(json_agg(json_build_object('key', key, 'payee_class', payee_class, 'rate_bp', rate_bp, 'effective_from', effective_from, 'status', status) ORDER BY key, payee_class, effective_from), '[]') FROM finance.tax_rates) AS rates,
                 (SELECT COALESCE(json_agg(json_build_object('section', section, 'kind', kind, 'amount', amount::text, 'effective_from', effective_from, 'status', status) ORDER BY section, kind, effective_from), '[]') FROM finance.tds_thresholds) AS thresholds`,
    args: [],
  }),
  [`PUT ${V}/settings/tax-setup`]: audited('tax_setup', 'answers_changed', TENANT, single('tenancy.tax_setup')),
  [`POST ${V}/settings/tax-setup/complete`]: audited('tax_setup', 'review_completed', TENANT, single('tenancy.tax_setup')),
  [`PUT ${V}/settings/terminology`]: audited('terminology', 'changed', TENANT, { sql: 'SELECT term_key, word FROM tenancy.terminology ORDER BY term_key', args: [], many: true }),
  [`POST ${V}/settings/trade-packages`]: audited('trade_package', 'added', A(), row('projects.trade_packages')),
  [`PUT ${V}/settings/trade-packages/:tradePackageId`]: audited('trade_package', 'edited', P('tradePackageId'), row('projects.trade_packages')),
  [`PUT ${V}/workflow/chains/:entityType`]: audited('approval_chain', 'replaced', P('entityType'), {
    sql: `SELECT c.name AS chain, s.name AS stage, s.sequence, s.approver_role, s.min_approvals, s.approval_ceiling_paise
            FROM workflow.approval_chains c JOIN workflow.approval_stages s ON s.chain_id = c.id
           WHERE c.entity_type = $1 AND c.is_active ORDER BY s.sequence`,
    many: true,
    text: true,
  }),

  // ---------------------------------------------------------------- money
  [`POST ${V}/money/bills/:billId/pay`]: audited('vendor_payment', 'paid', A(), row('finance.vendor_payments')),
  [`POST ${V}/money/client-invoices`]: audited('client_invoice', 'raised', A(), row('finance.client_invoices')),
  [`POST ${V}/money/client-invoices/:invoiceId/cancel`]: audited('client_invoice', 'cancelled', P('invoiceId'), row('finance.client_invoices')),
  [`POST ${V}/money/client-invoices/:invoiceId/send`]: audited('client_invoice', 'sent_to_client', P('invoiceId'), row('finance.client_invoices')),
  [`POST ${V}/money/client-invoices/:invoiceId/convert`]: audited('client_invoice', 'converted', A(), row('finance.client_invoices')),
  [`POST ${V}/money/client-invoices/:invoiceId/receipts`]: audited('client_receipt', 'recorded', { created: 'finance.client_receipts', under: 'invoice_id', of: P('invoiceId') }, row('finance.client_receipts')),
  [`POST ${V}/money/retention/:holdingId/release`]: audited('retention_holding', 'released', P('holdingId'), row('procurement.retention_holdings', [
    {
      as: 'released',
      sql: `SELECT p.* FROM finance.vendor_payments p JOIN procurement.retention_holdings h ON h.purchase_order_id = p.purchase_order_id
             WHERE h.id = $1 AND p.kind = 'retention_release' ORDER BY p.created_at`,
    },
  ])),

  // ---------------------------------------------------------------- projects, leads, BOQ and variations
  [`POST ${V}/projects`]: audited('project', 'created', A(), row('projects.projects')),
  [`PATCH ${V}/projects/:projectId`]: audited('project', 'updated', P('projectId'), row('projects.projects')),
  // the move to handed over records the handover (RPT-D-22): the record is on the entry beside the state
  [`POST ${V}/projects/:projectId/state`]: audited('project', 'state_changed', P('projectId'), row('projects.projects', [under('handover', 'projects.handover_records', 'project_id')])),
  [`POST ${V}/projects/:projectId/team`]: audited('project_member', 'added', B('principalId'), MEMBER),
  [`DELETE ${V}/projects/:projectId/team/:principalId`]: audited('project_member', 'removed', P('principalId'), MEMBER),
  // one request adds one or more lines: the row names the first, and holds every line it wrote
  // the lines in the order the answer lists them: one add writes them in one transaction, so created_at ties and an id
  // would order them by chance
  [`POST ${V}/projects/:projectId/boq`]: audited('boq_item', 'added', A('items.0.id'), { sql: 'SELECT * FROM projects.boq_items WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)', args: [{ answerIds: 'items' }], many: true }),
  [`DELETE ${V}/projects/:projectId/boq/:itemId`]: audited('boq_item', 'deleted', P('itemId'), row('projects.boq_items')),
  [`PATCH ${V}/projects/:projectId/boq/:itemId`]: audited('boq_item', 'edited', P('itemId'), row('projects.boq_items')),
  [`POST ${V}/projects/:projectId/change-orders`]: audited('change_order', 'raised', A(), row('projects.change_orders')),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/decide`]: exempt("a client's decision writes its own row (`variation-decision-audit.ts`)"),
  [`PUT ${V}/projects/:projectId/change-orders/:changeOrderId`]: audited('change_order', 'edited', P('changeOrderId'), row('projects.change_orders')),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/revise`]: audited('change_order', 'revised', P('changeOrderId'), row('projects.change_orders')),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/withdraw`]: audited('change_order', 'withdrawn', P('changeOrderId'), row('projects.change_orders')),
  [`POST ${V}/projects/:projectId/change-orders/:changeOrderId/submit`]: audited('change_order', 'submitted', P('changeOrderId'), row('projects.change_orders')),
  [`POST ${V}/projects/:projectId/drawings`]: audited('drawing', 'issued', A(), row('projects.gfc_drawings')),
  [`POST ${V}/projects/:projectId/drawings/:drawingId/withdraw`]: audited('drawing', 'withdrawn', P('drawingId'), row('projects.gfc_drawings')),
  [`POST ${V}/projects/:projectId/takeoff`]: audited('takeoff_sheet', 'created', A(), row('projects.takeoff_sheets')),
  [`PUT ${V}/projects/:projectId/takeoff/:sheetId/items`]: audited('takeoff_sheet', 'items_saved', P('sheetId'), row('projects.takeoff_sheets', [under('items', 'projects.takeoff_items', 'sheet_id')])),
  [`POST ${V}/projects/estimation/items`]: audited('estimation_item', 'added', A(), row('projects.estimation_items')),
  [`DELETE ${V}/projects/estimation/items/:itemId`]: audited('estimation_item', 'deleted', P('itemId'), row('projects.estimation_items')),
  [`POST ${V}/projects/leads`]: audited('lead', 'created', A(), LEAD),
  [`DELETE ${V}/projects/leads/:leadId`]: audited('lead', 'deleted', P('leadId'), LEAD),
  [`PATCH ${V}/projects/leads/:leadId`]: audited('lead', 'edited', P('leadId'), LEAD),
  [`POST ${V}/projects/leads/:leadId/activities`]: audited('lead_activity', 'logged', A(), row('projects.lead_activities')),
  [`POST ${V}/projects/leads/:leadId/contacts`]: audited('lead_contact', 'added', A(), row('projects.lead_contacts')),
  [`DELETE ${V}/projects/leads/:leadId/contacts/:contactId`]: audited('lead_contact', 'removed', P('contactId'), row('projects.lead_contacts')),
  [`POST ${V}/projects/leads/:leadId/convert`]: audited('lead', 'converted', P('leadId'), LEAD),
  [`POST ${V}/projects/leads/:leadId/handover`]: audited('lead', 'handed_over', P('leadId'), row('projects.leads', [
    under('handovers', 'projects.lead_handovers', 'lead_id'),
    { as: 'project', sql: 'SELECT p.id, p.code, p.name FROM projects.projects p JOIN projects.lead_handovers h ON h.project_id = p.id WHERE h.lead_id = $1' },
  ])),
  [`POST ${V}/projects/leads/:leadId/lost`]: audited('lead', 'lost', P('leadId'), LEAD),
  [`POST ${V}/projects/leads/:leadId/merge`]: audited('lead', 'merged', P('leadId'), row('projects.leads', [under('merges', 'projects.lead_merges', 'primary_id')])),

  // ---------------------------------------------------------------- orders, bills, vendors and stock
  [`POST ${V}/purchase-orders`]: audited('purchase_order', 'created', A(), ORDER),
  [`PATCH ${V}/purchase-orders/:id`]: audited('purchase_order', 'edited', P('id'), ORDER),
  [`PATCH ${V}/purchase-orders/:id/terms`]: audited('purchase_order', 'terms_edited', P('id'), ORDER),
  [`DELETE ${V}/purchase-orders/:id`]: audited('purchase_order', 'deleted', P('id'), ORDER),
  [`POST ${V}/approvals/:entityType/:entityId/approve`]: exempt(ENGINE),
  [`POST ${V}/approvals/:entityType/:entityId/decline`]: exempt(ENGINE),
  [`POST ${V}/purchase-orders/:id/approve`]: exempt(ENGINE),
  [`POST ${V}/purchase-orders/:id/decline`]: exempt(ENGINE),
  [`POST ${V}/portal/client/projects/:projectId/invoices/:invoiceId/document`]: audited('client_invoice', 'document_rendered', P('invoiceId'), {
    sql: 'SELECT id, template, template_version, state, requested_by, created_at FROM jobs.document_renders WHERE entity_id = $1 ORDER BY created_at',
    many: true,
  }),
  [`POST ${V}/money/client-invoices/:invoiceId/document`]: audited('client_invoice', 'document_rendered', P('invoiceId'), {
    sql: 'SELECT id, template, template_version, state, requested_by, created_at FROM jobs.document_renders WHERE entity_id = $1 ORDER BY created_at',
    many: true,
  }),
  [`POST ${V}/purchase-orders/:id/document`]: audited('purchase_order', 'document_rendered', P('id'), {
    sql: 'SELECT id, template, template_version, state, requested_by, created_at FROM jobs.document_renders WHERE entity_id = $1 ORDER BY created_at',
    many: true,
  }),
  [`PATCH ${V}/purchase-orders/:id/number`]: audited('purchase_order', 'renumbered', P('id'), ORDER),
  [`POST ${V}/purchase-orders/:id/submit`]: audited('purchase_order', 'submitted', P('id'), ORDER),
  [`POST ${V}/purchase-orders/:id/cancel`]: audited('purchase_order', 'cancelled', P('id'), ORDER),
  [`POST ${V}/purchase-orders/from-boq`]: audited('purchase_order', 'created_from_boq', A(), ORDER),
  [`POST ${V}/purchase-orders/price`]: exempt('it prices an order and stores nothing'),
  [`POST ${V}/purchase-orders/bills/:billId/acknowledge`]: audited('vendor_bill', 'acknowledged', P('billId'), row('procurement.vendor_bills')),
  [`POST ${V}/purchase-orders/bills/:billId/return`]: audited('vendor_bill', 'returned', P('billId'), row('procurement.vendor_bills')),
  [`POST ${V}/purchase-orders/retention`]: audited('retention_holding', 'recorded', A(), row('procurement.retention_holdings')),
  [`POST ${V}/purchase-orders/rate-contracts`]: audited('rate_contract', 'created', A(), RATE_CONTRACT),
  [`DELETE ${V}/purchase-orders/rate-contracts/:contractId`]: audited('rate_contract', 'deleted', P('contractId'), RATE_CONTRACT),
  [`PUT ${V}/purchase-orders/rate-contracts/:contractId`]: audited('rate_contract', 'edited', P('contractId'), RATE_CONTRACT),
  [`POST ${V}/purchase-orders/stock/issues`]: audited('stock_movement', 'issued', MOVEMENT_ADDED, row('procurement.stock_movements')),
  [`POST ${V}/purchase-orders/stock/items`]: audited('stock_item', 'created', A(), row('procurement.stock_items')),
  [`POST ${V}/purchase-orders/stock/locations`]: audited('stock_location', 'created', A(), row('procurement.stock_locations')),
  [`POST ${V}/purchase-orders/stock/locations/:locationId/retire`]: audited('stock_location', 'retired', P('locationId'), row('procurement.stock_locations')),
  [`POST ${V}/purchase-orders/stock/receipts`]: audited('stock_movement', 'received', MOVEMENT_ADDED, row('procurement.stock_movements')),
  [`POST ${V}/purchase-orders/stock/receipts/:movementId/check-in`]: audited('stock_movement', 'checked_in', P('movementId'), row('procurement.stock_movements')),
  [`POST ${V}/purchase-orders/stock/transfers`]: audited('stock_transfer', 'transferred', A('transferId'), { sql: 'SELECT * FROM procurement.stock_movements WHERE transfer_id = $1 ORDER BY kind', many: true }),
  [`POST ${V}/purchase-orders/vendors`]: audited('vendor', 'created', A(), row('procurement.vendors')),
  [`DELETE ${V}/purchase-orders/vendors/:vendorId`]: audited('vendor', 'deleted', P('vendorId'), row('procurement.vendors')),
  [`PATCH ${V}/purchase-orders/vendors/:vendorId`]: audited('vendor', 'edited', P('vendorId'), row('procurement.vendors')),
  [`PUT ${V}/purchase-orders/vendors/:vendorId/tds-profile`]: audited('vendor', 'tds_profile_changed', P('vendorId'), row('procurement.vendors')),
  [`POST ${V}/purchase-orders/vendors/:vendorId/transporter-declarations`]: audited('transporter_declaration', 'recorded', A(), row('procurement.transporter_declarations')),

  // ---------------------------------------------------------------- records, site and the vault
  [`POST ${V}/records/:entityType/:entityId/comments`]: audited('comment', 'added', { created: 'workflow.record_comments', under: 'entity_id', of: P('entityId') }, row('workflow.record_comments')),
  [`POST ${V}/siteops/daily-reports`]: audited('daily_report', 'recorded', A(), row('siteops.daily_reports', [under('manpower', 'siteops.daily_manpower', 'daily_report_id')])),
  [`POST ${V}/siteops/daily-reports/:reportId/submit`]: audited('daily_report', 'filed', P('reportId'), row('siteops.daily_reports')),
  [`POST ${V}/siteops/imprest`]: audited('imprest_request', 'requested', A(), row('siteops.imprest_requests')),
  [`POST ${V}/siteops/imprest/:imprestId/decline`]: exempt(ENGINE),
  [`POST ${V}/siteops/imprest/:imprestId/reconcile`]: audited('imprest_request', 'reconciled', P('imprestId'), row('siteops.imprest_requests')),
  [`POST ${V}/siteops/imprest/:imprestId/sanction`]: exempt(ENGINE),
  [`POST ${V}/siteops/issues`]: audited('site_issue', 'raised', A(), row('siteops.site_issues')),
  [`POST ${V}/siteops/issues/:issueId/resolve`]: audited('site_issue', 'resolved', P('issueId'), row('siteops.site_issues')),
  [`POST ${V}/siteops/measurements`]: audited('measurement', 'recorded', A(), row('siteops.measurement_records')),
  [`POST ${V}/siteops/recces`]: audited('recce', 'recorded', A(), row('siteops.site_recces')),
  [`POST ${V}/siteops/recce/:recceId/submit`]: audited('recce', 'submitted', P('recceId'), row('siteops.site_recces')),
  [`POST ${V}/siteops/recce/:recceId/approve`]: audited('recce', 'approved', P('recceId'), row('siteops.site_recces')),
  [`POST ${V}/workflow/documents`]: audited('document', 'registered', A(), row('workflow.documents')),
  [`DELETE ${V}/workflow/documents/:documentId`]: audited('document', 'deleted', P('documentId'), row('workflow.documents')),
  [`POST ${V}/workflow/documents/uploads`]: exempt('it hands out an upload address; the document is on the trail when it is registered'),
  [`POST ${V}/workflow/tasks`]: audited('task', 'created', A(), row('workflow.tasks')),
  [`DELETE ${V}/workflow/tasks/:taskId`]: audited('task', 'deleted', P('taskId'), row('workflow.tasks')),
  [`PATCH ${V}/workflow/tasks/:taskId`]: audited('task', 'edited', P('taskId'), row('workflow.tasks')),
  [`POST ${V}/exports/:list`]: exempt('the export writes its own row, with what it served (`exports.ts`)'),

  // ---------------------------------------------------------------- a person's own
  [`POST ${V}/notifications/:id/read`]: exempt(OWN),
  [`POST ${V}/notifications/read-all`]: exempt(OWN),
  [`POST ${V}/shell/history`]: exempt(OWN),
  [`PATCH ${V}/shell/preferences`]: exempt(OWN),
  [`POST ${V}/shell/views`]: exempt(OWN),
  [`DELETE ${V}/shell/views/:viewId`]: exempt(OWN),

  // ---------------------------------------------------------------- the portals
  [`POST ${V}/portal/vendor/orders/:orderId/acceptance`]: audited('purchase_order', 'accepted', P('orderId'), row('procurement.purchase_orders', [under('acceptances', 'procurement.purchase_order_acceptances', 'purchase_order_id')])),
  [`POST ${V}/portal/vendor/bills`]: audited('vendor_bill', 'submitted', A(), row('procurement.vendor_bills')),
  // the client's own acknowledgement and decisions on their design (J-08, RPT-D-27): on the trail, in their name
  [`POST ${V}/portal/client/projects/:projectId/brief/:briefId/acknowledge`]: audited('client_brief', 'acknowledged', P('briefId'), row('projects.client_briefs')),
  [`POST ${V}/portal/client/projects/:projectId/deliverables/:deliverableId/review`]: audited('design_deliverable', 'reviewed', P('deliverableId'), DELIVERABLE),
  [`POST ${V}/portal/client/projects/:projectId/selections/:selectionId/decide`]: audited('room_selection', 'decided', P('selectionId'), row('projects.room_selections')),
  [`POST ${V}/portal/client/projects/:projectId/variations/:changeOrderId/decide`]: exempt("a client's decision writes its own row (`variation-decision-audit.ts`)"),

  // ---------------------------------------------------------------- projects, schedule, clients, dpr, ocr, hrms & payment requests
  [`POST ${V}/projects/:projectId/schedule/apply-template`]: exempt('applies a scheduling template into activities'),
  [`POST ${V}/projects/:projectId/wbs`]: audited('wbs_node', 'created', A(), row('projects.wbs_nodes')),
  [`POST ${V}/projects/:projectId/schedule/activities`]: audited('schedule_activity', 'created', A(), row('projects.schedule_activities')),
  [`PATCH ${V}/projects/:projectId/schedule/activities/:activityId`]: audited('schedule_activity', 'edited', P('activityId'), row('projects.schedule_activities')),
  [`POST ${V}/projects/:projectId/schedule/dependencies`]: audited('schedule_dependency', 'created', A(), row('projects.schedule_dependencies')),
  [`DELETE ${V}/projects/:projectId/schedule/dependencies/:depId`]: audited('schedule_dependency', 'deleted', P('depId'), row('projects.schedule_dependencies')),
  [`POST ${V}/projects/:projectId/schedule/baselines`]: audited('schedule_baseline', 'created', A(), row('projects.schedule_baselines')),
  [`POST ${V}/projects/:projectId/schedule/recalculate`]: exempt('recalculates CPM schedule dates in place'),
  [`PUT ${V}/projects/:projectId/schedule/calendar`]: exempt('updates project working calendar and holidays'),
  [`POST ${V}/projects/:projectId/schedule/wizard`]: exempt('generates proposed BOQ-driven project schedule'),
  [`DELETE ${V}/projects/:projectId`]: audited('project', 'deleted', P('projectId'), row('projects.projects')),
  [`POST ${V}/clients`]: audited('client', 'created', A(), row('projects.clients')),
  [`PATCH ${V}/clients/:clientId`]: audited('client', 'edited', P('clientId'), row('projects.clients')),
  [`DELETE ${V}/clients/:clientId`]: audited('client', 'deleted', P('clientId'), row('projects.clients')),
  [`PUT ${V}/workflow/escalations/rules`]: exempt('replaces escalation rules configuration'),
  [`POST ${V}/workflow/escalations/sweep`]: exempt('evaluates and emits escalation notifications'),
  [`POST ${V}/workflow/report-distributions`]: audited('report_distribution', 'saved', A(), row('workflow.report_distributions')),
  [`POST ${V}/siteops/dpr-submissions`]: audited('dpr_submission', 'submitted', A(), row('siteops.dpr_submissions')),
  [`POST ${V}/siteops/dpr-submissions/:id/review`]: audited('dpr_submission', 'reviewed', P('id'), row('siteops.dpr_submissions')),
  [`POST ${V}/siteops/recovery-plans`]: audited('recovery_plan', 'created', A(), row('siteops.recovery_plans')),
  [`POST ${V}/finance/ocr-invoices`]: audited('ocr_invoice', 'queued', A(), row('finance.ocr_extractions')),
  [`POST ${V}/finance/ocr-invoices/:id/review`]: audited('ocr_invoice', 'reviewed', P('id'), row('finance.ocr_extractions')),
  [`POST ${V}/money/payment-requests`]: audited('payment_request', 'created', A(), row('finance.payment_requests')),
  [`POST ${V}/money/payment-requests/:requestId/decide`]: audited('payment_request', 'decided', P('requestId'), row('finance.payment_requests')),
  [`POST ${V}/money/payment-requests/:requestId/remit`]: audited('payment_request', 'remitted', P('requestId'), row('finance.payment_requests')),
  [`POST ${V}/money/payment-requests/:requestId/post`]: audited('payment_request', 'posted', P('requestId'), row('finance.payment_requests')),
  [`PATCH ${V}/money/payment-requests/:requestId`]: audited('payment_request', 'edited', P('requestId'), row('finance.payment_requests')),
  [`POST ${V}/money/projects/:projectId/inflows`]: audited('client_inflow', 'recorded', A(), row('finance.client_inflows')),

  // ---------------------------------------------------------------- hrms
  [`POST ${V}/hrms/departments`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/employees`]: exempt('hrms module manages its own audit trail'),
  [`PUT ${V}/hrms/employees/:id`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/employees/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/employees/:id/separate`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/onboarding-tasks`]: exempt('hrms module manages its own audit trail'),
  [`PATCH ${V}/hrms/onboarding-tasks/:id`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/onboarding-tasks/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/documents`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/documents/:id/verify`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/documents/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/letters`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/letters/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/shifts`]: exempt('hrms module manages its own audit trail'),
  [`PUT ${V}/hrms/shifts/:id`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/shifts/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/holidays`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/holidays/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/leave-types`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/leaves`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/leaves/:id/review`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/comp-off`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/comp-off/:id/review`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/attendance`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/attendance/monthly/lock`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/expenses`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/expenses/:id/review`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/expenses/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/salary-structures`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/payroll-adjustments`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/payroll-adjustments/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/payslips/generate`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/payslips/:id/status`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/tax-declarations`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/tax-declarations/:id/review`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/fnf-settlements`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/appraisal-cycles`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/appraisal-goals`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/appraisals/review`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/loans`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/loans/:id/review`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/assets`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/assets/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/helpdesk`]: exempt('hrms module manages its own audit trail'),
  [`PATCH ${V}/hrms/helpdesk/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/announcements`]: exempt('hrms module manages its own audit trail'),
  [`DELETE ${V}/hrms/announcements/:id`]: exempt('hrms module manages its own audit trail'),
  [`POST ${V}/hrms/settings`]: exempt('hrms module manages its own audit trail'),
};

/**
 * Column names that say a secret, a hash, or a tax or bank identifier lives there: withheld from the trail. By the name's
 * end, so a flag about one is kept (`pan_inoperative`, the 206AA switch; `transporter_pan_declared`), and a bank's name is.
 */
const SECRET = /(^|_)(pan|gstin|tan|cin|ifsc|aadhaar|account_number|account_no)$|password|hash|token|secret/i;
const WITHHELD = '[redacted]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** A row as the trail keeps it: no tenant column (the trail is the tenant's), every `SECRET` withheld, no binary. */
export function cleaned(record: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'tenant_id') continue;
    if (SECRET.test(key)) out[key] = value === null || value === undefined ? null : WITHHELD;
    else out[key] = value instanceof Uint8Array ? '[binary]' : Array.isArray(value) ? value.map((x) => (typeof x === 'object' && x !== null && !(x instanceof Date) ? cleaned(x as Row) : x)) : value;
  }
  return out;
}

/** The withheld columns of a record the action changed: named, so the change is on the trail and the value is not. */
export function withheldChanged(before: Row | null, after: Row | null): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})].filter((k) => SECRET.test(k)));
  return [...keys].filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after?.[k] ?? null)).sort();
}

interface Request {
  readonly c: Context;
  readonly params: Readonly<Record<string, string>>;
  body: Row | undefined;
  answer: unknown;
}

function at(value: unknown, path: string): unknown {
  let here = value;
  for (const part of path.split('.')) {
    if (typeof here !== 'object' || here === null) return undefined;
    here = (here as Row)[part];
  }
  return here;
}

function valueOf(source: Source, r: Request, id: string | null): unknown {
  if ('param' in source) return r.params[source.param];
  if ('body' in source) return r.body === undefined ? undefined : r.body[source.body];
  if ('answer' in source) return at(r.answer, source.answer);
  if ('answerIds' in source) {
    const list = at(r.answer, source.answerIds);
    return Array.isArray(list) ? list.map((x) => (typeof x === 'object' && x !== null ? String((x as Row)['id']) : '')).filter((x) => UUID.test(x)) : [];
  }
  if ('tenant' in source) return tenantOf(r.c).tenantId;
  return id;
}

/** A record's id as the trail writes it: one spelling of a uuid. */
function idOf(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return UUID.test(value) ? value.toLowerCase() : value;
}

const usesBody = (spec: Audited): boolean => {
  const sources: Source[] = [];
  if ('find' in spec.id) sources.push(...spec.id.args);
  else if ('created' in spec.id) sources.push(spec.id.of);
  else sources.push(spec.id);
  if ('sql' in spec.snap) sources.push(...(spec.snap.args ?? []));
  return sources.some((s) => 'body' in s);
};

/** The arguments for a query, or null when one is a uuid column's value that is not a uuid (asked, it would abort the transaction). */
function args(sources: readonly Source[], r: Request, id: string | null, uuidArgs: boolean): unknown[] | null {
  const out: unknown[] = [];
  for (const source of sources) {
    const value = valueOf(source, r, id);
    if (Array.isArray(value)) {
      out.push(value);
      continue;
    }
    if (typeof value !== 'string' || value === '') return null;
    if (uuidArgs && !UUID.test(value)) return null;
    out.push(value);
  }
  return out;
}

/** The record as stored, before it is cleaned: the withheld columns are compared raw, and only their names kept. */
async function snapshot(tx: TenantTx, snap: Snapshot, id: string, r: Request): Promise<Row | null> {
  if ('sql' in snap) {
    const values = args(snap.args ?? [ID], r, id, snap.text !== true);
    if (values === null) return null;
    const rows = await tx.query<Row>(snap.sql, values);
    if (snap.many === true) return rows.length === 0 ? null : { rows };
    return rows[0] ?? null;
  }
  if (snap.text !== true && !UUID.test(id)) return null;
  const [found] = await tx.query<Row>(`SELECT * FROM ${snap.table} WHERE ${snap.key} = $1`, [id]);
  if (found === undefined) return null;
  const out: Row = { ...found };
  for (const child of snap.children ?? []) {
    out[child.as] = 'sql' in child ? await tx.query<Row>(child.sql, [id]) : await tx.query<Row>(`SELECT * FROM ${child.table} WHERE ${child.key} = $1 ORDER BY 1, 2`, [id]);
  }
  return out;
}

async function found(tx: TenantTx, finder: Extract<Finder, { find: string }>, r: Request): Promise<string | null> {
  const values = args(finder.args, r, null, finder.text !== true);
  if (values === null) return null;
  const [first] = await tx.query<{ id: string }>(finder.find, values);
  return idOf(first?.id);
}

async function idsUnder(tx: TenantTx, finder: Extract<Finder, { created: string }>, r: Request, mine = false): Promise<Set<string> | null> {
  const values = args([finder.of], r, null, true);
  if (values === null) return null;
  const rows = await tx.query<{ id: string }>(
    `SELECT id::text AS id FROM ${finder.created} WHERE ${finder.under} = $1${mine ? ' AND created_at = now()' : ''}`,
    values,
  );
  return new Set(rows.map((x) => x.id));
}

/** The handler's answer, read from a copy so the caller still gets it. */
async function answerOf(c: Context): Promise<unknown> {
  if (!(c.res.headers.get('content-type') ?? '').includes('application/json')) return undefined;
  return c.res.clone().json().catch(() => undefined);
}

/** The trail's writer, after the guards and the idempotency check on each sub-app: a replayed answer writes nothing. */
export function auditTrail(): MiddlewareHandler {
  return async (c, next) => {
    if (!WRITES.has(c.req.method)) return next();
    const key = handlerKey(c);
    const spec = key === null ? undefined : AUDITED[key];
    if (key === null || spec === undefined || 'exempt' in spec) return next();
    const tx = txOf(c);
    const r: Request = { c, params: routeParams(c, key), body: undefined, answer: undefined };
    if (usesBody(spec)) {
      const body: unknown = await c.req.json().catch(() => undefined);
      r.body = typeof body === 'object' && body !== null ? (body as Row) : undefined;
    }

    let early: string | null = null;
    let known: Set<string> | null = null;
    const finder = spec.id;
    if ('created' in finder) known = await idsUnder(tx, finder, r);
    else if ('find' in finder) early = finder.when === 'before' ? await found(tx, finder, r) : null;
    else if (!('answer' in finder) && !('answerIds' in finder)) early = idOf(valueOf(finder, r, null));
    const before = early === null ? null : await snapshot(tx, spec.snap, early, r);

    await next();
    if (c.res.status < 200 || c.res.status > 299 || c.error !== undefined) return;
    r.answer = await answerOf(c);

    let id = early;
    if (id === null) {
      if ('created' in finder) {
        const now = known === null ? null : await idsUnder(tx, finder, r, true);
        id = now === null || known === null ? null : idOf([...now].find((x) => !known.has(x)));
      } else if ('find' in finder) id = await found(tx, finder, r);
      else id = idOf(valueOf(finder, r, null));
    }
    // an answer that names no record changed nothing the trail could name: a write refused in its own words, with a 2xx
    if (id === null) return;
    const after = await snapshot(tx, spec.snap, id, r);
    if (spec.skip?.(before, after) === true) return;
    const changed = withheldChanged(before, after);
    const kept = after === null ? null : { ...cleaned(after), ...(changed.length === 0 ? {} : { redacted_changed: changed }) };
    await insertAuditRecord(
      tx,
      auditRecord(tenantOf(c), {
        action: `${spec.type}.${spec.verb}`,
        entityType: spec.type,
        entityId: id,
        ...(before === null ? {} : { before: cleaned(before) }),
        ...(kept === null ? {} : { after: kept }),
      }),
    );
  };
}
