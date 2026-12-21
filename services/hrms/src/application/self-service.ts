import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './employees.js';

export interface SelfEmployee {
  readonly id: string;
  readonly employeeCode: string;
  readonly fullName: string;
  readonly workEmail: string;
  readonly phone: string;
  readonly designation: string;
  readonly departmentName: string;
  readonly shiftName: string;
  readonly shiftStartTime: string;
  readonly shiftEndTime: string;
  readonly dateOfJoining: string | null;
  readonly employmentStatus: string;
  readonly location: string;
  readonly pan: string;
  readonly uan: string;
  readonly bankName: string;
  readonly bankAccountMasked: string;
  readonly ifscCode: string;
}

/**
 * Resolves the signed-in caller's OWN employee record inside the current tenant.
 * Matches `principal_id = ctx.principal.id` first, then falls back to exact
 * case-insensitive `work_email = ctx.principal.email` (only when unlinked),
 * binding `principal_id` so subsequent lookups hit the primary link directly.
 * Never accepts any client-supplied employeeId.
 */
export async function resolveSelfEmployee(tx: TxLike, ctx: TenantContext): Promise<SelfEmployee | null> {
  const selectSql = `
    SELECT e.id,
           e.employee_code AS "employeeCode",
           e.full_name AS "fullName",
           e.work_email AS "workEmail",
           e.phone,
           e.designation,
           COALESCE(d.name, '') AS "departmentName",
           COALESCE(s.name, '') AS "shiftName",
           COALESCE(s.start_time, '09:30') AS "shiftStartTime",
           COALESCE(s.end_time, '18:30') AS "shiftEndTime",
           e.date_of_joining::text AS "dateOfJoining",
           e.employment_status AS "employmentStatus",
           COALESCE(e.location, '') AS location,
           COALESCE(e.pan, '') AS pan,
           COALESCE(e.uan, '') AS uan,
           COALESCE(e.bank_name, '') AS "bankName",
           COALESCE(e.bank_account_masked, '') AS "bankAccountMasked",
           COALESCE(e.ifsc_code, '') AS "ifscCode"
      FROM hrms.employees e
      LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
      LEFT JOIN hrms.shifts s ON s.tenant_id = e.tenant_id AND s.id = e.shift_id
  `;

  const byPrincipal = await tx.query<SelfEmployee>(
    `${selectSql} WHERE e.principal_id = $1 LIMIT 1`,
    [ctx.principal.id],
  );
  if (byPrincipal[0]) return byPrincipal[0];

  const [principalRow] = await tx.query<{ email: string | null }>(
    `SELECT email FROM identity.principals WHERE id = $1 LIMIT 1`,
    [ctx.principal.id],
  );
  const email = (principalRow?.email ?? '').trim().toLowerCase();
  if (!email) return null;

  const byEmail = await tx.query<SelfEmployee>(
    `${selectSql} WHERE e.principal_id IS NULL AND LOWER(e.work_email) = $1 LIMIT 1`,
    [email],
  );
  if (!byEmail[0]) return null;

  await tx.query(
    `UPDATE hrms.employees SET principal_id = $1, updated_at = now()
      WHERE id = $2 AND principal_id IS NULL`,
    [ctx.principal.id, byEmail[0].id],
  );
  return byEmail[0];
}

export async function listSelfAttendance(tx: TxLike, employeeId: string, periodYm: string) {
  return tx.query(
    `SELECT a.id,
            a.work_date::text AS "workDate",
            a.status,
            a.check_in_at::text AS "checkInAt",
            a.check_out_at::text AS "checkOutAt",
            a.work_minutes AS "workMinutes",
            a.check_in_location AS "checkInLocation",
            a.check_out_location AS "checkOutLocation",
            a.remarks
       FROM hrms.attendance_logs a
      WHERE a.employee_id = $1
        AND to_char(a.work_date, 'YYYY-MM') = $2
      ORDER BY a.work_date DESC`,
    [employeeId, periodYm],
  );
}

export async function getSelfTodayAttendance(tx: TxLike, employeeId: string, workDate: string) {
  const rows = await tx.query(
    `SELECT a.id,
            a.work_date::text AS "workDate",
            a.status,
            a.check_in_at::text AS "checkInAt",
            a.check_out_at::text AS "checkOutAt",
            a.work_minutes AS "workMinutes",
            a.check_in_location AS "checkInLocation",
            a.check_out_location AS "checkOutLocation",
            a.remarks
       FROM hrms.attendance_logs a
      WHERE a.employee_id = $1 AND a.work_date = $2::date
      LIMIT 1`,
    [employeeId, workDate],
  );
  return rows[0] ?? null;
}

