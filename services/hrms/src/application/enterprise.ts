import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './employees.js';

export async function listAppraisalCycles(tx: TxLike) {
  return tx.query(
    `SELECT id, name, period_label AS "periodLabel",
            start_date::text AS "startDate", end_date::text AS "endDate", status
       FROM hrms.appraisal_cycles
      ORDER BY start_date DESC`,
  );
}

export async function saveAppraisalCycle(
  tx: TxLike,
  ctx: TenantContext,
  input: { name: string; periodLabel?: string; startDate: string; endDate: string; status?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.appraisal_cycles (tenant_id, id, name, period_label, start_date, end_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, name, period_label AS "periodLabel", start_date::text AS "startDate", end_date::text AS "endDate", status`,
    [ctx.tenantId, id, input.name.trim(), input.periodLabel?.trim() ?? '', input.startDate, input.endDate, input.status || 'active'],
  );
  return rows[0];
}

export async function listAppraisalGoals(tx: TxLike, cycleId?: string, employeeId?: string) {
  return tx.query(
    `SELECT g.id, g.cycle_id AS "cycleId", c.name AS "cycleName",
            g.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            g.title, g.metric_target AS "metricTarget", g.weightage, g.progress_pct AS "progressPct", g.status
       FROM hrms.appraisal_goals g
       JOIN hrms.appraisal_cycles c ON c.tenant_id = g.tenant_id AND c.id = g.cycle_id
       JOIN hrms.employees e ON e.tenant_id = g.tenant_id AND e.id = g.employee_id
      WHERE ($1::uuid IS NULL OR g.cycle_id = $1)
        AND ($2::uuid IS NULL OR g.employee_id = $2)
      ORDER BY g.created_at DESC`,
    [cycleId ?? null, employeeId ?? null],
  );
}

export async function saveAppraisalGoal(
  tx: TxLike,
  ctx: TenantContext,
  input: { id?: string; cycleId: string; employeeId: string; title: string; metricTarget?: string; weightage?: number; progressPct?: number; status?: string },
) {
  if (input.id) {
    const rows = await tx.query(
      `UPDATE hrms.appraisal_goals
          SET title = $2, metric_target = $3, weightage = $4, progress_pct = $5, status = $6
        WHERE id = $1
        RETURNING id, title, progress_pct AS "progressPct", status`,
      [input.id, input.title.trim(), input.metricTarget?.trim() ?? '', input.weightage ?? 25, input.progressPct ?? 0, input.status || 'on_track'],
    );
    return rows[0];
  }
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.appraisal_goals (tenant_id, id, cycle_id, employee_id, title, metric_target, weightage, progress_pct, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, title, progress_pct AS "progressPct", status`,
    [ctx.tenantId, id, input.cycleId, input.employeeId, input.title.trim(), input.metricTarget?.trim() ?? '', input.weightage ?? 25, input.progressPct ?? 0, input.status || 'on_track'],
  );
  return rows[0];
}

export async function listAppraisals(tx: TxLike, cycleId?: string) {
  return tx.query(
    `SELECT a.id, a.cycle_id AS "cycleId", c.name AS "cycleName",
            a.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName", e.designation,
            a.self_rating::text AS "selfRating", a.self_comments AS "selfComments",
            a.manager_rating::text AS "managerRating", a.manager_comments AS "managerComments",
            a.final_rating::text AS "finalRating", a.increment_pct::text AS "incrementPct", a.status
       FROM hrms.appraisals a
       JOIN hrms.appraisal_cycles c ON c.tenant_id = a.tenant_id AND c.id = a.cycle_id
       JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.employee_id
      WHERE ($1::uuid IS NULL OR a.cycle_id = $1)
      ORDER BY e.full_name ASC`,
    [cycleId ?? null],
  );
}

export async function submitAppraisalReview(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    cycleId: string;
    employeeId: string;
    selfRating?: number;
    selfComments?: string;
    managerRating?: number;
    managerComments?: string;
    finalRating?: number;
    incrementPct?: number;
    status?: string;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.appraisals
       (tenant_id, id, cycle_id, employee_id, self_rating, self_comments, manager_rating, manager_comments, final_rating, increment_pct, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (tenant_id, cycle_id, employee_id)
     DO UPDATE SET
       self_rating = COALESCE(EXCLUDED.self_rating, hrms.appraisals.self_rating),
       self_comments = COALESCE(NULLIF(EXCLUDED.self_comments, ''), hrms.appraisals.self_comments),
       manager_rating = COALESCE(EXCLUDED.manager_rating, hrms.appraisals.manager_rating),
       manager_comments = COALESCE(NULLIF(EXCLUDED.manager_comments, ''), hrms.appraisals.manager_comments),
       final_rating = COALESCE(EXCLUDED.final_rating, hrms.appraisals.final_rating),
       increment_pct = COALESCE(EXCLUDED.increment_pct, hrms.appraisals.increment_pct),
       status = EXCLUDED.status,
       updated_at = now()
     RETURNING id, cycle_id AS "cycleId", employee_id AS "employeeId", status`,
    [
      ctx.tenantId,
      id,
      input.cycleId,
      input.employeeId,
      input.selfRating ?? null,
      input.selfComments?.trim() ?? '',
      input.managerRating ?? null,
      input.managerComments?.trim() ?? '',
      input.finalRating ?? null,
      input.incrementPct ?? 0,
      input.status || 'reviewed',
    ],
  );
  return rows[0];
}

export async function listLoansAdvances(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT l.id, l.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName",
            l.kind, l.principal_paise::text AS "principalPaise", l.emi_paise::text AS "emiPaise",
            l.tenure_months AS "tenureMonths", l.remaining_paise::text AS "remainingPaise",
            l.reason, l.status, l.created_at::text AS "createdAt"
       FROM hrms.loans_advances l
       JOIN hrms.employees e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id
      WHERE ($1::uuid IS NULL OR l.employee_id = $1)
      ORDER BY l.created_at DESC`,
    [employeeId ?? null],
  );
}

export async function applyLoanAdvance(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; kind?: string; principalPaise: string; tenureMonths?: number; reason?: string },
) {
  const principal = BigInt(input.principalPaise);
  const tenure = Math.max(1, input.tenureMonths ?? 1);
  const emi = principal / BigInt(tenure);
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.loans_advances
       (tenant_id, id, employee_id, kind, principal_paise, emi_paise, tenure_months, remaining_paise, reason, status)
     VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7, $5::bigint, $8, 'pending')
     RETURNING id, employee_id AS "employeeId", kind, principal_paise::text AS "principalPaise", emi_paise::text AS "emiPaise", status`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.kind === 'loan' ? 'loan' : 'salary_advance',
      principal.toString(),
      emi.toString(),
      tenure,
      input.reason?.trim() ?? '',
    ],
  );
  return rows[0];
}

export async function reviewLoanAdvance(tx: TxLike, ctx: TenantContext, id: string, status: 'approved' | 'active' | 'closed' | 'rejected') {
  const rows = await tx.query(
    `UPDATE hrms.loans_advances
        SET status = $2, approved_by = $3
      WHERE id = $1
      RETURNING id, status`,
    [id, status, ctx.principal.id],
  );
  return rows[0] ?? null;
}

export async function listAssets(tx: TxLike) {
  return tx.query(
    `SELECT a.id, a.asset_tag AS "assetTag", a.category, a.name, a.serial_number AS "serialNumber",
            a.assigned_to_employee_id AS "assignedToEmployeeId",
            COALESCE(e.full_name, '') AS "assignedToName",
            a.assigned_date::text AS "assignedDate",
            a.condition, a.status, a.notes
       FROM hrms.assets a
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.assigned_to_employee_id
      ORDER BY a.created_at DESC`,
  );
}

export async function saveAsset(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    id?: string;
    assetTag: string;
    category: string;
    name: string;
    serialNumber?: string;
    assignedToEmployeeId?: string | null;
    assignedDate?: string | null;
    condition?: string;
    status?: string;
    notes?: string;
  },
) {
  const status = input.status || (input.assignedToEmployeeId ? 'assigned' : 'available');
  if (input.id) {
    const rows = await tx.query(
      `UPDATE hrms.assets
          SET asset_tag = $2, category = $3, name = $4, serial_number = $5,
              assigned_to_employee_id = $6, assigned_date = $7, condition = $8, status = $9, notes = $10
        WHERE id = $1
        RETURNING id, asset_tag AS "assetTag", status`,
      [
        input.id,
        input.assetTag.trim().toUpperCase(),
        input.category.trim(),
        input.name.trim(),
        input.serialNumber?.trim() ?? '',
        input.assignedToEmployeeId || null,
        input.assignedDate || null,
        input.condition || 'good',
        status,
        input.notes?.trim() ?? '',
      ],
    );
    return rows[0];
  }
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.assets
       (tenant_id, id, asset_tag, category, name, serial_number, assigned_to_employee_id, assigned_date, condition, status, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, asset_tag AS "assetTag", status`,
    [
      ctx.tenantId,
      id,
      input.assetTag.trim().toUpperCase(),
      input.category.trim(),
      input.name.trim(),
      input.serialNumber?.trim() ?? '',
      input.assignedToEmployeeId || null,
      input.assignedDate || null,
      input.condition || 'good',
      status,
      input.notes?.trim() ?? '',
    ],
  );
  return rows[0];
}

