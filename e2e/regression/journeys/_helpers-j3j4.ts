import { expect, type Locator, type Page } from '@playwright/test';
import { db, type Row } from '../support/db';
import { formHydrated } from '../support/hydration';
import type { Tenant } from '../support/tenants';

/**
 * Helpers for journeys J3 (design-build hand-offs), J4 (variation to invoice to receipt) and J4.5b.
 * The design pages' locators are written here from `apps/web/app/(shell)/projects/[projectId]/{brief,design,selections}`.
 * They were written while `design-build/` was still uncommitted, and a module does not import from one whose files are not
 * committed; they stay local so the journeys read the pages as a person walks them, not through another module's helpers.
 *
 * Plan deviation (J3.1): the plan has the designer save a room on the brief straight away. A project has no brief
 * until one is saved, and the room form is drawn only on an existing brief (`brief/page.tsx:68-78`), so the step
 * first saves the brief ("Save the brief") through the same page, and then the room.
 */

/** A form on the page, found by one of its fields and its submit button, once React has taken it over. */
export async function formWith(page: Page, inputName: string, button: string): Promise<Locator> {
  const form = page.locator('main form').filter({ has: page.locator(`[name="${inputName}"]`) }).filter({ has: page.getByRole('button', { name: button, exact: true }) });
  await expect(form).toHaveCount(1);
  await formHydrated(form.getByRole('button', { name: button, exact: true }));
  return form;
}

/** A form's success notice (`Notice tone="neutral"`). */
export function noteOf(form: Locator): Locator {
  return form.locator('.notice[role="note"]');
}

/** A table row of the main content by a piece of its text. */
export function rowWith(page: Page, text: string): Locator {
  return page.locator('main table.tbl tbody tr', { hasText: text });
}

/**
 * Every tab the client portal draws for a project, and whether any of them mentions `text`.
 * Visits each tab's page, so a design surface added under any name is found.
 */
export async function portalMentions(page: Page, projectId: string, text: string): Promise<{ tabs: string[]; found: boolean }> {
  await page.goto(`/projects/${projectId}`);
  const nav = page.locator('nav.ptabs[aria-label="Project"] a');
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  const tabs = (await nav.allTextContents()).map((t) => t.trim());
  const hrefs = await nav.evaluateAll((links) => links.map((l) => (l as HTMLAnchorElement).getAttribute('href') ?? ''));
  let found = false;
  for (const [i, href] of hrefs.entries()) {
    await page.goto(href);
    // the tab's own heading (Progress, Design, Variations, Documents, Billing): `h1.pt` alone would also match the parent
    // route's loading view ("Your projects")
    await expect(page.getByRole('heading', { level: 1, name: tabs[i] ?? '', exact: true })).toBeVisible();
    // and not the tab's own loading view, which carries the same heading over a busy skeleton while the page streams in
    // hidden beside it: read before the swap, the page's text is the skeleton's
    await expect(page.locator('[aria-busy="true"]:visible'), `${tabs[i] ?? href}: its page, not its loading view`).toHaveCount(0);
    if ((await page.locator('body').innerText()).includes(text)) found = true;
  }
  return { tabs, found };
}

// ------------------------------------------------------------ DB reads --

export async function briefRows(tenant: Tenant, projectId: string): Promise<Row[]> {
  return db.many(`SELECT id::text AS id, status, version FROM projects.client_briefs WHERE tenant_id = $1 AND project_id = $2 ORDER BY version`, [tenant.id, projectId]);
}

export async function briefRooms(tenant: Tenant, briefId: string): Promise<Row[]> {
  return db.many(`SELECT room_name, area_sqft FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 ORDER BY position`, [tenant.id, briefId]);
}

export async function deliverableRow(tenant: Tenant, projectId: string, name: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, status, revision_count, version_label, included_revisions_limit, stage, due_date::text AS due_date
       FROM projects.design_deliverables WHERE tenant_id = $1 AND project_id = $2 AND name = $3`,
    [tenant.id, projectId, name],
  );
}

export async function reviewRows(tenant: Tenant, deliverableId: string): Promise<Row[]> {
  return db.many(
    `SELECT decision, reviewer_kind, reviewer_id::text AS reviewer_id, feedback FROM projects.design_reviews WHERE tenant_id = $1 AND deliverable_id = $2`,
    [tenant.id, deliverableId],
  );
}

export async function selectionRow(tenant: Tenant, projectId: string, itemName: string): Promise<Row> {
  return db.one(
    `SELECT id::text AS id, status, is_frozen, unit_price_paise::text AS unit_price_paise, lead_time_weeks, quantity, model_sku, item_name
       FROM projects.room_selections WHERE tenant_id = $1 AND project_id = $2 AND item_name = $3`,
    [tenant.id, projectId, itemName],
  );
}

export async function substitutionRows(tenant: Tenant, selectionId: string): Promise<Row[]> {
  return db.many(
    `SELECT status, proposed_spec, price_delta_paise::text AS price_delta_paise, lead_time_delta_days FROM projects.selection_substitutions WHERE tenant_id = $1 AND selection_id = $2`,
    [tenant.id, selectionId],
  );
}

export async function originalValue(tenant: Tenant, projectId: string): Promise<string | null> {
  const v = await db.value<string | null>(`SELECT original_value::text FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenant.id, projectId]);
  return v;
}

export async function changeOrderCount(tenant: Tenant, projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, projectId]));
}

export async function approvalRowsFor(tenant: Tenant, entityType: string, entityId: string): Promise<number> {
  return Number(
    await db.value(`SELECT count(*)::int FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = $2 AND entity_id = $3`, [tenant.id, entityType, entityId]),
  );
}

export interface InvoiceRowJ {
  readonly id: string;
  readonly number: string;
  readonly taxable: string;
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  readonly total: string;
  readonly state: string;
  readonly projectId: string;
  readonly provisional: boolean;
  readonly clientGstin: string | null;
}

export async function invoiceRowJ(tenant: Tenant, id: string): Promise<InvoiceRowJ> {
  const r = await db.one(
    `SELECT id::text AS id, number, taxable::text AS taxable, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst, total::text AS total,
            state, project_id::text AS project_id, provisional, client_gstin
       FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  return {
    id: String(r['id']),
    number: String(r['number']),
    taxable: String(r['taxable']),
    cgst: String(r['cgst']),
    sgst: String(r['sgst']),
    igst: String(r['igst']),
    total: String(r['total']),
    state: String(r['state']),
    projectId: String(r['project_id']),
    provisional: r['provisional'] === true,
    clientGstin: r['client_gstin'] === null ? null : String(r['client_gstin']),
  };
}

export async function receiptsOf(tenant: Tenant, invoiceId: string): Promise<Array<{ amount: string; receivedOn: string; reference: string }>> {
  return (
    await db.many(
      `SELECT amount::text AS amount, to_char(received_on, 'YYYY-MM-DD') AS received_on, reference FROM finance.client_receipts WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY created_at`,
      [tenant.id, invoiceId],
    )
  ).map((r) => ({ amount: String(r['amount']), receivedOn: String(r['received_on']), reference: String(r['reference']) }));
}

export async function changeOrderRowById(tenant: Tenant, id: string): Promise<Row> {
  return db.one(`SELECT state, version, decided_by FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]);
}
