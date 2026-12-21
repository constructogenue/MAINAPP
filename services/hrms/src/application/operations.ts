import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './employees.js';

export async function getHrmsDashboardKpis(tx: TxLike, dateStr?: string) {
  const targetDate = dateStr || new Date().toISOString().slice(0, 10);
  const empCounts = await tx.query<{
    total: number;
    active: number;
    onboarding: number;
    onNotice: number;
    separated: number;
  }>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE employment_status = 'active')::int AS active,
            COUNT(*) FILTER (WHERE employment_status = 'onboarding')::int AS onboarding,
            COUNT(*) FILTER (WHERE employment_status = 'on_notice')::int AS "onNotice",
            COUNT(*) FILTER (WHERE employment_status = 'separated')::int AS separated
       FROM hrms.employees`,
  );

  const attCounts = await tx.query<{
    present: number;
    absent: number;
    halfDay: number;
    onLeave: number;
  }>(
    `SELECT COUNT(*) FILTER (WHERE status = 'present')::int AS present,
            COUNT(*) FILTER (WHERE status = 'absent')::int AS absent,
            COUNT(*) FILTER (WHERE status = 'half_day')::int AS "halfDay",
            COUNT(*) FILTER (WHERE status = 'on_leave')::int AS "onLeave"
       FROM hrms.attendance_logs
      WHERE work_date = $1::date`,
    [targetDate],
  );

  const pendingLeaves = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM hrms.leave_requests WHERE status = 'pending'`,
  );
  const pendingCompOffs = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM hrms.comp_off_requests WHERE status = 'pending'`,
  );
  const pendingExpenses = await tx.query<{ cnt: number; totalPaise: string }>(
    `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount_paise), 0)::text AS "totalPaise"
       FROM hrms.expense_claims WHERE status = 'submitted'`,
  );
  const openTickets = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM hrms.helpdesk_tickets WHERE status IN ('open', 'in_progress')`,
  );
  const pendingLoans = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM hrms.loans_advances WHERE status = 'pending'`,
  );
  const unverifiedDocs = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM hrms.employee_documents WHERE verified = false`,
  );

  const e = empCounts[0] ?? { total: 0, active: 0, onboarding: 0, onNotice: 0, separated: 0 };
  const a = attCounts[0] ?? { present: 0, absent: 0, halfDay: 0, onLeave: 0 };
  const unmarked = Math.max(0, e.active - (a.present + a.absent + a.halfDay + a.onLeave));

  return {
    date: targetDate,
    employees: e,
    attendanceToday: { ...a, unmarked },
    approvals: {
      pendingLeaves: pendingLeaves[0]?.cnt ?? 0,
      pendingCompOffs: pendingCompOffs[0]?.cnt ?? 0,
      pendingExpenses: pendingExpenses[0]?.cnt ?? 0,
      pendingExpensePaise: pendingExpenses[0]?.totalPaise ?? '0',
      pendingLoans: pendingLoans[0]?.cnt ?? 0,
    },
    operations: {
      openTickets: openTickets[0]?.cnt ?? 0,
      unverifiedDocs: unverifiedDocs[0]?.cnt ?? 0,
    },
  };
}

export async function getAbsentEmployeesReport(tx: TxLike, dateStr?: string) {
  const targetDate = dateStr || new Date().toISOString().slice(0, 10);
  return tx.query(
    `SELECT e.id AS "employeeId",
            e.employee_code AS "employeeCode",
            e.full_name AS "fullName",
            e.designation,
            COALESCE(d.name, '') AS "departmentName",
            COALESCE(a.status, 'unmarked') AS "attendanceStatus",
            COALESCE(a.remarks, '') AS remarks,
            EXISTS (
              SELECT 1 FROM hrms.leave_requests lr
               WHERE lr.tenant_id = e.tenant_id
                 AND lr.employee_id = e.id
                 AND lr.status = 'approved'
                 AND $1::date BETWEEN lr.start_date AND lr.end_date
            ) AS "hasApprovedLeave"
       FROM hrms.employees e
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
       LEFT JOIN hrms.attendance_logs a ON a.tenant_id = e.tenant_id AND a.employee_id = e.id AND a.work_date = $1::date
      WHERE e.employment_status IN ('active', 'on_notice')
        AND (a.id IS NULL OR a.status IN ('absent', 'on_leave'))
      ORDER BY e.full_name ASC`,
    [targetDate],
  );
}

