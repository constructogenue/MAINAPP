import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './employees.js';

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

export async function listLeaveRequests(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT l.id, l.employee_id AS "employeeId", e.full_name AS "employeeName",
            l.leave_type_id AS "leaveTypeId", lt.name AS "leaveTypeName",
            l.start_date::text AS "startDate", l.end_date::text AS "endDate",
            l.days_count::text AS "daysCount", l.reason, l.status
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

export async function reviewLeave(tx: TxLike, ctx: TenantContext, leaveId: string, status: 'approved' | 'rejected') {
  const rows = await tx.query(
    `UPDATE hrms.leave_requests
        SET status = $2, reviewed_by = $3, reviewed_at = now()
      WHERE id = $1
      RETURNING id, employee_id AS "employeeId", status`,
    [leaveId, status, ctx.principal.id],
  );
  return rows[0] ?? null;
}

export async function markAttendance(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; workDate: string; status: string; remarks?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.attendance_logs (tenant_id, id, employee_id, work_date, status, remarks)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, employee_id, work_date)
     DO UPDATE SET status = EXCLUDED.status, remarks = EXCLUDED.remarks
     RETURNING id, employee_id AS "employeeId", work_date::text AS "workDate", status`,
    [ctx.tenantId, id, input.employeeId, input.workDate, input.status, input.remarks?.trim() ?? ''],
  );
  return rows[0];
}

export async function listAttendance(tx: TxLike, workDate?: string) {
  return tx.query(
    `SELECT a.id, a.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            a.work_date::text AS "workDate", a.status, a.remarks
       FROM hrms.attendance_logs a
       JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.employee_id
      WHERE ($1::date IS NULL OR a.work_date = $1::date)
      ORDER BY a.work_date DESC, e.full_name ASC`,
    [workDate ?? null],
  );
}

export async function listExpenseClaims(tx: TxLike) {
  return tx.query(
    `SELECT x.id, x.employee_id AS "employeeId", e.full_name AS "employeeName",
            x.project_id AS "projectId", x.claim_date::text AS "claimDate",
            x.category, x.amount_paise::text AS "amountPaise", x.description, x.status
       FROM hrms.expense_claims x
       JOIN hrms.employees e ON e.tenant_id = x.tenant_id AND e.id = x.employee_id
      ORDER BY x.claim_date DESC`,
  );
}

export async function submitExpenseClaim(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; projectId?: string | null; claimDate: string; category: string; amountPaise: string; description?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.expense_claims (tenant_id, id, employee_id, project_id, claim_date, category, amount_paise, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8)
     RETURNING id, status, amount_paise::text AS "amountPaise"`,
    [ctx.tenantId, id, input.employeeId, input.projectId ?? null, input.claimDate, input.category.trim(), input.amountPaise, input.description?.trim() ?? ''],
  );
  return rows[0];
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
