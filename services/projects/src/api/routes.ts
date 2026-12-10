import { Hono, type Context } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  HTTP_STATUS,
  type TenantContext,
  addBoqLinesInput,
  convertLeadInput,
  mergeLeadsInput,
  handoverLeadInput,
  createChangeOrderInput,
  createLeadInput,
  decideChangeOrderInput,
  createEstimationItemInput,
  createTakeoffSheetInput,
  issueDrawingInput,
  saveTakeoffItemsInput,
  editChangeOrderInput,
  submitChangeOrderInput,
  createProjectInput,
  updateProjectInput,
  updateBoqLineInput,
  updateLeadInput,
  addLeadContactInput,
  recordLeadActivityInput,
  markLeadLostInput,
  projectState,
  setProjectStateInput,
  LEAD_STAGES,
} from '@cog/contracts';
import { fromWire, toWire } from '@cog/money';
import { ShownRefusal, searchPattern, finishPage, keyset, precedingFilter, projectScopeOf, readPage, scopeParam, tenantOf, todayInIndia, txOf, requestIdFor } from '@cog/service-kit';
import { addProjectMember } from '../application/project-team.js';
import { resolveOrCreateClientId } from '../application/clients.js';
import { canMove, dateStampedBy, nextStates, type ProjectState } from '../domain/project-state.js';
import { BoqError, boqTotals, lineAmount, sectionTotals, type BoqLine } from '../domain/boq.js';
import { pipelineTotals } from '../domain/pipeline.js';
import {
  ChangeOrderConflict,
  ChangeOrderError,
  ChangeOrderNotFound,
  createChangeOrder,
  decideChangeOrder,
  derivedContractValue,
  listChangeOrders,
  editChangeOrder,
  reviseChangeOrder,
  withdrawChangeOrder,
  submitChangeOrder,
  type StoredChangeOrder,
} from '../application/change-orders.js';
import { CONTRACT_VALUE_SQL } from '../application/contract-value.js';
import { listProjectBudgets } from '../application/rollup.js';
import { readPipelineSummary, unsignedVariations } from '../application/dashboard.js';
import {
  TakeoffNotFound,
  TakeoffRefused,
  createSheet,
  listSheets,
  saveItems,
  summariseSheet,
  readSheet,
} from '../application/takeoff.js';
import {
  EstimationConflict,
  EstimationItemNotFound,
  createEstimationItem,
  deleteEstimationItem,
  listEstimationItems,
  type EstimationItem,
} from '../application/estimation.js';
import {
  DrawingNotFound,
  DrawingRefused,
  issueDrawing,
  listDrawings,
  withdrawDrawing,
} from '../application/drawings.js';
import {
  LeadNotConvertible,
  LeadNotFound,
  LeadReferentNotFound,
  LeadStaleWrite,
  convertLead,
  getLead,
  createLead,
  deleteLead,
  listLeads,
  listLeadTotalsInput,
  salesMoments,
  updateLead,
  type Lead,
  type LeadListSort,
  canHandOver,
} from '../application/leads.js';
import {
  LeadActivityRefused,
  LeadContactNotFound,
  addLeadContact,
  listLeadActivities,
  listLeadContacts,
  markLeadLost,
  possibleDuplicates,
  recordLeadActivity,
  removeLeadContact,
} from '../application/lead-depth.js';
import { mergeLeads, listLeadMerges, LeadMergeRefused } from '../application/lead-merge.js';
import { handOverLead, HandoverRefused } from '../application/lead-handover.js';
import { handOverFromState } from '../application/handover.js';
import { itemOrderSql } from '../application/boq-writes.js';
import type { TxLike } from '../application/boq-writes.js';
import { projectHoldingCode } from '../application/project-code.js';
import {
  BoqLineInUse,
  BoqLineNotFound,
  BoqStaleWrite,
  DuplicateBoqLine,
  ProjectNotFound,
  addBoqLines,
  deleteBoqLine,
  updateBoqLine,
  type WrittenLine,
} from '../application/boq-writes.js';
import { ProjectDecisionsClosed, ProjectReadOnly, assertProjectOpen, finishesVariations, projectStateOf, takesDecisions, READ_ONLY_STATES } from '../application/project-guard.js';

/**
 * Project and BOQ HTTP surface.
 *
 * Mounted by `services/host` **behind the tenant middleware**, so every handler
 * here already has a `TenantContext` and an open transaction. Nothing in this
 * file reads a tenant id from the request; there is no parameter by which a
 * caller could supply one.
 *
 * **No `WHERE tenant_id` appears in any query below.** The RLS policy applies
 * it. Writing it here as well would mean two places to keep in step, and the
 * one that drifts is the one nothing tests — while the one that matters is
 * enforced by the database whether or not the handler remembers.
 */

// A `type`, not an `interface`: `tx.query<T>` constrains T to
// `Record<string, unknown>`, and an interface has no implicit index signature.
type ProjectRow = {
  id: string;
  code: string;
  name: string;
  client_id?: string | null;
  client_name: string;
  state: string;
  started_on: string | null;
  handed_over_on: string | null;
  original_value: string | null;
  contract_value: string | null;
};

type BoqRow = {
  id: string;
  section: string;
  item_no: string;
  description: string;
  uom: string;
  quantity_micros: string;
  rate: string;
  cost_rate: string | null;
  version: number;
  awaiting_approval: boolean;
};

function toProject(row: ProjectRow): Record<string, unknown> {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    clientId: row.client_id ?? null,
    clientName: row.client_name,
    state: row.state,
    startedOn: row.started_on,
    handedOverOn: row.handed_over_on,
    moves: projectState.safeParse(row.state).success ? nextStates(row.state as ProjectState) : [],
    // `bigint` columns arrive from node-postgres as strings, which is exactly
    // the wire form. They are NOT parsed into a JS number anywhere on this
    // path — that is how the legacy's `REAL` columns became wrong.
    originalValue: row.original_value,
    contractValue: row.contract_value,
  };
}