export async function deleteAsset(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.assets WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function listHelpdeskTickets(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT t.id, t.ticket_number AS "ticketNumber", t.employee_id AS "employeeId",
            e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            t.category, t.priority, t.subject, t.description, t.status,
            t.assigned_to AS "assignedTo", t.resolution_notes AS "resolutionNotes",
            t.created_at::text AS "createdAt"
       FROM hrms.helpdesk_tickets t
       JOIN hrms.employees e ON e.tenant_id = t.tenant_id AND e.id = t.employee_id
      WHERE ($1::uuid IS NULL OR t.employee_id = $1)
      ORDER BY t.created_at DESC`,
    [employeeId ?? null],
  );
}

export async function createHelpdeskTicket(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; category?: string; priority?: string; subject: string; description?: string },
) {
  const id = randomUUID();
  const ticketNumber = `HR-${id.slice(0, 6).toUpperCase()}`;
  const rows = await tx.query(
    `INSERT INTO hrms.helpdesk_tickets (tenant_id, id, ticket_number, employee_id, category, priority, subject, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, ticket_number AS "ticketNumber", status`,
    [
      ctx.tenantId,
      id,
      ticketNumber,
      input.employeeId,
      input.category?.trim() || 'General HR',
      input.priority || 'medium',
      input.subject.trim(),
      input.description?.trim() ?? '',
    ],
  );
  return rows[0];
}

export async function updateHelpdeskTicket(
  tx: TxLike,
  id: string,
  input: { status?: string; assignedTo?: string; resolutionNotes?: string },
) {
  const rows = await tx.query(
    `UPDATE hrms.helpdesk_tickets
        SET status = COALESCE($2, status),
            assigned_to = COALESCE($3, assigned_to),
            resolution_notes = COALESCE($4, resolution_notes),
            updated_at = now()
      WHERE id = $1
      RETURNING id, ticket_number AS "ticketNumber", status, resolution_notes AS "resolutionNotes"`,
    [id, input.status ?? null, input.assignedTo ?? null, input.resolutionNotes ?? null],
  );
  return rows[0] ?? null;
}

export async function listAnnouncements(tx: TxLike) {
  return tx.query(
    `SELECT id, title, category, priority, body, is_pinned AS "isPinned",
            expires_at::text AS "expiresAt", created_at::text AS "createdAt"
       FROM hrms.announcements
      ORDER BY is_pinned DESC, created_at DESC`,
  );
}

export async function saveAnnouncement(
  tx: TxLike,
  ctx: TenantContext,
  input: { title: string; category?: string; priority?: string; body: string; isPinned?: boolean; expiresAt?: string | null },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.announcements (tenant_id, id, title, category, priority, body, published_by, is_pinned, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, title, category, priority, is_pinned AS "isPinned", created_at::text AS "createdAt"`,
    [
      ctx.tenantId,
      id,
      input.title.trim(),
      input.category || 'notice',
      input.priority || 'normal',
      input.body.trim(),
      ctx.principal.id,
      Boolean(input.isPinned),
      input.expiresAt || null,
    ],
  );
  return rows[0];
}

export async function deleteAnnouncement(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.announcements WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function getHrmsSettings(tx: TxLike) {
  const rows = await tx.query(
    `SELECT id, company_display_name AS "companyDisplayName",
            pf_employer_pct::text AS "pfEmployerPct", pf_employee_pct::text AS "pfEmployeePct",
            esic_enabled AS "esicEnabled", pt_default_paise::text AS "ptDefaultPaise",
            working_days_per_month AS "workingDaysPerMonth",
            leave_accrual_day AS "leaveAccrualDay",
            auto_absent_cutoff_time AS "autoAbsentCutoffTime"
       FROM hrms.hrms_settings
      LIMIT 1`,
  );
  if (rows[0]) return rows[0];
  const tenantRows = await tx.query<{ legal_name: string }>(
    `SELECT legal_name FROM tenancy.tenants WHERE id = tenancy.current_tenant_id() LIMIT 1`,
  );
  return {
    companyDisplayName: tenantRows[0]?.legal_name ?? 'Company',
    pfEmployerPct: '12.00',
    pfEmployeePct: '12.00',
    esicEnabled: true,
    ptDefaultPaise: '20000',
    workingDaysPerMonth: 26,
    leaveAccrualDay: 1,
    autoAbsentCutoffTime: '11:30',
  };
}

export async function saveHrmsSettings(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    companyDisplayName?: string;
    pfEmployerPct?: number;
    pfEmployeePct?: number;
    esicEnabled?: boolean;
    ptDefaultPaise?: string;
    workingDaysPerMonth?: number;
    leaveAccrualDay?: number;
    autoAbsentCutoffTime?: string;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.hrms_settings
       (tenant_id, id, company_display_name, pf_employer_pct, pf_employee_pct, esic_enabled,
        pt_default_paise, working_days_per_month, leave_accrual_day, auto_absent_cutoff_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9, $10)
     ON CONFLICT (tenant_id)
     DO UPDATE SET
       company_display_name = EXCLUDED.company_display_name,
       pf_employer_pct = EXCLUDED.pf_employer_pct,
       pf_employee_pct = EXCLUDED.pf_employee_pct,
       esic_enabled = EXCLUDED.esic_enabled,
       pt_default_paise = EXCLUDED.pt_default_paise,
       working_days_per_month = EXCLUDED.working_days_per_month,
       leave_accrual_day = EXCLUDED.leave_accrual_day,
       auto_absent_cutoff_time = EXCLUDED.auto_absent_cutoff_time,
       updated_at = now()
     RETURNING id, company_display_name AS "companyDisplayName", working_days_per_month AS "workingDaysPerMonth"`,
    [
      ctx.tenantId,
      id,
      input.companyDisplayName?.trim() || 'The Parallel Space Private Limited',
      input.pfEmployerPct ?? 12,
      input.pfEmployeePct ?? 12,
      input.esicEnabled ?? true,
      input.ptDefaultPaise ?? '20000',
      input.workingDaysPerMonth ?? 26,
      input.leaveAccrualDay ?? 1,
      input.autoAbsentCutoffTime || '11:30',
    ],
  );
  return rows[0];
}
