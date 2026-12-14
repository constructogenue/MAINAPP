import { randomUUID } from 'node:crypto';
import { LEAD_STAGE_WORDS, emailAddress, phoneNumber, type Paise, type TenantContext } from '@cog/contracts';
import { fromWire } from '@cog/money';
import { ShownRefusal, searchPattern, phoneDigits, finishPage, keyset, precedingFilter, todayInIndia, type PageQuery } from '@cog/service-kit';
import type { PipelineLine } from '../domain/pipeline.js';
import type { TxLike } from './boq-writes.js';
import { resolveOrCreateClientId } from './clients.js';

/**
 * Leads.
 *
 * **A replacement.** Every legacy write carries something ADR-0014 forbids.
 *
 * | Legacy | Why it is not ported |
 * |---|---|
 * | `estimated_value REAL` (`migrations.js:415`), multiplied by a probability in the browser (`CrmView.js:53`) | `bigint` paise, and the weighted figure is computed here |
 * | Four different stage→probability ladders (CRM-01) | The probability is stored as entered and never derived. Inventing a fifth ladder would be worse than storing what somebody typed |
 * | `id = 'OPP-' + Math.floor(100 + Math.random() * 900)` (`crm.js:57`) against a `TEXT PRIMARY KEY` — 900 values | uuid |
 * | `assigned_to` is `payload.owner \|\| session?.name \|\| 'Sales Team'` (`:78`) — a display name or a literal | A principal id with a composite FK |
 * | `expected_close` defaults to the literal `'15 Dec 2026'` (`:81`) | NULL. A date nobody chose is not a date |
 * | `convertLeadToProject` creates a project with `code = 'PRJ-' + Math.floor(2000 + Math.random() * 8000)` (`:179`) | The project code is supplied, and the conversion records which project the lead became |
 *
 * **The weighted pipeline is computed here, not in a browser.** `CrmView.js:53`
 * does `value * (probability / 100)` on a float and `:157` divides by 10,000,000
 * to show crores. That is money arithmetic in a client, twice over.
 */

const FK_VIOLATION = '23503';

export class LeadNotFound extends Error {
  override readonly name = 'LeadNotFound';
}

export class LeadStaleWrite extends Error {
  override readonly name = 'LeadStaleWrite';
}

export class LeadReferentNotFound extends Error {
  override readonly name = 'LeadReferentNotFound';
}

export class LeadNotConvertible extends Error {
  override readonly name = 'LeadNotConvertible';
}

export interface LeadInput {
  readonly clientName: string;
  readonly contactName?: string | undefined;
  readonly phone?: string | undefined;
  readonly email?: string | undefined;
  readonly stage: string;
  readonly estimatedValue: string;
  readonly probabilityPct: number;
  readonly projectType?: string | undefined;
  readonly source?: string | undefined;
  readonly city?: string | undefined;
  readonly consultant?: string | undefined;
  readonly ownerId?: string | undefined;
  readonly expectedClose?: string | undefined;
  readonly notes?: string | undefined;
  /** The contact named is also the lead's first Contact (J-03). Create only. */
  readonly firstContact?: boolean | undefined;
}

export interface UpdateLeadInput extends LeadInput {
  readonly expectedVersion: number;
}

export type NextStepKind = 'call' | 'meeting' | 'email' | 'site_visit' | 'note';

export interface Lead {
  readonly id: string;
  readonly clientName: string;
  readonly contactName: string;
  readonly phone: string;
  readonly email: string;
  readonly stage: string;
  readonly estimatedValue: Paise;
  readonly probabilityPct: number;
  readonly projectType: string;
  readonly source: string;
  readonly city: string;
  readonly consultant: string;
  readonly ownerId: string | null;
  readonly expectedClose: string | null;
  readonly nextFollowupOn: string | null;
  readonly nextFollowupKind: NextStepKind | null;
  readonly closedOn: string | null;
  readonly lostReason: string;
  readonly notes: string;
  readonly convertedProjectId: string | null;
  /** The code of the project it became, for the lead to name it (J-01). */
  readonly convertedProjectCode: string | null;
  readonly version: number;
}