/** `sort=value:desc` (the default, matching the CRM screen) or `sort=created:asc`. */
function leadListSort(c: Context): LeadListSort | { error: string } {
  const [key = 'value', dir = 'desc'] = (c.req.query('sort') ?? 'value:desc').split(':');
  if (dir !== 'asc' && dir !== 'desc') return { error: 'sort direction must be asc or desc' };
  if (key === 'value') return { key: 'value', desc: dir === 'desc' };
  if (key === 'created') return { key: 'created', desc: dir === 'desc' };
  return { error: 'sort key must be value or created' };
}

/** What the composition root answers for the project routes, which this service cannot ask itself. */
export interface ProjectRoutesOptions {
  /**
   * Whether the tenant has Handover switched on (`services/tenancy`). With it on, the move to handed over is the handover
   * (`handOverFromState`): a record, and refused over an open critical item. With it off nothing is recorded at handover,
   * so the move is the state alone.
   */
  readonly handoverOn: (tx: TxLike) => Promise<boolean>;
  /**
   * Each BOQ line's quantity on orders not cancelled (`services/procurement`, RPT-D-15): the BOQ read says what is on order
   * and what is left of each line (J-04).
   */
  readonly orderedOf: (tx: TxLike, boqItemIds: readonly string[]) => Promise<ReadonlyMap<string, bigint>>;
  /** Allocate a configured document/record number when the caller omits it. */
  readonly allocateNumber?: (tx: TxLike, ctx: TenantContext, moduleType: 'project' | 'boq' | 'sales_order') => Promise<string>;
}