export async function listShifts(tx: TxLike) {
  return tx.query(
    `SELECT id, name, start_time AS "startTime", end_time AS "endTime",
            grace_minutes AS "graceMinutes", weekly_off_days AS "weeklyOffDays"
       FROM hrms.shifts
      ORDER BY name ASC`,
  );
}

export async function createShift(
  tx: TxLike,
  ctx: TenantContext,
  input: { name: string; startTime?: string; endTime?: string; graceMinutes?: number; weeklyOffDays?: string[] },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.shifts (tenant_id, id, name, start_time, end_time, grace_minutes, weekly_off_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, name, start_time AS "startTime", end_time AS "endTime", grace_minutes AS "graceMinutes", weekly_off_days AS "weeklyOffDays"`,
    [
      ctx.tenantId,
      id,
      input.name.trim(),
      input.startTime || '09:30',
      input.endTime || '18:30',
      input.graceMinutes ?? 15,
      input.weeklyOffDays?.length ? input.weeklyOffDays : ['Sun'],
    ],
  );
  return rows[0];
}

export async function updateShift(
  tx: TxLike,
  id: string,
  input: { name?: string; startTime?: string; endTime?: string; graceMinutes?: number; weeklyOffDays?: string[] },
) {
  const rows = await tx.query(
    `UPDATE hrms.shifts
        SET name = COALESCE($2, name),
            start_time = COALESCE($3, start_time),
            end_time = COALESCE($4, end_time),
            grace_minutes = COALESCE($5, grace_minutes),
            weekly_off_days = COALESCE($6, weekly_off_days)
      WHERE id = $1
      RETURNING id, name, start_time AS "startTime", end_time AS "endTime", grace_minutes AS "graceMinutes", weekly_off_days AS "weeklyOffDays"`,
    [id, input.name?.trim() ?? null, input.startTime ?? null, input.endTime ?? null, input.graceMinutes ?? null, input.weeklyOffDays ?? null],
  );
  return rows[0] ?? null;
}

export async function deleteShift(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.shifts WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function listHolidays(tx: TxLike) {
  return tx.query<{ id: string; holidayDate: string; name: string; isOptional: boolean }>(
    `SELECT id, holiday_date::text AS "holidayDate", name, is_optional AS "isOptional"
       FROM hrms.holiday_calendars
      ORDER BY holiday_date ASC`,
  );
}

export async function createHoliday(
  tx: TxLike,
  ctx: TenantContext,
  input: { holidayDate: string; name: string; isOptional?: boolean },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.holiday_calendars (tenant_id, id, holiday_date, name, is_optional)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, holiday_date::text AS "holidayDate", name, is_optional AS "isOptional"`,
    [ctx.tenantId, id, input.holidayDate, input.name.trim(), Boolean(input.isOptional)],
  );
  return rows[0];
}

export async function deleteHoliday(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.holiday_calendars WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function listLeaveTypes(tx: TxLike) {
  return tx.query(
    `SELECT id, code, name, annual_quota AS "annualQuota", is_paid AS "isPaid"
       FROM hrms.leave_types ORDER BY name ASC`,
  );
}

export async function createLeaveType(
  tx: TxLike,
  ctx: TenantContext,
  input: { code: string; name: string; annualQuota?: number; isPaid?: boolean },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.leave_types (tenant_id, id, code, name, annual_quota, is_paid)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, code, name, annual_quota AS "annualQuota", is_paid AS "isPaid"`,
    [ctx.tenantId, id, input.code.trim().toUpperCase(), input.name.trim(), input.annualQuota ?? 12, input.isPaid ?? true],
  );
  return rows[0];
}

export async function getLeaveBalances(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT e.id AS "employeeId",
            e.employee_code AS "employeeCode",
            e.full_name AS "fullName",
            lt.id AS "leaveTypeId",
            lt.code AS "leaveTypeCode",
            lt.name AS "leaveTypeName",
            lt.annual_quota AS "annualQuota",
            COALESCE(SUM(lr.days_count) FILTER (WHERE lr.status = 'approved'), 0)::text AS "usedDays",
            (lt.annual_quota - COALESCE(SUM(lr.days_count) FILTER (WHERE lr.status = 'approved'), 0))::text AS "remainingDays"
       FROM hrms.employees e
       CROSS JOIN hrms.leave_types lt
       LEFT JOIN hrms.leave_requests lr
         ON lr.tenant_id = e.tenant_id
        AND lr.employee_id = e.id
        AND lr.leave_type_id = lt.id
      WHERE e.employment_status IN ('active', 'on_notice', 'onboarding')
        AND ($1::uuid IS NULL OR e.id = $1)
      GROUP BY e.id, e.employee_code, e.full_name, lt.id, lt.code, lt.name, lt.annual_quota
      ORDER BY e.full_name ASC, lt.name ASC`,
    [employeeId ?? null],
  );
}