/** A lead lost, with a reason (`markLeadLost`). */
const LOST_STAGES: readonly string[] = ['unqualified', 'rejected'];

/** Stages that are still in play. Won, unqualified and rejected are decided. */
const OPEN_STAGES = ['lead', 'qualified', 'proposal_shared', 'negotiation'] as const;

/**
 * Won is the handover's (RPT-D-23): a lead becomes Won in the statement that names the project it became (`convertLead`),
 * never by its stage being set. Set by hand, Won left a lead with no project, counted won in the pipeline and offered
 * nothing to hand over. Every other move a salesperson makes stays theirs: forward a stage or several (a lead met already
 * negotiating), back, and reopening a lost one. Lost is Close as lost's (CF-CRM-05).
 */
export const WON_BY_HANDOVER = 'A lead is won by handing it over to delivery, which makes its project: use Hand over to delivery.';

/** Whether this lead can still be handed over to delivery: what `convertLead` would accept, for a screen to offer. */
export function canHandOver(lead: Pick<Lead, 'stage' | 'convertedProjectId'>): boolean {
  return lead.convertedProjectId === null && OPEN_STAGES.includes(lead.stage as (typeof OPEN_STAGES)[number]);
}

const COLUMNS = `id, client_name, contact_name, phone, email, stage,
                 estimated_value::text AS estimated_value, probability_pct,
                 project_type, source, city, consultant, owner_id,
                 expected_close::text AS expected_close, notes,
                 next_followup_on::text AS next_followup_on, next_followup_kind,
                 closed_on::text AS closed_on, lost_reason,
                 converted_project_id,
                 (SELECT p.code FROM projects.projects p WHERE p.id = converted_project_id) AS converted_project_code,
                 version`;

type Row = {
  id: string;
  client_name: string;
  contact_name: string;
  phone: string;
  email: string;
  stage: string;
  estimated_value: string;
  probability_pct: number;
  project_type: string;
  source: string;
  city: string;
  consultant: string;
  owner_id: string | null;
  expected_close: string | null;
  next_followup_on: string | null;
  next_followup_kind: NextStepKind | null;
  closed_on: string | null;
  lost_reason: string;
  notes: string;
  converted_project_id: string | null;
  converted_project_code: string | null;
  version: number;
};

function toLead(r: Row): Lead {
  return {
    id: r.id,
    clientName: r.client_name,
    contactName: r.contact_name,
    phone: r.phone,
    email: r.email,
    stage: r.stage,
    estimatedValue: fromWire(r.estimated_value),
    probabilityPct: r.probability_pct,
    projectType: r.project_type,
    source: r.source,
    city: r.city,
    consultant: r.consultant,
    ownerId: r.owner_id,
    expectedClose: r.expected_close,
    nextFollowupOn: r.next_followup_on,
    nextFollowupKind: r.next_followup_kind,
    closedOn: r.closed_on,
    lostReason: r.lost_reason,
    notes: r.notes,
    convertedProjectId: r.converted_project_id,
    convertedProjectCode: r.converted_project_code,
    version: r.version,
  };
}

export type LeadSortKey = 'value' | 'created';

/** `value` sorts on `estimated_value`, `created` on `created_at` — both `NOT NULL`, so neither needs a `COALESCE`. */
const LEAD_SORT_COLUMN: Record<
  LeadSortKey,
  { readonly column: string; readonly keyType: 'numeric' | 'timestamptz' }
> = {
  value: { column: 'leads.estimated_value', keyType: 'numeric' },
  created: { column: 'leads.created_at', keyType: 'timestamptz' },
};

export interface LeadListFilter {
  readonly stage?: string | undefined;
  readonly q?: string | undefined;
}

export interface LeadListSort {
  readonly key: LeadSortKey;
  readonly desc: boolean;
}

