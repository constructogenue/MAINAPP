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
  readonly shiftId: string | null;
  readonly shiftName: string | null;
  readonly dateOfJoining: string | null;
  readonly dateOfExit: string | null;
  readonly employmentStatus: string;
  readonly onboardingStatus: string;
  readonly emergencyContact: string;
  readonly pan: string;
  readonly uan: string;
  readonly aadhaarMasked: string;
  readonly bankAccountMasked: string;
  readonly ifscCode: string;
  readonly bankName: string;
  readonly esicNumber: string;
  readonly location: string;
  readonly workMode: string;
  readonly employmentType: string;
  readonly noticePeriodDays: number;
  readonly gender: string;
  readonly dateOfBirth: string | null;
  readonly exitReason: string;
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
            e.shift_id AS "shiftId",
            s.name AS "shiftName",
            e.date_of_joining::text AS "dateOfJoining",
            e.date_of_exit::text AS "dateOfExit",
            e.employment_status AS "employmentStatus",
            e.onboarding_status AS "onboardingStatus",
            e.emergency_contact AS "emergencyContact",
            e.pan,
            e.uan,
            e.aadhaar_masked AS "aadhaarMasked",
            e.bank_account_masked AS "bankAccountMasked",
            e.ifsc_code AS "ifscCode",
            e.bank_name AS "bankName",
            e.esic_number AS "esicNumber",
            e.location,
            e.work_mode AS "workMode",
            e.employment_type AS "employmentType",
            e.notice_period_days AS "noticePeriodDays",
            e.gender,
            e.date_of_birth::text AS "dateOfBirth",
            e.exit_reason AS "exitReason"
       FROM hrms.employees e
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
       LEFT JOIN hrms.employees m ON m.tenant_id = e.tenant_id AND m.id = e.reporting_manager_id
       LEFT JOIN hrms.shifts s ON s.tenant_id = e.tenant_id AND s.id = e.shift_id
      WHERE ($1::text IS NULL OR e.employment_status = $1)
        AND ($2::uuid IS NULL OR e.department_id = $2)
        AND ($3::text IS NULL OR e.full_name ILIKE $3 OR e.employee_code ILIKE $3 OR e.designation ILIKE $3 OR e.work_email ILIKE $3)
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
    shiftId?: string | null;
    principalId?: string | null;
    dateOfJoining?: string | null;
    employmentStatus?: string;
    onboardingStatus?: string;
    emergencyContact?: string;
    pan?: string;
    uan?: string;
    aadhaarMasked?: string;
    bankAccountMasked?: string;
    ifscCode?: string;
    bankName?: string;
    esicNumber?: string;
    location?: string;
    workMode?: string;
    employmentType?: string;
    noticePeriodDays?: number;
    gender?: string;
    dateOfBirth?: string | null;
  },
): Promise<Employee> {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO hrms.employees
       (tenant_id, id, employee_code, principal_id, full_name, work_email, phone, designation,
        department_id, reporting_manager_id, shift_id, date_of_joining, employment_status, onboarding_status,
        emergency_contact, pan, uan, aadhaar_masked, bank_account_masked, ifsc_code, bank_name,
        esic_number, location, work_mode, employment_type, notice_period_days, gender, date_of_birth)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)`,
    [
      ctx.tenantId,
      id,
      input.employeeCode.trim().toUpperCase(),
      input.principalId ?? null,
      input.fullName.trim(),
      input.workEmail?.trim() ?? '',
      input.phone?.trim() ?? '',
      input.designation?.trim() ?? '',
      input.departmentId || null,
      input.reportingManagerId || null,
      input.shiftId || null,
      input.dateOfJoining || null,
      input.employmentStatus || 'active',
      input.onboardingStatus || 'completed',
      input.emergencyContact?.trim() ?? '',
      input.pan?.trim().toUpperCase() ?? '',
      input.uan?.trim() ?? '',
      input.aadhaarMasked?.trim() ?? '',
      input.bankAccountMasked?.trim() ?? '',
      input.ifscCode?.trim().toUpperCase() ?? '',
      input.bankName?.trim() ?? '',
      input.esicNumber?.trim() ?? '',
      input.location?.trim() ?? '',
      input.workMode || 'onsite',
      input.employmentType || 'full_time',
      input.noticePeriodDays ?? 30,
      input.gender?.trim() ?? '',
      input.dateOfBirth || null,
    ],
  );
  const rows = await listEmployees(tx, {});
  return rows.find((e) => e.id === id)!;
}

export async function updateEmployee(
  tx: TxLike,
  employeeId: string,
  input: {
    employeeCode?: string;
    fullName?: string;
    workEmail?: string;
    phone?: string;
    designation?: string;
    departmentId?: string | null;
    reportingManagerId?: string | null;
    shiftId?: string | null;
    dateOfJoining?: string | null;
    dateOfExit?: string | null;
    employmentStatus?: string;
    onboardingStatus?: string;
    emergencyContact?: string;
    pan?: string;
    uan?: string;
    aadhaarMasked?: string;
    bankAccountMasked?: string;
    ifscCode?: string;
    bankName?: string;
    esicNumber?: string;
    location?: string;
    workMode?: string;
    employmentType?: string;
    noticePeriodDays?: number;
    gender?: string;
    dateOfBirth?: string | null;
    exitReason?: string;
  },
): Promise<Employee | null> {
  const existing = (await listEmployees(tx, {})).find((e) => e.id === employeeId);
  if (!existing) return null;

  await tx.query(
    `UPDATE hrms.employees
        SET employee_code = $2,
            full_name = $3,
            work_email = $4,
            phone = $5,
            designation = $6,
            department_id = $7,
            reporting_manager_id = $8,
            shift_id = $9,
            date_of_joining = $10,
            date_of_exit = $11,
            employment_status = $12,
            onboarding_status = $13,
            emergency_contact = $14,
            pan = $15,
            uan = $16,
            aadhaar_masked = $17,
            bank_account_masked = $18,
            ifsc_code = $19,
            bank_name = $20,
            esic_number = $21,
            location = $22,
            work_mode = $23,
            employment_type = $24,
            notice_period_days = $25,
            gender = $26,
            date_of_birth = $27,
            exit_reason = $28,
            updated_at = now(),
            version = version + 1
      WHERE id = $1`,
    [
      employeeId,
      (input.employeeCode ?? existing.employeeCode).trim().toUpperCase(),
      (input.fullName ?? existing.fullName).trim(),
      (input.workEmail ?? existing.workEmail).trim(),
      (input.phone ?? existing.phone).trim(),
      (input.designation ?? existing.designation).trim(),
      input.departmentId !== undefined ? (input.departmentId || null) : existing.departmentId,
      input.reportingManagerId !== undefined ? (input.reportingManagerId || null) : existing.reportingManagerId,
      input.shiftId !== undefined ? (input.shiftId || null) : existing.shiftId,
      input.dateOfJoining !== undefined ? (input.dateOfJoining || null) : existing.dateOfJoining,
      input.dateOfExit !== undefined ? (input.dateOfExit || null) : existing.dateOfExit,
      input.employmentStatus ?? existing.employmentStatus,
      input.onboardingStatus ?? existing.onboardingStatus,
      (input.emergencyContact ?? existing.emergencyContact).trim(),
      (input.pan ?? existing.pan).trim().toUpperCase(),
      (input.uan ?? existing.uan).trim(),
      (input.aadhaarMasked ?? existing.aadhaarMasked).trim(),
      (input.bankAccountMasked ?? existing.bankAccountMasked).trim(),
      (input.ifscCode ?? existing.ifscCode).trim().toUpperCase(),
      (input.bankName ?? existing.bankName).trim(),
      (input.esicNumber ?? existing.esicNumber).trim(),
      (input.location ?? existing.location).trim(),
      input.workMode ?? existing.workMode,
      input.employmentType ?? existing.employmentType,
      input.noticePeriodDays ?? existing.noticePeriodDays,
      (input.gender ?? existing.gender).trim(),
      input.dateOfBirth !== undefined ? (input.dateOfBirth || null) : existing.dateOfBirth,
      (input.exitReason ?? existing.exitReason).trim(),
    ],
  );
  const rows = await listEmployees(tx, {});
  return rows.find((e) => e.id === employeeId) ?? null;
}

export async function deleteEmployee(tx: TxLike, employeeId: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM hrms.employees WHERE id = $1 RETURNING id`,
    [employeeId],
  );
  return rows.length > 0;
}