export async function listSelfRegularizations(tx: TxLike, employeeId: string) {
  return tx.query(
    `SELECT id,
            work_date::text AS "workDate",
            requested_status AS "requestedStatus",
            requested_check_in AS "requestedCheckIn",
            requested_check_out AS "requestedCheckOut",
            reason,
            status,
            review_note AS "reviewNote",
            reviewed_at::text AS "reviewedAt",
            created_at::text AS "createdAt"
       FROM hrms.attendance_regularizations
      WHERE employee_id = $1
      ORDER BY work_date DESC, created_at DESC`,
    [employeeId],
  );
}

export async function createAttendanceRegularization(
  tx: TxLike,
  ctx: TenantContext,
  employeeId: string,
  input: {
    workDate: string;
    requestedStatus: 'present' | 'half_day' | 'on_leave';
    requestedCheckIn?: string | null;
    requestedCheckOut?: string | null;
    reason: string;
  },
) {
  const periodYm = input.workDate.slice(0, 7);
  const [locked] = await tx.query<{ period_ym: string }>(
    `SELECT period_ym FROM hrms.monthly_attendance_locks WHERE period_ym = $1 LIMIT 1`,
    [periodYm],
  );
  if (locked) {
    throw new Error(`Attendance for ${periodYm} is locked and cannot be regularized.`);
  }

  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.attendance_regularizations (
       tenant_id, id, employee_id, work_date, requested_status, requested_check_in, requested_check_out, reason
     ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)
     RETURNING id, work_date::text AS "workDate", requested_status AS "requestedStatus",
               requested_check_in AS "requestedCheckIn", requested_check_out AS "requestedCheckOut",
               reason, status, created_at::text AS "createdAt"`,
    [
      ctx.tenantId,
      id,
      employeeId,
      input.workDate,
      input.requestedStatus,
      input.requestedCheckIn ?? null,
      input.requestedCheckOut ?? null,
      input.reason.trim(),
    ],
  );
  return rows[0];
}

export async function listAllRegularizations(tx: TxLike, status?: string) {
  return tx.query(
    `SELECT r.id,
            r.employee_id AS "employeeId",
            e.employee_code AS "employeeCode",
            e.full_name AS "fullName",
            r.work_date::text AS "workDate",
            r.requested_status AS "requestedStatus",
            r.requested_check_in AS "requestedCheckIn",
            r.requested_check_out AS "requestedCheckOut",
            r.reason,
            r.status,
            r.review_note AS "reviewNote",
            r.reviewed_at::text AS "reviewedAt",
            r.created_at::text AS "createdAt"
       FROM hrms.attendance_regularizations r
       JOIN hrms.employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
      WHERE ($1::text IS NULL OR r.status = $1)
      ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC`,
    [status ?? null],
  );
}

export async function reviewAttendanceRegularization(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  decision: 'approved' | 'rejected',
  reviewNote = '',
) {
  const [reqRow] = await tx.query<{
    id: string;
    employeeId: string;
    workDate: string;
    requestedStatus: string;
    requestedCheckIn: string | null;
    requestedCheckOut: string | null;
    reason: string;
    status: string;
  }>(
    `SELECT id, employee_id AS "employeeId", work_date::text AS "workDate",
            requested_status AS "requestedStatus", requested_check_in AS "requestedCheckIn",
            requested_check_out AS "requestedCheckOut", reason, status
       FROM hrms.attendance_regularizations
      WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (!reqRow) return null;
  if (reqRow.status !== 'pending') {
    throw new Error('This regularization request has already been reviewed.');
  }

  if (decision === 'approved') {
    const periodYm = reqRow.workDate.slice(0, 7);
    const [locked] = await tx.query<{ period_ym: string }>(
      `SELECT period_ym FROM hrms.monthly_attendance_locks WHERE period_ym = $1 LIMIT 1`,
      [periodYm],
    );
    if (locked) {
      throw new Error(`Attendance for ${periodYm} is locked.`);
    }

    const attId = randomUUID();
    const checkInIso = reqRow.requestedCheckIn ? `${reqRow.workDate}T${reqRow.requestedCheckIn}:00+05:30` : null;
    const checkOutIso = reqRow.requestedCheckOut ? `${reqRow.workDate}T${reqRow.requestedCheckOut}:00+05:30` : null;
    await tx.query(
      `INSERT INTO hrms.attendance_logs (
         tenant_id, id, employee_id, work_date, status, check_in_at, check_out_at, remarks
       ) VALUES ($1, $2, $3, $4::date, $5, $6::timestamptz, $7::timestamptz, $8)
       ON CONFLICT (tenant_id, employee_id, work_date)
       DO UPDATE SET
         status = EXCLUDED.status,
         check_in_at = COALESCE(EXCLUDED.check_in_at, hrms.attendance_logs.check_in_at),
         check_out_at = COALESCE(EXCLUDED.check_out_at, hrms.attendance_logs.check_out_at),
         work_minutes = CASE
           WHEN COALESCE(EXCLUDED.check_in_at, hrms.attendance_logs.check_in_at) IS NOT NULL
            AND COALESCE(EXCLUDED.check_out_at, hrms.attendance_logs.check_out_at) IS NOT NULL
           THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (
             COALESCE(EXCLUDED.check_out_at, hrms.attendance_logs.check_out_at) -
             COALESCE(EXCLUDED.check_in_at, hrms.attendance_logs.check_in_at)
           )) / 60)::int)
           ELSE hrms.attendance_logs.work_minutes
         END,
         remarks = EXCLUDED.remarks`,
      [
        ctx.tenantId,
        attId,
        reqRow.employeeId,
        reqRow.workDate,
        reqRow.requestedStatus,
        checkInIso,
        checkOutIso,
        `Regularized: ${reqRow.reason}`,
      ],
    );
  }

  const [updated] = await tx.query(
    `UPDATE hrms.attendance_regularizations
        SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
      WHERE id = $1
      RETURNING id, status, reviewed_at::text AS "reviewedAt", review_note AS "reviewNote"`,
    [id, decision, ctx.principal.id, reviewNote.trim()],
  );
  return updated ?? null;
}