export async function listLeaveRequests(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT l.id, l.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            l.leave_type_id AS "leaveTypeId", lt.name AS "leaveTypeName", lt.code AS "leaveTypeCode",
            l.start_date::text AS "startDate", l.end_date::text AS "endDate",
            l.days_count::text AS "daysCount", l.reason, l.status, l.reviewed_at::text AS "reviewedAt"
       FROM hrms.leave_requests l
       JOIN hrms.employees e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id
       JOIN hrms.leave_types lt ON lt.tenant_id = l.tenant_id AND lt.id = l.leave_type_id
      WHERE ($1::uuid IS NULL OR l.employee_id = $1)
      ORDER BY l.created_at DESC`,
    [employeeId ?? null],
  );
}

export async function applyLeave(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; leaveTypeId: string; startDate: string; endDate: string; daysCount: number; reason?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.leave_requests (tenant_id, id, employee_id, leave_type_id, start_date, end_date, days_count, reason, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
     RETURNING id, employee_id AS "employeeId", start_date::text AS "startDate", end_date::text AS "endDate", status`,
    [ctx.tenantId, id, input.employeeId, input.leaveTypeId, input.startDate, input.endDate, input.daysCount, input.reason?.trim() ?? ''],
  );
  return rows[0];
}

export async function reviewLeave(tx: TxLike, ctx: TenantContext, leaveId: string, status: 'approved' | 'rejected' | 'cancelled') {
  const rows = await tx.query(
    `UPDATE hrms.leave_requests
        SET status = $2, reviewed_by = $3, reviewed_at = now()
      WHERE id = $1
      RETURNING id, employee_id AS "employeeId", status`,
    [leaveId, status, ctx.principal.id],
  );
  return rows[0] ?? null;
}

export async function listCompOffRequests(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT c.id, c.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            c.worked_date::text AS "workedDate", c.days_count::text AS "daysCount", c.reason, c.status,
            c.created_at::text AS "createdAt"
       FROM hrms.comp_off_requests c
       JOIN hrms.employees e ON e.tenant_id = c.tenant_id AND e.id = c.employee_id
      WHERE ($1::uuid IS NULL OR c.employee_id = $1)
      ORDER BY c.created_at DESC`,
    [employeeId ?? null],
  );
}

export async function applyCompOff(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; workedDate: string; daysCount?: number; reason?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.comp_off_requests (tenant_id, id, employee_id, worked_date, days_count, reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, employee_id AS "employeeId", worked_date::text AS "workedDate", days_count::text AS "daysCount", status`,
    [ctx.tenantId, id, input.employeeId, input.workedDate, input.daysCount ?? 1, input.reason?.trim() ?? ''],
  );
  return rows[0];
}

export async function reviewCompOff(tx: TxLike, ctx: TenantContext, id: string, status: 'approved' | 'rejected') {
  const rows = await tx.query(
    `UPDATE hrms.comp_off_requests
        SET status = $2, reviewed_by = $3, reviewed_at = now()
      WHERE id = $1
      RETURNING id, status`,
    [id, status, ctx.principal.id],
  );
  return rows[0] ?? null;
}