export interface LeadListPage {
  readonly items: readonly Lead[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
}

/**
 * The pipeline, windowed.
 *
 * The sort column is read back aliased `sort_key`, whichever column it is —
 * `estimated_value` for `value`, `created_at` for `created` — so the cursor
 * never has to carry which sort produced it, only the value and the id.
 */
export async function listLeads(
  tx: TxLike,
  page: PageQuery,
  sort: LeadListSort,
  filter: LeadListFilter,
): Promise<LeadListPage> {
  const { column, keyType } = LEAD_SORT_COLUMN[sort.key];
  const params: unknown[] = [
    filter.stage ?? null,
    searchPattern(filter.q),
    phoneDigits(filter.q),
  ];
  // a merged lead lives on in the one it went into (`lead-merge.ts`), and one such row in a list answered a stage the contract does
  // not hold, which took every leads screen down for the tenant (CF-CRM-02)
  const where = `merged_into_id IS NULL
             AND ($1::text IS NULL OR stage = $1)
             AND ($2::text IS NULL OR client_name ILIKE $2 OR contact_name ILIKE $2
                  OR phone ILIKE $2 OR email ILIKE $2 OR city ILIKE $2
                  -- the owner, by the name the screen shows or the address behind it (CF-CRM-16)
                  OR EXISTS (SELECT 1 FROM identity.principals o
                              WHERE o.tenant_id = leads.tenant_id AND o.id = leads.owner_id
                                AND (o.display_name ILIKE $2 OR o.email ILIKE $2))
                  -- a phone number's digits, however it was spaced when it was typed in (D-08)
                  OR ($3::text IS NOT NULL AND regexp_replace(phone, '[^0-9]', '', 'g') LIKE '%' || $3 || '%'))`;
  const k = keyset(page, column, 'id', keyType, sort.desc, params.length + 1);
  const rows = await tx.query<Row & { sort_key: string }>(
    `SELECT ${COLUMNS}, ${column}::text AS sort_key
       FROM projects.leads
      WHERE ${where}
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${params.length + k.params.length + 1}`,
    [...params, ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.sort_key, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter(column, 'id', keyType, sort.desc, first === undefined ? undefined : { key: first.sort_key, id: first.id }, params.length + 1);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM projects.leads WHERE ${where}`,
    [...params, ...before.params],
  );
  return {
    items: paged.items.map(toLead),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

/**
 * Every lead's value, probability and stage, under the same stage filter as
 * the list — three narrow columns, no `LIMIT`. `pipelineTotals` aggregates
 * over the tenant's WHOLE pipeline, not a screen, and a tenant's lead count
 * bounds what this reads.
 */
export async function listLeadTotalsInput(tx: TxLike, stage?: string): Promise<PipelineLine[]> {
  const rows = await tx.query<{ estimated_value: string; probability_pct: number; stage: string }>(
    `SELECT estimated_value::text AS estimated_value, probability_pct, stage
       FROM projects.leads
      WHERE merged_into_id IS NULL
        AND ($1::text IS NULL OR stage = $1)`,
    [stage ?? null],
  );
  return rows.map((r) => ({
    value: fromWire(r.estimated_value),
    probabilityPct: r.probability_pct,
    stage: r.stage,
  }));
}

/**
 * The two sales facts a pipeline cannot answer from its stages alone: what
 * was won this quarter (by `closed_on`, 0086) and when the next site visit
 * is. Over every lead, never a window. Leads closed before 0086 carry no
 * date and are not in the quarter — stated on the contract, not guessed.
 */
export async function salesMoments(tx: TxLike): Promise<{
  wonThisQuarter: { since: string; count: number; value: Paise };
  nextSiteVisit: { leadId: string; clientName: string; on: string } | null;
}> {
  const [won] = await tx.query<{ since: string; n: number; value: string }>(
    `WITH today AS (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS d)
     SELECT date_trunc('quarter', today.d)::date::text AS since,
            count(l.id)::int AS n,
            COALESCE(SUM(l.estimated_value), 0)::text AS value
       FROM today
       LEFT JOIN projects.leads l
         ON l.stage = 'won'
        AND l.closed_on >= date_trunc('quarter', today.d)::date
        AND l.closed_on <= today.d
      GROUP BY today.d`,
  );
  const visits = await tx.query<{ id: string; client_name: string; next_on: string }>(
    `SELECT id, client_name, next_followup_on::text AS next_on
       FROM projects.leads
      WHERE next_followup_kind = 'site_visit'
        AND next_followup_on >= (now() AT TIME ZONE 'Asia/Kolkata')::date
        AND stage IN ('lead', 'qualified', 'proposal_shared', 'negotiation')
      ORDER BY next_followup_on, id
      LIMIT 1`,
  );
  const visit = visits[0];
  return {
    wonThisQuarter: {
      since: won?.since ?? '',
      count: won?.n ?? 0,
      value: fromWire(won?.value ?? '0'),
    },
    nextSiteVisit:
      visit === undefined ? null : { leadId: visit.id, clientName: visit.client_name, on: visit.next_on },
  };
}

export async function getLead(tx: TxLike, id: string): Promise<Lead> {
  const rows = await tx.query<Row>(`SELECT ${COLUMNS} FROM projects.leads WHERE id = $1 AND merged_into_id IS NULL`, [id]);
  const row = rows[0];
  if (row === undefined) throw new LeadNotFound(`no such lead: ${id}`);
  return toLead(row);
}

/**
 * An open lead's expected close is when it is expected to be decided, so a day already past cannot be it (D-13): either
 * the lead was decided and the stage says otherwise, or the day was mistyped. A lead won or lost is history and its close
 * may be any day. Said by the field, as a contract's refusal is.
 */
function refusePassedClose(stage: string, expectedClose: string | undefined | null): void {
  if (expectedClose === undefined || expectedClose === null || expectedClose === '') return;
  if (!(OPEN_STAGES as readonly string[]).includes(stage)) return;
  if (expectedClose >= todayInIndia()) return;
  throw new ShownRefusal('VALIDATION_FAILED', 'An expected close is a day still to come; this one has passed.', [
    { path: 'expectedClose', reason: 'cannot be before today' },
  ]);
}

/**
 * The same enquiry entered twice (D-12): an open lead for the same client, by the same phone. The client's name compares
 * in any case and the phone by its digits exactly (`phoneDigits`): "+91 98765 43210" and "98765 43210" differ by the country
 * code and are not the same number written two ways here. A lead won, lost or not taken up is history,
 * and a new enquiry from the same client is a new lead. Asked under a lock on the client and the number, so two saves of
 * one enquiry cannot both pass. A lead with no phone is not compared: a name alone is too weak to refuse on.
 */
async function refuseOpenTwin(tx: TxLike, tenantId: string, input: LeadInput, exceptId: string | null = null): Promise<void> {
  const digits = phoneDigits(input.phone ?? '');
  if (digits === null) return;
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('projects.leads.twin:' || $1 || ':' || lower($2) || ':' || $3, 0))`, [
    tenantId,
    input.clientName,
    digits,
  ]);
  const twin = await tx.query(
    `SELECT 1 FROM projects.leads
      WHERE lower(client_name) = lower($1)
        AND regexp_replace(phone, '[^0-9]', '', 'g') = $2
        AND stage IN (${OPEN_STAGES.map((stage) => `'${stage}'`).join(', ')})
        AND converted_project_id IS NULL
        AND merged_into_id IS NULL
        AND ($3::uuid IS NULL OR id <> $3::uuid)`,
    [input.clientName, digits, exceptId],
  );
  if (twin.length > 0) throw new LeadTwin(`A lead for ${input.clientName} on ${input.phone ?? ''} already exists: open it rather than adding it again.`);
}

/** An open lead for the same client by the same phone exists already (D-12): a conflict, said in the person's words. */
export class LeadTwin extends ShownRefusal {
  override readonly name: string = 'LeadTwin';
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

export async function createLead(
  tx: TxLike,
  ctx: TenantContext,
  input: LeadInput,
): Promise<Lead> {
  // as `updateLead`: a lead starts somewhere it can be worked, and is lost later, with a reason (CF-CRM-05), or won by its
  // handover (RPT-D-23)
  if (LOST_STAGES.includes(input.stage)) throw new LeadNotConvertible('A lost lead needs a reason: use Close as lost.');
  if (input.stage === 'won') throw new LeadNotConvertible(WON_BY_HANDOVER);
  refusePassedClose(input.stage, input.expectedClose);
  await refuseOpenTwin(tx, ctx.tenantId, input);
  const id = randomUUID();
  const existingClient = (
    await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects.clients WHERE lower(name) = lower($1) LIMIT 1`,
      [input.clientName.trim()],
    )
  )[0];
  try {
    await tx.query(
      `INSERT INTO projects.leads
         (tenant_id, id, client_id, client_name, contact_name, phone, email, stage,
          estimated_value, probability_pct, project_type, source, city,
          consultant, owner_id, expected_close, notes, closed_on)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
               CASE WHEN $8::text IN ('won', 'unqualified', 'rejected') THEN (now() AT TIME ZONE 'Asia/Kolkata')::date END)`,
      [
        ctx.tenantId,
        id,
        existingClient?.id ?? null,
        existingClient?.name ?? input.clientName.trim(),
        input.contactName ?? '',
        input.phone ?? '',
        input.email ?? '',
        input.stage,
        fromWire(input.estimatedValue),
        input.probabilityPct,
        input.projectType ?? '',
        input.source ?? '',
        input.city ?? '',
        input.consultant ?? '',
        input.ownerId ?? null,
        // NULL, not the legacy's literal '15 Dec 2026'.
        input.expectedClose ?? null,
        input.notes ?? '',
      ],
    );
  } catch (error) {
    throw asReferentError(error);
  }
  // the contact typed on New lead, under Contacts too (J-03): primary, being the only one, in the same transaction
  const contactName = (input.contactName ?? '').trim();
  if (input.firstContact === true && contactName !== '') {
    await tx.query(
      `INSERT INTO projects.lead_contacts (tenant_id, id, lead_id, name, phone, email, is_primary)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, true)`,
      [ctx.tenantId, id, contactName, input.phone ?? '', input.email ?? ''],
    );
  }
  return getLead(tx, id);
}

/** A changed value held to its rule, refused naming its field, as the contract refuses a new lead's (D-15). */
function refuseChanged(path: 'phone' | 'email', typed: string, stored: string, rule: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ message: string }> } } }): void {
  if (typed === stored) return;
  const checked = rule.safeParse(typed);
  if (checked.success) return;
  const reason = checked.error?.issues[0]?.message ?? 'is not valid';
  throw new ShownRefusal('VALIDATION_FAILED', `The ${path} ${reason}.`, [{ path, reason }]);
}

/** A lead that became a project keeps the stage that says so. */
export async function refuseIfHandedOver(tx: TxLike, id: string): Promise<void> {
  const rows = await tx.query<{ code: string }>(
    `SELECT p.code
       FROM projects.leads l
       JOIN projects.projects p ON p.id = l.converted_project_id
      WHERE l.id = $1`,
    [id],
  );
  const project = rows[0];
  if (project !== undefined) throw new LeadNotConvertible(`This lead became ${project.code} and cannot change stage.`);
}

export async function updateLead(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  input: UpdateLeadInput,
): Promise<Lead> {
  const current = await tx.query<{
    version: number;
    stage: string;
    expected_close: string | null;
    client_name: string;
    phone: string;
    email: string;
  }>(
    `SELECT version, stage, expected_close::text AS expected_close, client_name, phone, email
       FROM projects.leads WHERE id = $1 AND merged_into_id IS NULL`,
    [id],
  );
  const found = current[0];
  if (found === undefined) throw new LeadNotFound(`no such lead: ${id}`);
  if (found.version !== input.expectedVersion) {
    throw new LeadStaleWrite(
      `this lead was modified by someone else (expected version ${input.expectedVersion}, found ${found.version})`,
    );
  }
  // a close already on file stays as it is, passed or not: only a day typed now is asked about (D-13)
  if ((input.expectedClose ?? null) !== found.expected_close) refusePassedClose(input.stage, input.expectedClose);
  // a phone or email that changes is held to D-15's rule; one saved before it is left as it is
  refuseChanged('phone', input.phone ?? '', found.phone, phoneNumber(32));
  refuseChanged('email', input.email ?? '', found.email, emailAddress(320));
  // an edit that makes this lead the twin of another open one (a client or phone changed, or a lost lead reopened) is
  // refused as a new lead would be (D-12)
  const opens = (OPEN_STAGES as readonly string[]).includes(input.stage);
  const wasOpen = (OPEN_STAGES as readonly string[]).includes(found.stage);
  const sameNumber = phoneDigits(input.phone ?? '') === phoneDigits(found.phone);
  if (opens && (!wasOpen || input.clientName.toLowerCase() !== found.client_name.toLowerCase() || !sameNumber)) {
    await refuseOpenTwin(tx, ctx.tenantId, input, id);
  }
  // only a won lead may name a project (`leads_converted_check`): said as itself, not as the constraint's generic refusal (CF-CRM-04)
  if (input.stage !== 'won') await refuseIfHandedOver(tx, id);
  // and a lead is won by its handover, not by its stage (RPT-D-23); a lead already won keeps it through any other edit
  if (input.stage === 'won' && found.stage !== 'won') throw new LeadNotConvertible(WON_BY_HANDOVER);
  // losing a lead asks why, and clears its next step (CF-CRM-05): Close as lost does both. Written here, it did neither.
  if (LOST_STAGES.includes(input.stage) && !LOST_STAGES.includes(found.stage)) {
    throw new LeadNotConvertible('A lost lead needs a reason: use Close as lost.');
  }

  let rows: Row[];
  try {
    rows = await tx.query<Row>(
      `UPDATE projects.leads
          SET client_name = $2, contact_name = $3, phone = $4, email = $5,
              stage = $6, estimated_value = $7, probability_pct = $8,
              project_type = $9, source = $10, city = $11, consultant = $12,
              owner_id = $13, expected_close = $14, notes = $15,
              -- a lost lead reopened is no longer lost, and the reason goes with it (CF-CRM-04)
              lost_reason = CASE WHEN $6::text IN ('unqualified', 'rejected') THEN lost_reason ELSE '' END,
              -- Stamped on the move INTO a closed stage, kept while it stays
              -- there, cleared when the lead reopens. Every SET expression
              -- reads the row as it was, so \`stage\` here is the old stage.
              closed_on = CASE
                WHEN $6::text NOT IN ('won', 'unqualified', 'rejected') THEN NULL
                WHEN stage = $6::text THEN closed_on
                ELSE (now() AT TIME ZONE 'Asia/Kolkata')::date
              END,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $16
      RETURNING ${COLUMNS}`,
      [
        id,
        input.clientName,
        input.contactName ?? '',
        input.phone ?? '',
        input.email ?? '',
        input.stage,
        fromWire(input.estimatedValue),
        input.probabilityPct,
        input.projectType ?? '',
        input.source ?? '',
        input.city ?? '',
        input.consultant ?? '',
        input.ownerId ?? null,
        input.expectedClose ?? null,
        input.notes ?? '',
        input.expectedVersion,
      ],
    );
  } catch (error) {
    throw asReferentError(error);
  }