export function projectRoutes(options: ProjectRoutesOptions): Hono {
  const app = new Hono();

  app.get('/', async (c) => {
    const tx = txOf(c);
    const page = readPage(c);
    if ('error' in page) return validationFailedRaw(c, 'cursor', page.error);
    const state = c.req.query('state');
    if (state !== undefined && !projectState.safeParse(state).success) {
      return validationFailedRaw(c, 'state', 'not a project state');
    }
    // `q` narrows by code, name or client — a search box, not an identity
    const q = c.req.query('q');
    const like = searchPattern(q);
    // Newest first, id as the tiebreak; the same predicate counts the whole.
    const scope = scopeParam(projectScopeOf(c));
    const k = keyset(page, 'projects.created_at', 'id', 'timestamptz', true, 4);
    const rows = await tx.query<ProjectRow & { created_at: string }>(
      `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
              handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value,
              created_at::text AS created_at
         FROM projects.projects
        WHERE ($1::text IS NULL OR state = $1)
          AND ($2::text IS NULL OR code ILIKE $2 OR name ILIKE $2 OR client_name ILIKE $2)
          AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))
          AND ${k.where}
        ORDER BY ${k.orderBy}
        LIMIT $${4 + k.params.length}`,
      [state ?? null, like, scope, ...k.params, page.limit + 1],
    );
    const paged = finishPage(rows, page, (r) => ({ key: r.created_at, id: r.id }));
    const first = paged.items[0];
    const before = precedingFilter('projects.created_at', 'id', 'timestamptz', true, first === undefined ? undefined : { key: first.created_at, id: first.id }, 4);
    const [counted] = await tx.query<{ n: number; position: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
         FROM projects.projects
        WHERE ($1::text IS NULL OR state = $1)
          AND ($2::text IS NULL OR code ILIKE $2 OR name ILIKE $2 OR client_name ILIKE $2)
          AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))`,
      [state ?? null, like, scope, ...before.params],
    );
    return c.json({
      items: paged.items.map(toProject),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: counted?.n ?? 0,
      position: counted?.position ?? 0,
    });
  });

  app.post('/', async (c) => {
    const parsed = createProjectInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    // The id is issued here, never accepted from the caller. A client-supplied
    // primary key is a way to collide with, or overwrite, a row that already
    // exists — and under RLS the failure would be a confusing constraint error
    // rather than a refusal.
    const id = randomUUID();
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const projectCode = parsed.data.code?.trim() || (options.allocateNumber ? await options.allocateNumber(tx, ctx, 'project') : `PRJ-${id.slice(0, 6).toUpperCase()}`);
    // a code another project has says so, and names it (CF-PRJ-18), as the generic conflict said nothing of which value; in
    // any case (D-11), naming it as it is on file
    const holding = await projectHoldingCode(tx, ctx.tenantId, projectCode);
    if (holding !== null) {
      const sentence = `A project with code ${holding} already exists.`;
      throw new ShownRefusal('CONFLICT', sentence, [{ path: 'code', reason: sentence }]);
    }
    const resolvedClient = await resolveOrCreateClientId(tx, ctx.tenantId, {
      clientId: parsed.data.clientId,
      clientName: parsed.data.clientName,
    });
    const rows = await tx.query<ProjectRow>(
      `INSERT INTO projects.projects
         (tenant_id, id, code, name, client_id, client_name, original_value)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, code, name, client_id, client_name, state, started_on::text AS started_on,
              handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value`,
      [
        ctx.tenantId,
        id,
        projectCode,
        parsed.data.name,
        resolvedClient.clientId,
        resolvedClient.clientName,
        parsed.data.originalValue ?? null,
      ],
    ).catch((error: unknown) => {
      const failed = error as { code?: unknown; constraint?: unknown } | null;
      if (failed?.code === '23505' && failed.constraint === 'projects_code_key') {
        const sentence = `A project with code ${projectCode} already exists.`;
        throw new ShownRefusal('CONFLICT', sentence, [{ path: 'code', reason: sentence }]);
      }
      throw error;
    });

    const row = rows[0];
    if (row === undefined) throw new Error('insert returned no row');
    // ADR-0018: a login that reaches only its own projects is put on the team of the one it just made, in the same
    // transaction, or it could not open what it created
    if (!projectScopeOf(c).all) {
      await addProjectMember(txOf(c), tenantOf(c).tenantId, tenantOf(c).principal.id, { projectId: id, principalId: tenantOf(c).principal.id });
    }
    return c.json(toProject(row), 201);
  });

  // --------------------------------------------------------------- leads ----

  /**
   * The pipeline.
   *
   * **The totals are computed here.** `CrmView.js:53` multiplies a float value
   * by a probability in the browser and `:157` divides by 10,000,000 to render
   * crores — money arithmetic in a client, twice over (CRM-02).
   */
  app.get('/leads', async (c) => {
    const tx = txOf(c);
    const page = readPage(c);
    if ('error' in page) return validationFailedRaw(c, 'cursor', page.error);
    const stage = c.req.query('stage');
    if (stage !== undefined && !LEAD_STAGES.includes(stage as (typeof LEAD_STAGES)[number])) {
      return validationFailedRaw(c, 'stage', 'not a lead stage');
    }
    const sort = leadListSort(c);
    if ('error' in sort) return validationFailedRaw(c, 'sort', sort.error);
    const q = c.req.query('q');

    const paged = await listLeads(tx, page, sort, { stage, q });
    // Totals are the WHOLE pipeline under the stage filter, never the window —
    // `q` narrows what is shown, not what the pipeline is worth.
    const totals = pipelineTotals(await listLeadTotalsInput(tx, stage));
    const moments = await salesMoments(tx);
    return c.json({
      items: paged.items.map(toLeadResponse),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
      totals: {
        openCount: totals.openCount,
        total: toWire(totals.total),
        weighted: toWire(totals.weighted),
        weightedByStage: toWire(totals.weightedByStage),
        winRatePct: totals.winRatePct,
        byStage: totals.byStage.map((s) => ({
          stage: s.stage,
          count: s.count,
          value: toWire(s.value),
          weighted: toWire(s.weighted),
        })),
        wonThisQuarter: {
          since: moments.wonThisQuarter.since,
          count: moments.wonThisQuarter.count,
          value: toWire(moments.wonThisQuarter.value),
        },
        nextSiteVisit: moments.nextSiteVisit,
      },
    });
  });

  /** The pipeline as Today reads it: quotes awaiting a decision, next steps and expected closes this month, the whole open pipeline. */
  app.get('/leads/pipeline-summary', async (c) => {
    return c.json(await readPipelineSummary(txOf(c), todayInIndia(new Date())));
  });

  // after `pipeline-summary`, which `:leadId` would otherwise take: one lead by id (CF-RG-25)
  app.get('/leads/:leadId', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    return c.json(toLeadResponse(await getLead(txOf(c), id)));
  });

  app.post('/leads', async (c) => {
    const parsed = createLeadInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(toLeadResponse(await createLead(txOf(c), tenantOf(c), parsed.data)), 201);
  });

  app.patch('/leads/:leadId', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = updateLeadInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(toLeadResponse(await updateLead(txOf(c), tenantOf(c), id, parsed.data)));
  });

  /**
   * Mark a lead won against the project it became.
   *
   * The project is created first and named here. `convertLeadToProject`
   * (`crm.js:165`) creates it itself with a `Math.random()` code (CRM-03), and
   * the lead row survives either way — it is the only record of where the work
   * came from.
   */
  app.post('/leads/:leadId/convert', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = convertLeadInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(
      toLeadResponse(
        await convertLead(txOf(c), tenantOf(c), id, parsed.data.projectId, parsed.data.expectedVersion, true),
      ),
    );
  });

  /**
   * Fold a duplicate into this one.
   *
   * The id in the PATH is the record that SURVIVES. That direction is not
   * arbitrary: the surviving record is the one whose screen the person is
   * looking at, and a merge that quietly keeps the other one is the mistake
   * this ordering makes impossible to describe.
   */
  app.post('/leads/:leadId/merge', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = mergeLeadsInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(await mergeLeads(txOf(c), tenantOf(c), id, parsed.data.secondaryId));
  });

  /**
   * Hand this opportunity to delivery.
   *
   * One transaction. The project, the conversion and the record of what was
   * confirmed either all happen or none of them does.
   */
  app.post('/leads/:leadId/handover', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = handoverLeadInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const handed = await handOverLead(
      tx,
      ctx,
      id,
      parsed.data,
      options.allocateNumber ? () => options.allocateNumber!(tx, ctx, 'project') : undefined,
    );
    // ADR-0018: a handover makes a new project, and a login that reaches only its own is put on its team, as `POST /`
    if (!projectScopeOf(c).all) {
      await addProjectMember(txOf(c), tenantOf(c).tenantId, tenantOf(c).principal.id, { projectId: handed.projectId, principalId: tenantOf(c).principal.id });
    }
    return c.json(handed, 201);
  });

  app.get('/leads/:leadId/merges', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    // a lead this tenant does not have is a 404, not an empty list (CF-RG-43)
    await getLead(txOf(c), id);
    return c.json({ items: await listLeadMerges(txOf(c), id) });
  });

  app.delete('/leads/:leadId', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    await deleteLead(txOf(c), id);
    return c.body(null, 204);
  });

  // --- what a lead accumulates -------------------------------------------
  //
  // Every one of these is registered before `/:projectId` for the same reason
  // the lead routes are: Hono matches in registration order, and `leads` is a
  // perfectly good `:projectId` as far as the router is concerned.

  app.get('/leads/:leadId/contacts', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    // a lead this tenant does not have is a 404, not an empty list (CF-RG-43)
    await getLead(txOf(c), id);
    return c.json({ items: await listLeadContacts(txOf(c), id) });
  });

  app.post('/leads/:leadId/contacts', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = addLeadContactInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(await addLeadContact(txOf(c), tenantOf(c), id, parsed.data), 201);
  });

  app.delete('/leads/:leadId/contacts/:contactId', async (c) => {
    const leadId = c.req.param('leadId');
    const contactId = c.req.param('contactId');
    if (!z.uuid().safeParse(leadId).success || !z.uuid().safeParse(contactId).success) return leadNotFound(c);
    await removeLeadContact(txOf(c), leadId, contactId);
    return c.body(null, 204);
  });

  app.get('/leads/:leadId/activities', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    // a lead this tenant does not have is a 404, not an empty list (CF-RG-43)
    await getLead(txOf(c), id);
    return c.json({ items: await listLeadActivities(txOf(c), id) });
  });

  app.post('/leads/:leadId/activities', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = recordLeadActivityInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(await recordLeadActivity(txOf(c), tenantOf(c), id, parsed.data), 201);
  });

  app.post('/leads/:leadId/lost', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const parsed = markLeadLostInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    await markLeadLost(txOf(c), tenantOf(c), id, parsed.data);
    return c.body(null, 204);
  });

  /**
   * Leads sharing this one's client name.
   *
   * Exact and case-insensitive, never a `LIKE '%…%'`. It is shown to a person
   * who looks at both records; nothing in the system links, merges or blocks on
   * the answer.
   */
  app.get('/leads/:leadId/duplicates', async (c) => {
    const id = c.req.param('leadId');
    if (!z.uuid().safeParse(id).success) return leadNotFound(c);
    const lead = await getLead(txOf(c), id);
    return c.json({ items: await possibleDuplicates(txOf(c), lead.clientName, id) });
  });

  // Registered before `/:projectId`, because Hono matches in registration
  // order and a literal segment must be tried before a parameter that would
  // otherwise swallow it — `/leads` is a valid `:projectId` as far as the
  // router is concerned.
  /** Variations with the client for signature, firm-wide or one project's. */
  app.get('/change-orders/unsigned', async (c) => {
    const projectId = c.req.query('projectId');
    if (projectId !== undefined && !z.uuid().safeParse(projectId).success) {
      return validationFailedRaw(c, 'projectId', 'projectId must be a uuid');
    }
    return c.json(await unsignedVariations(txOf(c), { projectId, scope: scopeParam(projectScopeOf(c)) }));
  });

  app.get('/:projectId', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const rows = await txOf(c).query<ProjectRow>(
      `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
              handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value
         FROM projects.projects WHERE id = $1`,
      [projectId],
    );
    const row = rows[0];
    // Another tenant's project is NOT FOUND, not FORBIDDEN. A 403 would confirm
    // the id exists somewhere, which is an existence oracle across tenants;
    // RLS has already made the row invisible, and the response must not undo
    // that by being more specific than the policy.
    if (row === undefined) return notFound(c);
    return c.json(toProject(row));
  });

  app.patch('/:projectId', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = updateProjectInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    let clientId = parsed.data.clientId ?? null;
    if (clientId === null && parsed.data.clientName.trim().length > 0) {
      const matched = await tx.query<{ id: string }>(
        `SELECT id FROM projects.clients WHERE lower(name) = lower($1) LIMIT 1`,
        [parsed.data.clientName.trim()],
      );
      if (matched[0] !== undefined) clientId = matched[0].id;
    }

    try {
      const updated = await tx.query<{ id: string }>(
        `UPDATE projects.projects
            SET code = $2,
                name = $3,
                client_id = $4,
                client_name = $5,
                original_value = $6,
                updated_at = now()
          WHERE id = $1
          RETURNING id`,
        [
          projectId,
          parsed.data.code.trim(),
          parsed.data.name.trim(),
          clientId,
          parsed.data.clientName.trim(),
          parsed.data.originalValue ?? null,
        ],
      );
      if (updated.length === 0) return notFound(c);
    } catch (error: unknown) {
      const failed = error as { code?: unknown } | null;
      if (failed?.code === '23505') {
        throw new ShownRefusal('CONFLICT', `A project with code ${parsed.data.code} already exists.`);
      }
      throw error;
    }

    const rows = await tx.query<ProjectRow>(
      `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
              handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value
         FROM projects.projects WHERE id = $1`,
      [projectId],
    );
    const row = rows[0];
    if (row === undefined) return notFound(c);
    return c.json(toProject(row));
  });

  app.delete('/:projectId', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    try {
      const deleted = await txOf(c).query<{ id: string }>(
        `DELETE FROM projects.projects WHERE id = $1 RETURNING id`,
        [projectId],
      );
      if (deleted.length === 0) return notFound(c);
      return c.body(null, 204);
    } catch (error: unknown) {
      const failed = error as { code?: unknown } | null;
      if (failed?.code === '23503') {
        throw new ShownRefusal(
          'CONFLICT',
          'This project has linked BOQ items, orders, or financial records and cannot be deleted.',
        );
      }
      throw error;
    }
  });

  /**
   * Move a project to its next state. The rule is `domain/project-state.ts`;
   * this route reads the current state under the row lock, refuses a move the
   * rule does not list with CONFLICT that names both states, and stamps the
   * date the move owns. The stamp is the day in India at the database's clock
   * (not `CURRENT_DATE`, the session's UTC day: CF-RG-20), set once: a project handed over twice is not a move that exists.
   */
  app.post('/:projectId/state', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    const parsed = setProjectStateInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const current = await tx.query<{ state: string }>(
      `SELECT state FROM projects.projects WHERE id = $1 FOR UPDATE`,
      [projectId],
    );
    const from = current[0]?.state;
    if (from === undefined) return notFound(c);
    if (!projectState.safeParse(from).success) throw new Error(`project ${projectId} holds state ${from}`);
    const to = parsed.data.state;
    if (!canMove(from as ProjectState, to)) {
      return c.json(
        {
          code: 'CONFLICT' as const,
          message: `A project that is ${from.replace(/_/g, ' ')} cannot be moved to ${to.replace(/_/g, ' ')}.`,
          requestId: requestId(c),
        },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (to === 'handed_over' && (await options.handoverOn(tx))) {
      // the handover itself moves the project, with its record, in this transaction (RPT-D-22, CF-PRJ-06)
      await handOverFromState(tx, tenantOf(c), projectId);
      const moved = await tx.query<ProjectRow>(
        `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
                handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value
           FROM projects.projects WHERE id = $1`,
        [projectId],
      );
      const row = moved[0];
      if (row === undefined) return notFound(c);
      return c.json(toProject(row));
    }
    const stamp = dateStampedBy(to);
    const rows = await tx.query<ProjectRow>(
      `UPDATE projects.projects
          SET state = $2,
              started_on = CASE WHEN $3::text = 'started_on' THEN COALESCE(started_on, (now() AT TIME ZONE 'Asia/Kolkata')::date) ELSE started_on END,
              handed_over_on = CASE WHEN $3::text = 'handed_over_on' THEN COALESCE(handed_over_on, (now() AT TIME ZONE 'Asia/Kolkata')::date) ELSE handed_over_on END,
              version = version + 1,
              updated_at = now()
        WHERE id = $1
        RETURNING id, code, name, client_name, state, started_on::text AS started_on,
                  handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value`,
      [projectId, to, stamp],
    );
    const row = rows[0];
    if (row === undefined) return notFound(c);
    return c.json(toProject(row));
  });

  app.patch('/:projectId', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = updateProjectInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    let clientId = parsed.data.clientId ?? null;
    if (clientId === null && parsed.data.clientName.trim().length > 0) {
      const matched = await tx.query<{ id: string }>(
        `SELECT id FROM projects.clients WHERE lower(name) = lower($1) LIMIT 1`,
        [parsed.data.clientName.trim()],
      );
      if (matched[0] !== undefined) clientId = matched[0].id;
    }

    try {
      const updated = await tx.query<{ id: string }>(
        `UPDATE projects.projects
            SET code = $2,
                name = $3,
                client_id = $4,
                client_name = $5,
                original_value = $6,
                updated_at = now()
          WHERE id = $1
          RETURNING id`,
        [
          projectId,
          parsed.data.code.trim(),
          parsed.data.name.trim(),
          clientId,
          parsed.data.clientName.trim(),
          parsed.data.originalValue ?? null,
        ],
      );
      if (updated.length === 0) return notFound(c);
    } catch (error: unknown) {
      const failed = error as { code?: unknown } | null;
      if (failed?.code === '23505') {
        throw new ShownRefusal('CONFLICT', `A project with code ${parsed.data.code} already exists.`);
      }
      throw error;
    }

    const rows = await tx.query<ProjectRow>(
      `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
              handed_over_on::text AS handed_over_on, original_value::text AS original_value, ${CONTRACT_VALUE_SQL}::text AS contract_value
         FROM projects.projects WHERE id = $1`,
      [projectId],
    );
    const row = rows[0];
    if (row === undefined) return notFound(c);
    return c.json(toProject(row));
  });

  app.delete('/:projectId', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    try {
      const deleted = await txOf(c).query<{ id: string }>(
        `DELETE FROM projects.projects WHERE id = $1 RETURNING id`,
        [projectId],
      );
      if (deleted.length === 0) return notFound(c);
      return c.body(null, 204);
    } catch (error: unknown) {
      const failed = error as { code?: unknown } | null;
      if (failed?.code === '23503') {
        throw new ShownRefusal(
          'CONFLICT',
          'This project has linked BOQ items, orders, or financial records and cannot be deleted.',
        );
      }
      throw error;
    }
  });

  /**
   * What sales recorded when the lead became this project (J-02), for delivery to read: the confirmations, the LOI and the
   * note. The newest, should a project have been named by more than one lead (an attach writes no handover).
   */
  app.get('/:projectId/lead-handover', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    const tx = txOf(c);
    const exists = await tx.query<{ id: string }>(`SELECT id FROM projects.projects WHERE id = $1`, [projectId]);
    if (exists[0] === undefined) return notFound(c);
    const rows = await tx.query<{
      lead_id: string;
      client_name: string;
      scope_confirmed: boolean;
      commercials_confirmed: boolean;
      loi_received: boolean;
      loi_date: string | null;
      notes: string;
      handed_by: string | null;
      handed_at: string;
    }>(
      `SELECT h.lead_id, l.client_name, h.scope_confirmed, h.commercials_confirmed, h.loi_received,
              h.loi_date::text AS loi_date, h.notes, h.handed_at::text AS handed_at,
              (SELECT COALESCE(NULLIF(p.display_name, ''), p.email) FROM identity.principals p
                WHERE p.tenant_id = h.tenant_id AND p.id = h.handed_by) AS handed_by
         FROM projects.lead_handovers h
         JOIN projects.leads l ON l.tenant_id = h.tenant_id AND l.id = h.lead_id
        WHERE h.project_id = $1
        ORDER BY h.handed_at DESC, h.id
        LIMIT 1`,
      [projectId],
    );
    const row = rows[0];
    return c.json({
      handover:
        row === undefined
          ? null
          : {
              leadId: row.lead_id,
              clientName: row.client_name,
              scopeConfirmed: row.scope_confirmed,
              commercialsConfirmed: row.commercials_confirmed,
              loiReceived: row.loi_received,
              loiDate: row.loi_date,
              notes: row.notes,
              handedBy: row.handed_by,
              handedAt: row.handed_at,
            },
    });
  });

  app.get('/:projectId/boq', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const tx = txOf(c);
    const exists = await tx.query<{ id: string; boq_round: number }>(
      `SELECT id, boq_round FROM projects.projects WHERE id = $1`,
      [projectId],
    );
    const project = exists[0];
    if (project === undefined) return notFound(c);

    const rows = await tx.query<BoqRow>(
      `SELECT id, section, item_no, description, uom,
              quantity_micros::text AS quantity_micros,
              rate::text AS rate,
              cost_rate::text AS cost_rate,
              version, awaiting_approval
         FROM projects.boq_items
        WHERE project_id = $1
        ORDER BY section, ${itemOrderSql('item_no')}`,
      [projectId],
    );

    // Every figure below is computed HERE, by the domain, from the stored
    // quantity and rate. The client receives amounts and totals; it never
    // multiplies. ADR-0014: the server computes every monetary figure.
    const lines: BoqLine[] = rows.map((r) => ({
      id: r.id,
      description: r.description,
      uom: r.uom,
      quantity: BigInt(r.quantity_micros),
      rate: fromWire(r.rate),
      ...(r.cost_rate === null ? {} : { costRate: fromWire(r.cost_rate) }),
    }));

    const totals = boqTotals(lines);
    // what each line has on order, and what is left of it to order (J-04): the remainder is never below nothing
    const ordered = await options.orderedOf(tx, rows.map((r) => r.id));
    const onOrder = (id: string): bigint => ordered.get(id) ?? 0n;

    return c.json({
      projectId,
      approvalRound: project.boq_round,
      items: rows.map((r, i) => ({
        id: r.id,
        section: r.section,
        itemNo: r.item_no,
        description: r.description,
        uom: r.uom,
        quantityMicros: r.quantity_micros,
        orderedMicros: onOrder(r.id).toString(),
        remainingMicros: (BigInt(r.quantity_micros) > onOrder(r.id) ? BigInt(r.quantity_micros) - onOrder(r.id) : 0n).toString(),
        rate: r.rate,
        costRate: r.cost_rate,
        amount: toWire(lineAmount(lines[i]!)),
        // The caller sends this back as `expectedVersion` on an edit (BOQ-04).
        version: r.version,
        awaitingApproval: r.awaiting_approval,
      })),
      totals: {
        lineCount: totals.lineCount,
        value: toWire(totals.value),
        taxRateBp: totals.taxRateBp,
        gstAmount: toWire(totals.gstAmount),
        totalWithTax: toWire(totals.totalWithTax),
        cost: totals.cost === null ? null : toWire(totals.cost),
        margin: totals.margin === null ? null : toWire(totals.margin),
      },
      sections: sectionTotals(rows.map((r, i) => ({ section: r.section, line: lines[i]! }))).map((s) => ({ section: s.section, value: toWire(s.value) })),
    });
  });

  /**
   * Add lines to a BOQ.
   *
   * The body carries quantities and rates. It carries no amount and no total,
   * and there is no field by which it could — `boq.js:114` takes
   * `Number(realPayload.amount)` when the caller sends one, which is a client
   * asserting a line total that need not equal quantity x rate (BOQ-01).
   */
  app.post('/:projectId/boq', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = addBoqLinesInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const written = await addBoqLines(
      tx,
      ctx,
      projectId,
      parsed.data.lines,
      options.allocateNumber ? () => options.allocateNumber!(tx, ctx, 'boq') : undefined,
    );
    return c.json({ projectId, items: written.map(writtenLine) }, 201);
  });

  /** Replace one line. The whole line, not a patch — see BOQ-04 on locking. */
  app.patch('/:projectId/boq/:itemId', async (c) => {
    const projectId = c.req.param('projectId');
    const itemId = c.req.param('itemId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!z.uuid().safeParse(itemId).success) return notFound(c);

    const parsed = updateBoqLineInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const line = await updateBoqLine(txOf(c), tenantOf(c), projectId, itemId, parsed.data);
    return c.json(writtenLine(line));
  });

  /**
   * Remove one line.
   *
   * 404 when the line is not visible, rather than reporting success for a row
   * it did not touch: `deleteBOQItem` (`boq.js:339`) returns `{ ok: true }`
   * whatever happened, so deleting nothing and deleting another tenant's line
   * are indistinguishable to the caller.
   */
  app.delete('/:projectId/boq/:itemId', async (c) => {
    const projectId = c.req.param('projectId');
    const itemId = c.req.param('itemId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    if (!z.uuid().safeParse(itemId).success) return notFound(c);

    await deleteBoqLine(txOf(c), tenantOf(c), projectId, itemId);
    return c.body(null, 204);
  });

  // -------------------------------------------------------- change orders --

  /**
   * A project's variations, and the contract value they add up to.
   *
   * `original` is what was agreed, before any variation (`contract-value.ts`). That figure does
   * not exist in the legacy: `change-orders.js:82` adds each approved variation
   * straight into `client_boqs.contract_value` (CO-02).
   */
  app.get('/:projectId/change-orders', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const tx = txOf(c);
    // this route names its project and `authorize` has already answered 404 for one outside the caller's scope
    const budgets = await listProjectBudgets(tx, null);
    const project = budgets.find((p) => p.id === projectId);
    if (project === undefined) return notFound(c);

    const items = await listChangeOrders(tx, projectId);
    const contract = await derivedContractValue(tx, projectId, project.agreedValue);
    const { state } = await projectStateOf(tx, projectId);

    return c.json({
      items: items.map((co) => ({ ...toChangeOrderResponse(co), reviewNote: co.reviewNote })),
      writesOpen: !READ_ONLY_STATES.has(state),
      decisionsOpen: takesDecisions(state),
      withdrawOpen: finishesVariations(state),
      handedOver: state === 'handed_over',
      contract: {
        original: contract.original === null ? null : toWire(contract.original),
        current: contract.current === null ? null : toWire(contract.current),
        approvedVariations: contract.approvedVariations,
        pendingVariations: contract.pendingVariations,
      },
    });
  });

  app.post('/:projectId/change-orders', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = createChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    if (parsed.data.projectId !== projectId) {
      return validationFailedRaw(c, 'projectId', 'must match the project in the path');
    }

    const tx = txOf(c);
    const ctx = tenantOf(c);
    const created = await createChangeOrder(
      tx,
      ctx,
      parsed.data,
      options.allocateNumber ? () => options.allocateNumber!(tx, ctx, 'sales_order') : undefined,
    );
    return c.json(toChangeOrderResponse(created), 201);
  });

  /** Send a draft for the firm's own review, on its way to the client. A zero-value variation is refused. */
  app.post('/:projectId/change-orders/:changeOrderId/submit', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) return notFound(c);

    const parsed = submitChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    // the change order must be this project's: another project's id is not found (CF-RG-29)
    const submitted = await submitChangeOrder(txOf(c), tenantOf(c), projectId, changeOrderId, parsed.data.expectedVersion);
    return c.json(toChangeOrderResponse(submitted));
  });

  /** Change a draft: what the firm's review or the client said no to is corrected here, and sent again. */
  app.put('/:projectId/change-orders/:changeOrderId', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) return notFound(c);
    const parsed = editChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(toChangeOrderResponse(await editChangeOrder(txOf(c), tenantOf(c), projectId, changeOrderId, parsed.data)));
  });

  /** Withdraw a variation, from anywhere but signed. */
  app.post('/:projectId/change-orders/:changeOrderId/withdraw', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) return notFound(c);
    const parsed = submitChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(toChangeOrderResponse(await withdrawChangeOrder(txOf(c), projectId, changeOrderId, parsed.data.expectedVersion)));
  });

  /** A client's no, back to a draft to change and send again. */
  app.post('/:projectId/change-orders/:changeOrderId/revise', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) return notFound(c);
    const parsed = submitChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    return c.json(toChangeOrderResponse(await reviseChangeOrder(txOf(c), projectId, changeOrderId, parsed.data.expectedVersion)));
  });

  /**
   * Record the client's decision. Once.
   *
   * The decision is an explicit closed union with a required signatory, and an
   * already-decided variation has no legal transition — which is what stops the
   * legacy's CO-04, where approving twice adds the money twice.
   */
  app.post('/:projectId/change-orders/:changeOrderId/decide', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) return notFound(c);

    const parsed = decideChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    // the change order must be this project's: another project's id is not found (CF-RG-29)
    const decided = await decideChangeOrder(
      txOf(c),
      projectId,
      changeOrderId,
      parsed.data.decision,
      parsed.data.signedBy,
      parsed.data.expectedVersion,
      // who recorded it: the staff member, whose grant `authorize` checked (`record_client_decision`, RPT-C-28)
      tenantOf(c).principal.id,
    );
    return c.json(toChangeOrderResponse(decided));
  });
  // ------------------------------------------------------------ drawings --

  app.get('/:projectId/drawings', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    return c.json({ items: await listDrawings(txOf(c), projectId) });
  });

  /**
   * Issue a revision.
   *
   * Any active revision of the same drawing number is superseded in the same
   * transaction. The legacy issues the supersede and the insert loose
   * (`change-orders.js:146`, `:152`), so a failure between them leaves two
   * active revisions or none.
   */
  app.post('/:projectId/drawings', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = issueDrawingInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    if (parsed.data.projectId !== projectId) {
      return validationFailedRaw(c, 'projectId', 'must match the project in the path');
    }
    return c.json(await issueDrawing(txOf(c), tenantOf(c), parsed.data), 201);
  });

  /** Withdraw a drawing. Not a delete — an issued drawing was on site. */
  app.post('/:projectId/drawings/:drawingId/withdraw', async (c) => {
    const projectId = c.req.param('projectId');
    const id = c.req.param('drawingId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(id).success) return notFound(c);
    return c.json(await withdrawDrawing(txOf(c), projectId, id));
  });
  // --------------------------------------------- estimation and takeoff --

  /**
   * Estimation items.
   *
   * The rate is computed from the four factors and stored. There is no rate
   * field on the request, and the response carries a **pre-tax** rate —
   * whether a BOQ rate carries GST is PO-16 and open.
   */
  app.get('/estimation/items', async (c) => {
    const page = readPage(c);
    if ('error' in page) return validationFailedRaw(c, 'cursor', page.error);
    const trade = c.req.query('trade');
    const paged = await listEstimationItems(txOf(c), page, trade);
    return c.json({
      items: paged.items.map(toEstimationResponse),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
    });
  });

  app.post('/estimation/items', async (c) => {
    const parsed = createEstimationItemInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    const created = await createEstimationItem(txOf(c), tenantOf(c), parsed.data);
    return c.json(toEstimationResponse(created), 201);
  });

  app.delete('/estimation/items/:itemId', async (c) => {
    const id = c.req.param('itemId');
    if (!z.uuid().safeParse(id).success) return notFound(c);
    await deleteEstimationItem(txOf(c), id);
    return c.body(null, 204);
  });

  // -------------------------------------------------------------- takeoff --

  app.get('/:projectId/takeoff', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);
    return c.json({ items: await listSheets(txOf(c), projectId) });
  });

  app.post('/:projectId/takeoff', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return notFound(c);

    const parsed = createTakeoffSheetInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    if (parsed.data.projectId !== projectId) {
      return validationFailedRaw(c, 'projectId', 'must match the project in the path');
    }
    return c.json(await createSheet(txOf(c), tenantOf(c), parsed.data), 201);
  });

  /**
   * Totals for a sheet.
   *
   * Items missing a rate are **named** rather than excluded — a total over the
   * priced subset looks complete and is not.
   */
  app.get('/:projectId/takeoff/:sheetId/summary', async (c) => {
    const projectId = c.req.param('projectId');
    const sheetId = c.req.param('sheetId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(sheetId).success) return notFound(c);
    return c.json(toSummaryResponse(await summariseSheet(txOf(c), projectId, sheetId)));
  });

  /** A sheet and its items, in their order: the sheet's page reads them to show and to save again (CF-PRJ-24). */
  app.get('/:projectId/takeoff/:sheetId/items', async (c) => {
    const projectId = c.req.param('projectId');
    const sheetId = c.req.param('sheetId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(sheetId).success) return notFound(c);
    return c.json(await readSheet(txOf(c), projectId, sheetId));
  });

  /** Items are saved as a set: the sheet is redrawn, not patched. */
  app.put('/:projectId/takeoff/:sheetId/items', async (c) => {
    const projectId = c.req.param('projectId');
    const sheetId = c.req.param('sheetId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(sheetId).success) return notFound(c);

    const parsed = saveTakeoffItemsInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);

    const summary = await saveItems(txOf(c), tenantOf(c), projectId, sheetId, parsed.data.items, parsed.data.expectedVersion);
    return c.json(toSummaryResponse(summary));
  });
  app.onError((error, c) => {
    if (error instanceof ProjectNotFound || error instanceof BoqLineNotFound) return notFound(c);
    if (error instanceof LeadNotFound || error instanceof LeadContactNotFound) {
      return leadNotFound(c);
    }
    // A merge refusal that names a missing opportunity is a 404, and every
    // other one is a 400. "No such opportunity" and "these two cannot be
    // merged" are different answers and a single status for both would make the
    // second read as a broken id.
    if (error instanceof HandoverRefused) {
      if (error.message === 'no such opportunity') return leadNotFound(c);
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: error.message,
          requestId: requestIdFor(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    if (error instanceof LeadMergeRefused) {
      if (error.message === 'no such opportunity') return leadNotFound(c);
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: error.message,
          requestId: requestIdFor(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    if (error instanceof LeadActivityRefused) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: error.message,
          requestId: requestIdFor(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    if (error instanceof DrawingNotFound) {
      // it names the drawing, not the project, which the caller addressed correctly (CF-RG-88)
      return c.json({ code: 'NOT_FOUND' as const, message: 'No such drawing.', requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
    }
    if (error instanceof ChangeOrderNotFound) {
      return notFound(c);
    }
    if (error instanceof EstimationItemNotFound || error instanceof TakeoffNotFound) {
      return notFound(c);
    }
    if (error instanceof ProjectReadOnly || error instanceof ProjectDecisionsClosed) {
      // a project no longer worked refuses the write and says why; the page shows the same banner
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof EstimationConflict) {
      // a name taken says so, and on its field (CF-PRJ-18): the form shows the sentence, not a code and a request id
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c), details: [{ path: 'itemName', reason: error.message }] },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof TakeoffRefused) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof DrawingRefused) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof ChangeOrderConflict || error instanceof ChangeOrderError) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (
      error instanceof LeadStaleWrite ||
      error instanceof LeadReferentNotFound ||
      error instanceof LeadNotConvertible
    ) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof BoqStaleWrite || error instanceof BoqLineInUse) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof DuplicateBoqLine) {
      // an item number taken says so, and on its field (CF-PRJ-18)
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c), details: [{ path: 'itemNo', reason: error.message }] },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    if (error instanceof BoqError) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    throw error;
  });

  return app;
}

function requestId(c: Context): string {
  return requestIdFor(c);
}

function notFound(c: Context): Response {
  return c.json(
    {
      code: 'NOT_FOUND' as const,
      message: 'No such project.',
      requestId: requestId(c),
    },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

function validationFailed(c: Context, error: z.ZodError): Response {
  return c.json(
    {
      code: 'VALIDATION_FAILED' as const,
      message: 'Some of the submitted values are not valid.',
      requestId: requestId(c),
      // Field paths only. Echoing the rejected value back is how a client's
      // contract value ends up in a browser console.
      details: error.issues.map((i) => ({ path: i.path.join('.'), reason: i.message })),
    },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/** Money leaves as digit-only wire strings, never as numbers. */
function writtenLine(l: WrittenLine): Record<string, unknown> {
  return {
    id: l.id,
    section: l.section,
    itemNo: l.itemNo,
    description: l.description,
    uom: l.uom,
    quantityMicros: l.quantityMicros.toString(),
    rate: toWire(l.rate),
    costRate: l.costRate === null ? null : toWire(l.costRate),
    amount: toWire(l.amount),
    version: l.version,
    // a line just written has not been through "BOQ approval", whatever it was before (J-12)
    awaitingApproval: true,
  };
}

function leadNotFound(c: Context): Response {
  return c.json(
    { code: 'NOT_FOUND' as const, message: 'No such lead.', requestId: requestId(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

/** Money leaves as a digit-only wire string. */
function toLeadResponse(l: Lead): Record<string, unknown> {
  return {
    id: l.id,
    canHandOver: canHandOver(l),
    clientName: l.clientName,
    contactName: l.contactName,
    phone: l.phone,
    email: l.email,
    stage: l.stage,
    estimatedValue: toWire(l.estimatedValue),
    probabilityPct: l.probabilityPct,
    projectType: l.projectType,
    source: l.source,
    city: l.city,
    consultant: l.consultant,
    ownerId: l.ownerId,
    expectedClose: l.expectedClose,
    notes: l.notes,
    nextFollowupOn: l.nextFollowupOn,
    nextFollowupKind: l.nextFollowupKind,
    closedOn: l.closedOn,
    lostReason: l.lostReason,
    convertedProjectId: l.convertedProjectId,
    convertedProjectCode: l.convertedProjectCode,
    version: l.version,
  };
}

/** Money leaves as a digit-only wire string. */
export function toChangeOrderResponse(co: StoredChangeOrder): Record<string, unknown> {
  return {
    id: co.id,
    projectId: co.projectId,
    number: co.number,
    title: co.title,
    description: co.description,
    costImpact: toWire(co.costImpact),
    state: co.state,
    submittedAt: co.submittedAt === null ? null : co.submittedAt.toISOString(),
    decidedBy: co.decidedBy,
    signedBy: co.signedBy,
    decidedAt: co.decidedAt === null ? null : co.decidedAt.toISOString(),
    version: co.version,
  };
}

function validationFailedRaw(c: Context, path: string, reason: string): Response {
  return c.json(
    {
      code: 'VALIDATION_FAILED' as const,
      message: 'Some of the submitted values are not valid.',
      requestId: requestId(c),
      details: [{ path, reason }],
    },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/** Money leaves as digit-only wire strings. */
function toEstimationResponse(i: EstimationItem): Record<string, unknown> {
  return {
    id: i.id,
    itemName: i.itemName,
    trade: i.trade,
    uom: i.uom,
    materialCost: toWire(i.materialCost),
    labourCost: toWire(i.labourCost),
    equipmentCost: toWire(i.equipmentCost),
    overheadBp: i.overheadBp,
    marginBp: i.marginBp,
    benchmark: i.benchmark,
    version: i.version,
    // Recomputed from the stored factors on every read, so the figure shown and
    // the figure used cannot disagree — which is EST-02 turned around.
    analysis: {
      directCost: toWire(i.analysis.directCost),
      overhead: toWire(i.analysis.overhead),
      costWithOverhead: toWire(i.analysis.costWithOverhead),
      margin: toWire(i.analysis.margin),
      baseRate: toWire(i.analysis.baseRate),
    },
  };
}

/** Totals leave as wire strings; the unpriced and uncosted items are named. */
function toSummaryResponse(sum: {
  itemCount: number;
  unpricedItems: readonly string[];
  uncostedItems: readonly string[];
  value: bigint | null;
  cost: bigint | null;
}): Record<string, unknown> {
  return {
    itemCount: sum.itemCount,
    unpricedItems: sum.unpricedItems,
    uncostedItems: sum.uncostedItems,
    value: sum.value === null ? null : sum.value.toString(),
    cost: sum.cost === null ? null : sum.cost.toString(),
  };
}