export async function markAttendance(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; workDate: string; status: string; remarks?: string; checkInAt?: string; checkOutAt?: string; workMinutes?: number },
) {
  const periodYm = input.workDate.slice(0, 7);
  const lockRows = await tx.query<{ id: string }>(
    `SELECT id FROM hrms.monthly_attendance_locks WHERE period_ym = $1 LIMIT 1`,
    [periodYm],
  );
  if (lockRows.length > 0) {
    throw new Error(`Attendance for ${periodYm} is locked for payroll and cannot be modified.`);
  }
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.attendance_logs (tenant_id, id, employee_id, work_date, status, remarks, check_in_at, check_out_at, work_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tenant_id, employee_id, work_date)
     DO UPDATE SET status = EXCLUDED.status,
                   remarks = EXCLUDED.remarks,
                   check_in_at = COALESCE(EXCLUDED.check_in_at, hrms.attendance_logs.check_in_at),
                   check_out_at = COALESCE(EXCLUDED.check_out_at, hrms.attendance_logs.check_out_at),
                   work_minutes = COALESCE(NULLIF(EXCLUDED.work_minutes, 0), hrms.attendance_logs.work_minutes)
     RETURNING id, employee_id AS "employeeId", work_date::text AS "workDate", status`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.workDate,
      input.status,
      input.remarks?.trim() ?? '',
      input.checkInAt || null,
      input.checkOutAt || null,
      input.workMinutes ?? 0,
    ],
  );
  return rows[0];
}

export async function listAttendance(tx: TxLike, workDate?: string) {
  return tx.query(
    `SELECT a.id, a.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            a.work_date::text AS "workDate", a.status, a.remarks,
            a.check_in_at::text AS "checkInAt", a.check_out_at::text AS "checkOutAt", a.work_minutes AS "workMinutes",
            a.check_in_lat AS "checkInLat", a.check_in_lng AS "checkInLng",
            a.check_in_accuracy_m AS "checkInAccuracyM", a.check_in_location AS "checkInLocation",
            a.check_in_photo AS "checkInPhoto",
            a.check_out_lat AS "checkOutLat", a.check_out_lng AS "checkOutLng",
            a.check_out_accuracy_m AS "checkOutAccuracyM", a.check_out_location AS "checkOutLocation",
            a.check_out_photo AS "checkOutPhoto"
       FROM hrms.attendance_logs a
       JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.employee_id
      WHERE ($1::date IS NULL OR a.work_date = $1::date)
      ORDER BY a.work_date DESC, e.full_name ASC`,
    [workDate ?? null],
  );
}

export async function punchAttendance(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeId: string;
    action: 'in' | 'out';
    workDate?: string;
    lat?: number | null;
    lng?: number | null;
    accuracyM?: number | null;
    location?: string;
    photo?: string | null;
    remarks?: string;
  },
) {
  const workDate =
    input.workDate ||
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const id = randomUUID();
  const loc = input.location?.trim() || (input.lat != null && input.lng != null ? `${input.lat.toFixed(5)}, ${input.lng.toFixed(5)}` : '');
  const photo =
    input.photo && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(input.photo)
      ? input.photo
      : null;

  if (input.action === 'in') {
    const rows = await tx.query(
      `INSERT INTO hrms.attendance_logs (
         tenant_id, id, employee_id, work_date, status, check_in_at,
         check_in_lat, check_in_lng, check_in_accuracy_m, check_in_location, check_in_photo, remarks
       ) VALUES ($1, $2, $3, $4::date, 'present', now(), $5, $6, $7, $8, $9, $10)
       ON CONFLICT (tenant_id, employee_id, work_date)
       DO UPDATE SET
         status = 'present',
         check_in_at = COALESCE(hrms.attendance_logs.check_in_at, now()),
         check_in_lat = COALESCE(EXCLUDED.check_in_lat, hrms.attendance_logs.check_in_lat),
         check_in_lng = COALESCE(EXCLUDED.check_in_lng, hrms.attendance_logs.check_in_lng),
         check_in_accuracy_m = COALESCE(EXCLUDED.check_in_accuracy_m, hrms.attendance_logs.check_in_accuracy_m),
         check_in_location = CASE WHEN EXCLUDED.check_in_location <> '' THEN EXCLUDED.check_in_location ELSE hrms.attendance_logs.check_in_location END,
         check_in_photo = COALESCE(EXCLUDED.check_in_photo, hrms.attendance_logs.check_in_photo),
         remarks = CASE WHEN EXCLUDED.remarks <> '' THEN EXCLUDED.remarks ELSE hrms.attendance_logs.remarks END
       RETURNING id, employee_id AS "employeeId", work_date::text AS "workDate", status,
                 check_in_at::text AS "checkInAt", check_out_at::text AS "checkOutAt", work_minutes AS "workMinutes",
                 check_in_lat AS "checkInLat", check_in_lng AS "checkInLng",
                 check_in_location AS "checkInLocation", check_in_photo AS "checkInPhoto"`,
      [ctx.tenantId, id, input.employeeId, workDate, input.lat ?? null, input.lng ?? null, input.accuracyM ?? null, loc, photo, input.remarks?.trim() ?? ''],
    );
    return rows[0];
  }

  const rows = await tx.query(
    `INSERT INTO hrms.attendance_logs (
       tenant_id, id, employee_id, work_date, status, check_out_at,
       check_out_lat, check_out_lng, check_out_accuracy_m, check_out_location, check_out_photo, remarks
     ) VALUES ($1, $2, $3, $4::date, 'present', now(), $5, $6, $7, $8, $9, $10)
     ON CONFLICT (tenant_id, employee_id, work_date)
     DO UPDATE SET
       check_out_at = now(),
       check_out_lat = COALESCE(EXCLUDED.check_out_lat, hrms.attendance_logs.check_out_lat),
       check_out_lng = COALESCE(EXCLUDED.check_out_lng, hrms.attendance_logs.check_out_lng),
       check_out_accuracy_m = COALESCE(EXCLUDED.check_out_accuracy_m, hrms.attendance_logs.check_out_accuracy_m),
       check_out_location = CASE WHEN EXCLUDED.check_out_location <> '' THEN EXCLUDED.check_out_location ELSE hrms.attendance_logs.check_out_location END,
       check_out_photo = COALESCE(EXCLUDED.check_out_photo, hrms.attendance_logs.check_out_photo),
       work_minutes = CASE
         WHEN hrms.attendance_logs.check_in_at IS NOT NULL
         THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - hrms.attendance_logs.check_in_at)) / 60)::int)
         ELSE hrms.attendance_logs.work_minutes
       END,
       remarks = CASE WHEN EXCLUDED.remarks <> '' THEN EXCLUDED.remarks ELSE hrms.attendance_logs.remarks END
     RETURNING id, employee_id AS "employeeId", work_date::text AS "workDate", status,
               check_in_at::text AS "checkInAt", check_out_at::text AS "checkOutAt", work_minutes AS "workMinutes",
               check_out_lat AS "checkOutLat", check_out_lng AS "checkOutLng",
               check_out_location AS "checkOutLocation", check_out_photo AS "checkOutPhoto"`,
    [ctx.tenantId, id, input.employeeId, workDate, input.lat ?? null, input.lng ?? null, input.accuracyM ?? null, loc, photo, input.remarks?.trim() ?? ''],
  );
  return rows[0];
}

export async function getMonthlyAttendanceSummary(tx: TxLike, periodYm: string) {
  const [lockRow] = await tx.query<{ periodYm: string; lockedAt: string; notes: string }>(
    `SELECT period_ym AS "periodYm", locked_at::text AS "lockedAt", notes
       FROM hrms.monthly_attendance_locks
      WHERE period_ym = $1`,
    [periodYm],
  );

  const summary = await tx.query(
    `SELECT e.id AS "employeeId",
            e.employee_code AS "employeeCode",
            e.full_name AS "fullName",
            COALESCE(d.name, '') AS "departmentName",
            COUNT(a.id) FILTER (WHERE a.status = 'present')::int AS "presentDays",
            COUNT(a.id) FILTER (WHERE a.status = 'half_day')::int AS "halfDays",
            COUNT(a.id) FILTER (WHERE a.status = 'absent')::int AS "absentDays",
            COUNT(a.id) FILTER (WHERE a.status = 'on_leave')::int AS "leaveDays",
            COUNT(a.id) FILTER (WHERE a.status IN ('holiday', 'week_off'))::int AS "holidayWeekOffDays"
       FROM hrms.employees e
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
       LEFT JOIN hrms.attendance_logs a
         ON a.tenant_id = e.tenant_id
        AND a.employee_id = e.id
        AND to_char(a.work_date, 'YYYY-MM') = $1
      WHERE e.employment_status IN ('active', 'on_notice', 'onboarding')
      GROUP BY e.id, e.employee_code, e.full_name, d.name
      ORDER BY e.full_name ASC`,
    [periodYm],
  );

  return { periodYm, locked: Boolean(lockRow), lock: lockRow ?? null, rows: summary };
}

export async function lockMonthlyAttendance(tx: TxLike, ctx: TenantContext, periodYm: string, notes?: string) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.monthly_attendance_locks (tenant_id, id, period_ym, locked_by, notes)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, period_ym)
     DO UPDATE SET locked_by = EXCLUDED.locked_by, locked_at = now(), notes = EXCLUDED.notes
     RETURNING id, period_ym AS "periodYm", locked_at::text AS "lockedAt", notes`,
    [ctx.tenantId, id, periodYm, ctx.principal.id, notes?.trim() ?? ''],
  );
  return rows[0];
}