  const row = rows[0];
  if (row === undefined) {
    throw new LeadStaleWrite(
      'this lead was modified by someone else while the change was being saved',
    );
  }
  await recordStageMove(tx, ctx, id, found.stage, input.stage);
  return toLead(row);
}

/** The contract says the server writes this (`leadActivityInput`), and nothing did (CF-CRM-05). */
async function recordStageMove(tx: TxLike, ctx: TenantContext, id: string, from: string, to: string): Promise<void> {
  if (from === to) return;
  await tx.query(
    `INSERT INTO projects.lead_activities
       (tenant_id, lead_id, kind, summary, detail, occurred_on, recorded_by)
     VALUES ($1, $2, 'stage_change', $3, '', (now() AT TIME ZONE 'Asia/Kolkata')::date, $4)`,
    [ctx.tenantId, id, `${LEAD_STAGE_WORDS[from] ?? from} to ${LEAD_STAGE_WORDS[to] ?? to}`, ctx.principal.id],
  );
}

export async function deleteLead(tx: TxLike, id: string): Promise<void> {
  const lead = (
    await tx.query<{ merged: boolean; code: string | null; kept: boolean }>(
      `SELECT l.merged_into_id IS NOT NULL AS merged,
              p.code,
              EXISTS (SELECT 1 FROM projects.lead_merges m WHERE m.primary_id = l.id) AS kept
         FROM projects.leads l
         LEFT JOIN projects.projects p ON p.id = l.converted_project_id
        WHERE l.id = $1`,
      [id],
    )
  )[0];
  if (lead === undefined || lead.merged) throw new LeadNotFound(`no such lead: ${id}`);
  // said as themselves: left to the foreign keys that hold them, both are the generic conflict (CF-CRM-08)
  if (lead.code !== null) throw new LeadNotConvertible(`This lead cannot be deleted: it has become a project, ${lead.code}.`);
  if (lead.kept) throw new LeadNotConvertible('This lead cannot be deleted: other leads were merged into it, and it holds their records.');
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM projects.leads WHERE id = $1 RETURNING id`,
    [id],
  );
  if (rows[0] === undefined) throw new LeadNotFound(`no such lead: ${id}`);
}

/**
 * Mark a lead won, against the project it became.
 *
 * **The project is created by the caller first, and its id is passed in.** The
 * legacy does it the other way — `convertLeadToProject` (`crm.js:165`) invents a
 * project code with `Math.random()` and creates the project itself, so a lead
 * conversion is also a project creation with a random primary key and no
 * opportunity to name it.
 *
 * The lead is not deleted and its stage is set to `won` in the same statement,
 * which the `leads_converted_check` constraint requires: only a won lead may
 * name a project.
 */
export async function convertLead(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  projectId: string,
  expectedVersion: number,
  /** Naming the project a lead became. A won lead can do that, and is not handed over (CF-CRM-03, CF-CRM-06). */
  attaching = false,
): Promise<Lead> {
  const lead = await getLead(tx, id);
  if (lead.version !== expectedVersion) {
    throw new LeadStaleWrite(
      `this lead was modified by someone else (expected version ${expectedVersion}, found ${lead.version})`,
    );
  }
  if (lead.convertedProjectId !== null) {
    throw new LeadNotConvertible('this lead has already been converted');
  }
  if (!canHandOver(lead) && !(attaching && lead.stage === 'won')) {
    throw new LeadNotConvertible(`a lead at stage ${lead.stage} cannot be converted`);
  }

  const resolvedClient = await resolveOrCreateClientId(tx, ctx.tenantId, {
    clientName: lead.clientName,
    contactPerson: lead.contactName,
    email: lead.email,
    phone: lead.phone,
    city: lead.city,
  });

  let rows: Row[];
  try {
    rows = await tx.query<Row>(
      `UPDATE projects.leads
          SET stage = 'won',
              converted_project_id = $2,
              client_id = COALESCE(client_id, $4),
              -- when it was won, which attaching a lead won last quarter does not move: the quarter's figures count by this
              closed_on = CASE WHEN stage = 'won' THEN closed_on ELSE (now() AT TIME ZONE 'Asia/Kolkata')::date END,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $3
      RETURNING ${COLUMNS}`,
      [id, projectId, expectedVersion, resolvedClient.clientId],
    );
    await tx.query(
      `UPDATE projects.projects SET client_id = COALESCE(client_id, $2) WHERE id = $1`,
      [projectId, resolvedClient.clientId],
    );
  } catch (error) {
    throw asReferentError(error);
  }
  const row = rows[0];
  if (row === undefined) {
    throw new LeadStaleWrite('this lead was modified by someone else while it was being converted');
  }
  await recordStageMove(tx, ctx, id, lead.stage, 'won');
  return toLead(row);
}

function asReferentError(error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code === FK_VIOLATION) {
    return new LeadReferentNotFound(
      'that owner or project does not exist in this organisation',
    );
  }
  return error;
}
