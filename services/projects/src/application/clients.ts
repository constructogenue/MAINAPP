import { randomUUID } from 'node:crypto';
import type { CreateClientInput, UpdateClientInput } from '@cog/contracts';
import type { TxLike } from './boq-writes.js';
import { CONTRACT_VALUE_SQL } from './contract-value.js';

type ClientRow = {
  id: string;
  code: string;
  name: string;
  company_name: string;
  contact_person: string;
  email: string;
  phone: string;
  gstin: string;
  pan: string;
  billing_address: string;
  city: string;
  state: string;
  pincode: string;
  payment_terms: string;
  status: string;
  onboarding_status: string;
  notes: string;
  project_count?: number;
  lead_count?: number;
  total_contract_value?: string;
  created_at: string;
  updated_at: string;
  version: number;
};

function toClient(row: ClientRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    companyName: row.company_name,
    contactPerson: row.contact_person,
    email: row.email,
    phone: row.phone,
    gstin: row.gstin,
    pan: row.pan,
    billingAddress: row.billing_address,
    city: row.city,
    state: row.state,
    pincode: row.pincode,
    paymentTerms: row.payment_terms,
    status: row.status,
    onboardingStatus: row.onboarding_status,
    notes: row.notes,
    ...(row.project_count !== undefined ? { projectCount: row.project_count } : {}),
    ...(row.lead_count !== undefined ? { leadCount: row.lead_count } : {}),
    ...(row.total_contract_value !== undefined ? { totalContractValue: row.total_contract_value } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

export async function listClients(
  tx: TxLike,
  opts: { status?: string | undefined; q?: string | undefined; limit?: number; offset?: number } = {},
) {
  const status = opts.status || null;
  const like = opts.q ? `%${opts.q.trim()}%` : null;
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rows = await tx.query<ClientRow>(
    `SELECT c.id, c.code, c.name, c.company_name, c.contact_person, c.email, c.phone,
            c.gstin, c.pan, c.billing_address, c.city, c.state, c.pincode, c.payment_terms,
            c.status, c.onboarding_status, c.notes,
            c.created_at::text AS created_at, c.updated_at::text AS updated_at, c.version,
            COALESCE(p.project_count, 0)::int AS project_count,
            COALESCE(p.total_contract_value, 0)::text AS total_contract_value,
            COALESCE(l.lead_count, 0)::int AS lead_count
       FROM projects.clients c
       LEFT JOIN (
         SELECT client_id,
                COUNT(*)::int AS project_count,
                COALESCE(SUM(COALESCE(${CONTRACT_VALUE_SQL}, original_value, 0)), 0)::bigint AS total_contract_value
           FROM projects.projects
          WHERE client_id IS NOT NULL
          GROUP BY client_id
       ) p ON p.client_id = c.id
       LEFT JOIN (
         SELECT client_id, COUNT(*)::int AS lead_count
           FROM projects.leads
          WHERE client_id IS NOT NULL
          GROUP BY client_id
       ) l ON l.client_id = c.id
      WHERE ($1::text IS NULL OR c.status = $1)
        AND ($2::text IS NULL OR c.name ILIKE $2 OR c.company_name ILIKE $2 OR c.code ILIKE $2 OR c.contact_person ILIKE $2 OR c.gstin ILIKE $2 OR c.city ILIKE $2)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $3 OFFSET $4`,
    [status, like, limit, offset],
  );

  const [summaryRow] = await tx.query<{
    total: number;
    active: number;
    onboarding: number;
    filtered_count: number;
    total_contract_value: string;
  }>(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE c.status = 'active')::int AS active,
       COUNT(*) FILTER (WHERE c.status = 'onboarding' OR c.onboarding_status <> 'completed')::int AS onboarding,
       COUNT(*) FILTER (
         WHERE ($1::text IS NULL OR c.status = $1)
           AND ($2::text IS NULL OR c.name ILIKE $2 OR c.company_name ILIKE $2 OR c.code ILIKE $2 OR c.contact_person ILIKE $2 OR c.gstin ILIKE $2 OR c.city ILIKE $2)
       )::int AS filtered_count,
       COALESCE((
         SELECT SUM(COALESCE(${CONTRACT_VALUE_SQL}, original_value, 0))
           FROM projects.projects
          WHERE client_id IS NOT NULL
       ), 0)::text AS total_contract_value
      FROM projects.clients c`,
    [status, like],
  );

  return {
    items: rows.map(toClient),
    nextCursor: null,
    prevCursor: null,
    count: summaryRow?.filtered_count ?? rows.length,
    position: offset,
    summary: {
      total: summaryRow?.total ?? 0,
      active: summaryRow?.active ?? 0,
      onboarding: summaryRow?.onboarding ?? 0,
      totalContractValue: summaryRow?.total_contract_value ?? '0',
    },
  };
}

export async function getClient(tx: TxLike, clientId: string) {
  const [row] = await tx.query<ClientRow>(
    `SELECT id, code, name, company_name, contact_person, email, phone,
            gstin, pan, billing_address, city, state, pincode, payment_terms,
            status, onboarding_status, notes,
            created_at::text AS created_at, updated_at::text AS updated_at, version
       FROM projects.clients
      WHERE id = $1`,
    [clientId],
  );
  if (!row) return null;

  const projects = await tx.query<{
    id: string;
    code: string;
    name: string;
    client_id: string | null;
    client_name: string;
    state: string;
    started_on: string | null;
    handed_over_on: string | null;
    original_value: string | null;
    contract_value: string | null;
  }>(
    `SELECT id, code, name, client_id, client_name, state, started_on::text AS started_on,
            handed_over_on::text AS handed_over_on, original_value::text AS original_value,
            ${CONTRACT_VALUE_SQL}::text AS contract_value
       FROM projects.projects
      WHERE client_id = $1 OR lower(trim(client_name)) = lower(trim($2))
      ORDER BY created_at DESC`,
    [clientId, row.name],
  );

  const leads = await tx.query<{
    id: string;
    client_name: string;
    stage: string;
    estimated_value: string;
    probability_pct: number;
    city: string;
    converted_project_id: string | null;
  }>(
    `SELECT id, client_name, stage, estimated_value::text AS estimated_value,
            probability_pct, city, converted_project_id
       FROM projects.leads
      WHERE client_id = $1 OR lower(trim(client_name)) = lower(trim($2))
      ORDER BY created_at DESC`,
    [clientId, row.name],
  );

  return {
    ...toClient(row),
    projects: projects.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      clientId: p.client_id,
      clientName: p.client_name,
      state: p.state,
      startedOn: p.started_on,
      handedOverOn: p.handed_over_on,
      moves: [],
      originalValue: p.original_value,
      contractValue: p.contract_value,
    })),
    leads: leads.map((l) => ({
      id: l.id,
      clientName: l.client_name,
      stage: l.stage,
      estimatedValue: l.estimated_value,
      probabilityPct: l.probability_pct,
      city: l.city,
      convertedProjectId: l.converted_project_id,
    })),
  };
}

export async function createClient(
  tx: TxLike,
  tenantId: string,
  input: CreateClientInput,
  allocateCode?: () => Promise<string>,
) {
  const id = randomUUID();
  const code = (input.code ?? '').trim() || (allocateCode ? await allocateCode() : `CLT-${id.slice(0, 6).toUpperCase()}`);
  const [row] = await tx.query<ClientRow>(
    `INSERT INTO projects.clients (
       tenant_id, id, code, name, company_name, contact_person, email, phone,
       gstin, pan, billing_address, city, state, pincode, payment_terms,
       status, onboarding_status, notes
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id, code, name, company_name, contact_person, email, phone,
               gstin, pan, billing_address, city, state, pincode, payment_terms,
               status, onboarding_status, notes,
               created_at::text AS created_at, updated_at::text AS updated_at, version`,
    [
      tenantId,
      id,
      code,
      input.name.trim(),
      (input.companyName ?? input.name).trim(),
      (input.contactPerson ?? '').trim(),
      (input.email ?? '').trim(),
      (input.phone ?? '').trim(),
      (input.gstin ?? '').trim().toUpperCase(),
      (input.pan ?? '').trim().toUpperCase(),
      (input.billingAddress ?? '').trim(),
      (input.city ?? '').trim(),
      (input.state ?? '').trim(),
      (input.pincode ?? '').trim(),
      (input.paymentTerms ?? 'Net 30').trim(),
      input.status ?? 'active',
      input.onboardingStatus ?? 'pending',
      (input.notes ?? '').trim(),
    ],
  );
  if (!row) throw new Error('insert returned no client row');
  return toClient(row);
}

export async function updateClient(tx: TxLike, clientId: string, input: UpdateClientInput) {
  const [existing] = await tx.query<ClientRow>(
    `SELECT id, code, name, company_name, contact_person, email, phone,
            gstin, pan, billing_address, city, state, pincode, payment_terms,
            status, onboarding_status, notes,
            created_at::text AS created_at, updated_at::text AS updated_at, version
       FROM projects.clients
      WHERE id = $1`,
    [clientId],
  );
  if (!existing) return null;

  const [updated] = await tx.query<ClientRow>(
    `UPDATE projects.clients
        SET code = $2,
            name = $3,
            company_name = $4,
            contact_person = $5,
            email = $6,
            phone = $7,
            gstin = $8,
            pan = $9,
            billing_address = $10,
            city = $11,
            state = $12,
            pincode = $13,
            payment_terms = $14,
            status = $15,
            onboarding_status = $16,
            notes = $17,
            updated_at = now(),
            version = version + 1
      WHERE id = $1
      RETURNING id, code, name, company_name, contact_person, email, phone,
                gstin, pan, billing_address, city, state, pincode, payment_terms,
                status, onboarding_status, notes,
                created_at::text AS created_at, updated_at::text AS updated_at, version`,
    [
      clientId,
      input.code !== undefined ? input.code.trim() : existing.code,
      input.name !== undefined ? input.name.trim() : existing.name,
      input.companyName !== undefined ? input.companyName.trim() : existing.company_name,
      input.contactPerson !== undefined ? input.contactPerson.trim() : existing.contact_person,
      input.email !== undefined ? input.email.trim() : existing.email,
      input.phone !== undefined ? input.phone.trim() : existing.phone,
      input.gstin !== undefined ? input.gstin.trim().toUpperCase() : existing.gstin,
      input.pan !== undefined ? input.pan.trim().toUpperCase() : existing.pan,
      input.billingAddress !== undefined ? input.billingAddress.trim() : existing.billing_address,
      input.city !== undefined ? input.city.trim() : existing.city,
      input.state !== undefined ? input.state.trim() : existing.state,
      input.pincode !== undefined ? input.pincode.trim() : existing.pincode,
      input.paymentTerms !== undefined ? input.paymentTerms.trim() : existing.payment_terms,
      input.status ?? existing.status,
      input.onboardingStatus ?? existing.onboarding_status,
      input.notes !== undefined ? input.notes.trim() : existing.notes,
    ],
  );
  if (!updated) return null;
  return toClient(updated);
}

export class ClientInUse extends Error {
  override readonly name = 'ClientInUse';
}

export async function deleteClient(tx: TxLike, clientId: string): Promise<boolean> {
  const [linked] = await tx.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM projects.projects WHERE client_id = $1`,
    [clientId],
  );
  if ((linked?.n ?? 0) > 0) {
    throw new ClientInUse('This client has linked projects and cannot be deleted.');
  }
  const deleted = await tx.query<{ id: string }>(
    `DELETE FROM projects.clients WHERE id = $1 RETURNING id`,
    [clientId],
  );
  return deleted.length > 0;
}

/**
 * Resolves an existing client or creates one when a lead/project names a client.
 * Keeps `client_id` wired across Sales -> Projects -> Billing automatically.
 */
export async function resolveOrCreateClientId(
  tx: TxLike,
  tenantId: string,
  opts: {
    clientId?: string | null | undefined;
    clientName: string;
    contactPerson?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
    city?: string | undefined;
  },
): Promise<{ clientId: string; clientName: string }> {
  if (opts.clientId) {
    const [byId] = await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects.clients WHERE id = $1`,
      [opts.clientId],
    );
    if (byId) return { clientId: byId.id, clientName: byId.name };
  }

  const cleanName = opts.clientName.trim();
  const [byName] = await tx.query<{ id: string; name: string }>(
    `SELECT id, name FROM projects.clients WHERE lower(trim(name)) = lower(trim($1)) LIMIT 1`,
    [cleanName],
  );
  if (byName) return { clientId: byName.id, clientName: byName.name };

  const created = await createClient(tx, tenantId, {
    name: cleanName,
    companyName: cleanName,
    contactPerson: opts.contactPerson ?? '',
    email: opts.email ?? '',
    phone: opts.phone ?? '',
    city: opts.city ?? '',
    status: 'active',
    onboardingStatus: 'pending',
  });
  return { clientId: created.id, clientName: created.name };
}