export async function listSelfExpenses(tx: TxLike, employeeId: string) {
  return tx.query(
    `SELECT x.id,
            x.claim_date::text AS "claimDate",
            x.category,
            x.amount_paise::text AS "amountPaise",
            x.description,
            x.receipt_url AS "receiptUrl",
            x.status,
            x.created_at::text AS "createdAt"
       FROM hrms.expense_claims x
      WHERE x.employee_id = $1
      ORDER BY x.claim_date DESC, x.created_at DESC`,
    [employeeId],
  );
}

export async function listSelfDocuments(tx: TxLike, employeeId: string) {
  return tx.query(
    `SELECT id,
            doc_type AS "docType",
            title,
            file_url AS "fileUrl",
            verified,
            uploaded_at::text AS "uploadedAt"
       FROM hrms.employee_documents
      WHERE employee_id = $1
      ORDER BY uploaded_at DESC`,
    [employeeId],
  );
}

export async function getSelfSalary(tx: TxLike, employeeId: string) {
  const rows = await tx.query(
    `SELECT id,
            effective_from::text AS "effectiveFrom",
            basic_paise::text AS "basicPaise",
            hra_paise::text AS "hraPaise",
            allowances_paise::text AS "allowancesPaise",
            COALESCE(special_allowance_paise, 0)::text AS "specialAllowancePaise",
            COALESCE(conveyance_paise, 0)::text AS "conveyancePaise",
            COALESCE(medical_paise, 0)::text AS "medicalPaise",
            pf_deduction_paise::text AS "pfDeductionPaise",
            tds_deduction_paise::text AS "tdsDeductionPaise",
            COALESCE(pt_deduction_paise, 0)::text AS "ptDeductionPaise",
            COALESCE(esic_deduction_paise, 0)::text AS "esicDeductionPaise",
            COALESCE(employer_pf_paise, 0)::text AS "employerPfPaise",
            COALESCE(ctc_monthly_paise, 0)::text AS "ctcMonthlyPaise",
            COALESCE(tax_regime, 'new') AS "taxRegime"
       FROM hrms.salary_structures
      WHERE employee_id = $1
      ORDER BY effective_from DESC, created_at DESC
      LIMIT 1`,
    [employeeId],
  );
  return rows[0] ?? null;
}

export async function listSelfPayslips(tx: TxLike, employeeId: string) {
  return tx.query(
    `SELECT p.id,
            p.period_ym AS "periodYm",
            p.payable_days::float AS "payableDays",
            p.basic_paise::text AS "basicPaise",
            p.hra_paise::text AS "hraPaise",
            p.allowances_paise::text AS "allowancesPaise",
            p.gross_paise::text AS "grossPaise",
            p.pf_deduction_paise::text AS "pfDeductionPaise",
            p.tds_deduction_paise::text AS "tdsDeductionPaise",
            p.pt_deduction_paise::text AS "ptDeductionPaise",
            p.other_deductions_paise::text AS "otherDeductionsPaise",
            p.adjustments_paise::text AS "adjustmentsPaise",
            p.deductions_paise::text AS "deductionsPaise",
            p.net_paise::text AS "netPaise",
            p.status,
            p.paid_at::text AS "paidAt",
            p.created_at::text AS "createdAt"
       FROM hrms.payroll_runs p
      WHERE p.employee_id = $1
        AND p.status IN ('approved', 'paid')
      ORDER BY p.period_ym DESC`,
    [employeeId],
  );
}
