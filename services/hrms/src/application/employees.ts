import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';

export interface TxLike {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface Department {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly headEmployeeId: string | null;
}

export interface Employee {
  readonly id: string;
  readonly employeeCode: string;
  readonly principalId: string | null;
  readonly fullName: string;
  readonly workEmail: string;
  readonly phone: string;
  readonly designation: string;
  readonly departmentId: string | null;
  readonly departmentName: string | null;
  readonly reportingManagerId: string | null;
  readonly reportingManagerName: string | null;
  readonly dateOfJoining: string | null;
  readonly dateOfExit: string | null;
  readonly employmentStatus: string;
  readonly onboardingStatus: string;
  readonly pan: string;
  readonly uan: string;
}

export interface AvailabilityResult {
  readonly eligible: boolean;
  readonly reason: string | null;
  readonly leaves: readonly { startDate: string; endDate: string; status: string }[];
  readonly holidays: readonly { holidayDate: string; name: string }[];
  readonly overlappingActivities: number;
}

export async function listDepartments(tx: TxLike): Promise<Department[]> {
  return tx.query<Department>(
    `SELECT id, code, name, head_employee_id AS "headEmployeeId"
       FROM hrms.departments
      ORDER BY name ASC`,
  );
}

export async function createDepartment(
  tx: TxLike,
  ctx: TenantContext,
  input: { code: string; name: string; headEmployeeId?: string | null },
): Promise<Department> {
  const id = randomUUID();
  const rows = await tx.query<Department>(
    `INSERT INTO hrms.departments (tenant_id, id, code, name, head_employee_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, code, name, head_employee_id AS "headEmployeeId"`,
    [ctx.tenantId, id, input.code.trim().toUpperCase(), input.name.trim(), input.headEmployeeId ?? null],
  );
  return rows[0]!;
}

export async function listEmployees(
  tx: TxLike,
  opts: { status?: string; departmentId?: string; q?: string } = {},
): Promise<Employee[]> {
  const status = opts.status || null;
  const dept = opts.departmentId || null;
  const like = opts.q ? `%${opts.q.trim()}%` : null;
  return tx.query<Employee>(
    `SELECT e.id,
            e.employee_code AS "employeeCode",
            e.principal_id AS "principalId",
            e.full_name AS "fullName",
            e.work_email AS "workEmail",
            e.phone,
            e.designation,
            e.department_id AS "departmentId",
            d.name AS "departmentName",
            e.reporting_manager_id AS "reportingManagerId",
            m.full_name AS "reportingManagerName",
            e.date_of_joining::text AS "dateOfJoining",
            e.date_of_exit::text AS "dateOfExit",
            e.employment_status AS "employmentStatus",
            e.onboarding_status AS "onboardingStatus",
            e.pan,
            e.uan
       FROM hrms.employees e
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
       LEFT JOIN hrms.employees m ON m.tenant_id = e.tenant_id AND m.id = e.reporting_manager_id
      WHERE ($1::text IS NULL OR e.employment_status = $1)
        AND ($2::uuid IS NULL OR e.department_id = $2)
        AND ($3::text IS NULL OR e.full_name ILIKE $3 OR e.employee_code ILIKE $3 OR e.designation ILIKE $3)
      ORDER BY e.full_name ASC`,
    [status, dept, like],
  );
}

export async function createEmployee(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeCode: string;
    fullName: string;
    workEmail?: string;
    phone?: string;
    designation?: string;
    departmentId?: string | null;
    reportingManagerId?: string | null;
    principalId?: string | null;
    dateOfJoining?: string | null;
    employmentStatus?: string;
    pan?: string;
    uan?: string;
  },
): Promise<Employee> {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO hrms.employees
       (tenant_id, id, employee_code, principal_id, full_name, work_email, phone, designation,
        department_id, reporting_manager_id, date_of_joining, employment_status, pan, uan)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      ctx.tenantId,
      id,
      input.employeeCode.trim().toUpperCase(),
      input.principalId ?? null,
      input.fullName.trim(),
      input.workEmail?.trim() ?? '',
      input.phone?.trim() ?? '',
      input.designation?.trim() ?? '',
      input.departmentId ?? null,
      input.reportingManagerId ?? null,
      input.dateOfJoining || null,
      input.employmentStatus || 'active',
      input.pan?.trim().toUpperCase() ?? '',
      input.uan?.trim() ?? '',
    ],
  );
  const rows = await listEmployees(tx, {});
  return rows.find((e) => e.id === id)!;
}

export async function separateEmployee(
  tx: TxLike,
  employeeId: string,
  dateOfExit: string,
): Promise<void> {
  await tx.query(
    `UPDATE hrms.employees
        SET employment_status = 'separated',
            date_of_exit = $2,
            updated_at = now(),
            version = version + 1
      WHERE id = $1`,
    [employeeId, dateOfExit],
  );
}

/**
 * Checks whether an employee can be allocated to a project activity in [startDate, endDate].
 * Separated/inactive employees are blocked while preserving their historical activity ownership.
 */
export async function checkEmployeeAvailability(
  tx: TxLike,
  employeeId: string,
  startDate: string,
  endDate: string,
): Promise<AvailabilityResult> {
  const empRows = await tx.query<{ employment_status: string; full_name: string }>(
    `SELECT employment_status, full_name FROM hrms.employees WHERE id = $1`,
    [employeeId],
  );
  const emp = empRows[0];
  if (!emp) {
    return { eligible: false, reason: 'Employee not found in HRMS.', leaves: [], holidays: [], overlappingActivities: 0 };
  }
  if (emp.employment_status === 'separated' || emp.employment_status === 'inactive') {
    return {
      eligible: false,
      reason: `${emp.full_name} is ${emp.employment_status} and cannot receive new project allocations.`,
      leaves: [],
      holidays: [],
      overlappingActivities: 0,
    };
  }

  const leaves = await tx.query<{ startDate: string; endDate: string; status: string }>(
    `SELECT start_date::text AS "startDate", end_date::text AS "endDate", status
       FROM hrms.leave_requests
      WHERE employee_id = $1
        AND status = 'approved'
        AND start_date <= $3::date
        AND end_date >= $2::date`,
    [employeeId, startDate, endDate],
  );

  const holidays = await tx.query<{ holidayDate: string; name: string }>(
    `SELECT holiday_date::text AS "holidayDate", name
       FROM hrms.holiday_calendars
      WHERE holiday_date BETWEEN $1::date AND $2::date
      ORDER BY holiday_date ASC`,
    [startDate, endDate],
  );

  // Overlapping project activities count (read-only check; safe across schemas in DB)
  const overlapRows = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM projects.schedule_activities
      WHERE primary_employee_id = $1
        AND status <> 'completed'
        AND planned_start <= $3::date
        AND planned_finish >= $2::date`,
    [employeeId, startDate, endDate],
  );

  return {
    eligible: true,
    reason: null,
    leaves,
    holidays,
    overlappingActivities: overlapRows[0]?.cnt ?? 0,
  };
}