export async function separateEmployee(
  tx: TxLike,
  employeeId: string,
  dateOfExit: string,
  exitReason?: string,
): Promise<void> {
  await tx.query(
    `UPDATE hrms.employees
        SET employment_status = 'separated',
            date_of_exit = $2,
            exit_reason = COALESCE(NULLIF($3, ''), exit_reason),
            updated_at = now(),
            version = version + 1
      WHERE id = $1`,
    [employeeId, dateOfExit, exitReason?.trim() ?? ''],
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

export async function getOrgChart(tx: TxLike) {
  const employees = await listEmployees(tx, {});
  const departments = await listDepartments(tx);
  return { employees, departments };
}

export async function listOnboardingTasks(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT t.id, t.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            t.phase, t.title, t.category, t.assigned_to AS "assignedTo",
            t.due_date::text AS "dueDate", t.status, t.completed_at::text AS "completedAt", t.notes
       FROM hrms.onboarding_tasks t
       JOIN hrms.employees e ON e.tenant_id = t.tenant_id AND e.id = t.employee_id
      WHERE ($1::uuid IS NULL OR t.employee_id = $1)
      ORDER BY t.phase ASC, t.created_at ASC`,
    [employeeId ?? null],
  );
}

export async function createOnboardingTask(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeId: string;
    phase?: string;
    title: string;
    category?: string;
    assignedTo?: string;
    dueDate?: string | null;
    notes?: string;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.onboarding_tasks
       (tenant_id, id, employee_id, phase, title, category, assigned_to, due_date, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, employee_id AS "employeeId", phase, title, category, assigned_to AS "assignedTo", due_date::text AS "dueDate", status, notes`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.phase === 'exit' ? 'exit' : 'onboarding',
      input.title.trim(),
      input.category?.trim() || 'HR',
      input.assignedTo?.trim() || '',
      input.dueDate || null,
      input.notes?.trim() || '',
    ],
  );
  return rows[0];
}