export async function listExpenseClaims(tx: TxLike) {
  return tx.query(
    `SELECT x.id, x.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            x.project_id AS "projectId", x.claim_date::text AS "claimDate",
            x.category, x.amount_paise::text AS "amountPaise", x.description, x.receipt_url AS "receiptUrl", x.status
       FROM hrms.expense_claims x
       JOIN hrms.employees e ON e.tenant_id = x.tenant_id AND e.id = x.employee_id
      ORDER BY x.claim_date DESC`,
  );
}

export async function submitExpenseClaim(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; projectId?: string | null; claimDate: string; category: string; amountPaise: string; description?: string; receiptUrl?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.expense_claims (tenant_id, id, employee_id, project_id, claim_date, category, amount_paise, description, receipt_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9)
     RETURNING id, status, amount_paise::text AS "amountPaise"`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.projectId || null,
      input.claimDate,
      input.category.trim(),
      input.amountPaise,
      input.description?.trim() ?? '',
      input.receiptUrl?.trim() ?? '',
    ],
  );
  return rows[0];
}

export async function reviewExpenseClaim(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  status: 'approved' | 'rejected' | 'reimbursed',
) {
  const rows = await tx.query(
    `UPDATE hrms.expense_claims
        SET status = $2, approved_by = $3
      WHERE id = $1
      RETURNING id, status`,
    [id, status, ctx.principal.id],
  );
  return rows[0] ?? null;
}

export async function deleteExpenseClaim(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.expense_claims WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function getEmployeePerformance(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT e.id AS "employeeId",
            e.employee_code AS "employeeCode",
            e.full_name AS "fullName",
            e.designation,
            COALESCE(d.name, '') AS "departmentName",
            COUNT(a.id)::int AS "activitiesAssigned",
            COUNT(a.id) FILTER (WHERE a.status = 'completed')::int AS "activitiesCompleted",
            COUNT(a.id) FILTER (WHERE a.status = 'delayed')::int AS "overdueActivities",
            COUNT(a.id) FILTER (WHERE a.status = 'delayed' AND a.delay_reason_type = 'employee_execution')::int AS "employeeAttributedDelays",
            COUNT(a.id) FILTER (WHERE a.status = 'delayed' AND a.delay_reason_type <> 'employee_execution' AND a.delay_reason_type <> '')::int AS "externalDependencyDelays"
       FROM hrms.employees e
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
       LEFT JOIN projects.schedule_activities a ON a.tenant_id = e.tenant_id AND a.primary_employee_id = e.id
      WHERE ($1::uuid IS NULL OR e.id = $1)
      GROUP BY e.id, e.employee_code, e.full_name, e.designation, d.name
      ORDER BY e.full_name ASC`,
    [employeeId ?? null],
  );
}