export async function updateOnboardingTask(
  tx: TxLike,
  id: string,
  input: { status?: string; notes?: string },
) {
  const rows = await tx.query(
    `UPDATE hrms.onboarding_tasks
        SET status = COALESCE($2, status),
            notes = COALESCE($3, notes),
            completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END
      WHERE id = $1
      RETURNING id, employee_id AS "employeeId", phase, title, status, completed_at::text AS "completedAt", notes`,
    [id, input.status ?? null, input.notes ?? null],
  );
  return rows[0] ?? null;
}

export async function deleteOnboardingTask(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM hrms.onboarding_tasks WHERE id = $1 RETURNING id`,
    [id],
  );
  return rows.length > 0;
}

export async function listEmployeeDocuments(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT d.id, d.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            d.doc_type AS "docType", d.title, d.file_url AS "fileUrl", d.verified, d.uploaded_at::text AS "uploadedAt"
       FROM hrms.employee_documents d
       JOIN hrms.employees e ON e.tenant_id = d.tenant_id AND e.id = d.employee_id
      WHERE ($1::uuid IS NULL OR d.employee_id = $1)
      ORDER BY d.uploaded_at DESC`,
    [employeeId ?? null],
  );
}

export async function createEmployeeDocument(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; docType: string; title: string; fileUrl?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.employee_documents (tenant_id, id, employee_id, doc_type, title, file_url)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, employee_id AS "employeeId", doc_type AS "docType", title, file_url AS "fileUrl", verified, uploaded_at::text AS "uploadedAt"`,
    [ctx.tenantId, id, input.employeeId, input.docType.trim(), input.title.trim(), input.fileUrl?.trim() ?? ''],
  );
  return rows[0];
}

export async function verifyEmployeeDocument(tx: TxLike, id: string, verified: boolean) {
  const rows = await tx.query(
    `UPDATE hrms.employee_documents SET verified = $2 WHERE id = $1
     RETURNING id, verified`,
    [id, verified],
  );
  return rows[0] ?? null;
}

export async function deleteEmployeeDocument(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM hrms.employee_documents WHERE id = $1 RETURNING id`,
    [id],
  );
  return rows.length > 0;
}

export async function listGeneratedLetters(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT l.id, l.employee_id AS "employeeId", e.full_name AS "employeeName", e.employee_code AS "employeeCode",
            e.designation, l.letter_type AS "letterType", l.reference_no AS "referenceNo",
            l.subject, l.body_markdown AS "bodyMarkdown", l.issued_date::text AS "issuedDate",
            l.created_at::text AS "createdAt"
       FROM hrms.generated_letters l
       JOIN hrms.employees e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id
      WHERE ($1::uuid IS NULL OR l.employee_id = $1)
      ORDER BY l.created_at DESC`,
    [employeeId ?? null],
  );
}

export async function createGeneratedLetter(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeId: string;
    letterType: string;
    referenceNo?: string;
    subject: string;
    bodyMarkdown: string;
    issuedDate?: string;
  },
) {
  const id = randomUUID();
  const ref = input.referenceNo?.trim() || `TPS/HR/${new Date().getFullYear()}/${id.slice(0, 6).toUpperCase()}`;
  const rows = await tx.query(
    `INSERT INTO hrms.generated_letters
       (tenant_id, id, employee_id, letter_type, reference_no, subject, body_markdown, issued_date, issued_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, CURRENT_DATE), $9)
     RETURNING id, employee_id AS "employeeId", letter_type AS "letterType", reference_no AS "referenceNo", subject, body_markdown AS "bodyMarkdown", issued_date::text AS "issuedDate"`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.letterType.trim(),
      ref,
      input.subject.trim(),
      input.bodyMarkdown,
      input.issuedDate || null,
      ctx.principal.id,
    ],
  );
  return rows[0];
}

export async function deleteGeneratedLetter(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM hrms.generated_letters WHERE id = $1 RETURNING id`,
    [id],
  );
  return rows.length > 0;
}
