import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { tenantOf, txOf, type Logger } from '@cog/service-kit';
import {
  checkEmployeeAvailability,
  createDepartment,
  createEmployee,
  createEmployeeDocument,
  createGeneratedLetter,
  createOnboardingTask,
  deleteEmployee,
  deleteEmployeeDocument,
  deleteGeneratedLetter,
  deleteOnboardingTask,
  getOrgChart,
  listDepartments,
  listEmployeeDocuments,
  listEmployees,
  listGeneratedLetters,
  listOnboardingTasks,
  separateEmployee,
  updateEmployee,
  updateOnboardingTask,
  verifyEmployeeDocument,
  type TxLike,
} from '../application/employees.js';
import {
  applyCompOff,
  applyLeave,
  createHoliday,
  createLeaveType,
  createShift,
  deleteExpenseClaim,
  deleteHoliday,
  deleteShift,
  getAbsentEmployeesReport,
  getEmployeePerformance,
  getHrmsDashboardKpis,
  getLeaveBalances,
  getMonthlyAttendanceSummary,
  listAttendance,
  listCompOffRequests,
  listExpenseClaims,
  listHolidays,
  listLeaveRequests,
  listLeaveTypes,
  listShifts,
  lockMonthlyAttendance,
  markAttendance,
  punchAttendance,
  reviewCompOff,
  reviewExpenseClaim,
  reviewLeave,
  submitExpenseClaim,
  updateShift,
} from '../application/operations.js';
import {
  deletePayrollAdjustment,
  exportPfEcrData,
  generateMonthlyPayslips,
  listFnfSettlements,
  listPayrollAdjustments,
  listPayslips,
  listSalaryStructures,
  listTaxDeclarations,
  reviewTaxDeclaration,
  saveFnfSettlement,
  savePayrollAdjustment,
  saveSalaryStructure,
  saveTaxDeclaration,
  updatePayslipStatus,
} from '../application/payroll.js';
import {
  applyLoanAdvance,
  createHelpdeskTicket,
  deleteAnnouncement,
  deleteAsset,
  getHrmsSettings,
  listAnnouncements,
  listAppraisalCycles,
  listAppraisalGoals,
  listAppraisals,
  listAssets,
  listHelpdeskTickets,
  listLoansAdvances,
  reviewLoanAdvance,
  saveAnnouncement,
  saveAppraisalCycle,
  saveAppraisalGoal,
  saveAsset,
  saveHrmsSettings,
  submitAppraisalReview,
  updateHelpdeskTicket,
} from '../application/enterprise.js';
import {
  createAttendanceRegularization,
  getSelfSalary,
  getSelfTodayAttendance,
  listAllRegularizations,
  listSelfAttendance,
  listSelfDocuments,
  listSelfExpenses,
  listSelfPayslips,
  listSelfRegularizations,
  resolveSelfEmployee,
  reviewAttendanceRegularization,
} from '../application/self-service.js';

export interface HrmsRoutesOptions {
  readonly readRole?: MiddlewareHandler;
  readonly manageHrRole?: MiddlewareHandler;
  readonly canReadPayroll?: (c: Context) => Promise<boolean>;
  readonly logger?: Logger;
}

const passThrough: MiddlewareHandler = async (_c, next) => next();
const db = (c: Context): TxLike => txOf(c) as unknown as TxLike;
function clean<T>(obj: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function hrmsRoutes(options: HrmsRoutesOptions = {}): Hono {
  const app = new Hono();
  const readRole = options.readRole ?? passThrough;
  const manageHrRole = options.manageHrRole ?? passThrough;

  app.get('/bootstrap', readRole, async (c) => {
    const date = c.req.query('date') ?? new Date().toISOString().slice(0, 10);
    const periodYm = c.req.query('periodYm') ?? new Date().toISOString().slice(0, 7);
    const tx = db(c);
    const mayPayroll = options.canReadPayroll ? await options.canReadPayroll(c) : true;
    const [
      kpis,
      absentRows,
      departments,
      employees,
      onboardingTasks,
      documents,
      letters,
      shifts,
      holidays,
      leaveTypes,
      leaveBalances,
      leaves,
      compOffs,
      attendance,
      monthlyAttendance,
      salaryStructures,
      payrollAdjustments,
      payslips,
      taxDeclarations,
      fnfSettlements,
      expenses,
      loans,
      performance,
      appraisalCycles,
      appraisalGoals,
      appraisals,
      assets,
      helpdesk,
      announcements,
      settings,
    ] = await Promise.all([
      getHrmsDashboardKpis(tx, date),
      getAbsentEmployeesReport(tx, date),
      listDepartments(tx),
      listEmployees(tx, {}),
      listOnboardingTasks(tx),
      listEmployeeDocuments(tx),
      listGeneratedLetters(tx),
      listShifts(tx),
      listHolidays(tx),
      listLeaveTypes(tx),
      getLeaveBalances(tx),
      listLeaveRequests(tx),
      listCompOffRequests(tx),
      listAttendance(tx),
      getMonthlyAttendanceSummary(tx, periodYm),
      mayPayroll ? listSalaryStructures(tx) : Promise.resolve([]),
      mayPayroll ? listPayrollAdjustments(tx, periodYm) : Promise.resolve([]),
      mayPayroll ? listPayslips(tx, { periodYm }) : Promise.resolve([]),
      mayPayroll ? listTaxDeclarations(tx) : Promise.resolve([]),
      mayPayroll ? listFnfSettlements(tx) : Promise.resolve([]),
      listExpenseClaims(tx),
      listLoansAdvances(tx),
      getEmployeePerformance(tx),
      listAppraisalCycles(tx),
      listAppraisalGoals(tx),
      listAppraisals(tx),
      listAssets(tx),
      listHelpdeskTickets(tx),
      listAnnouncements(tx),
      getHrmsSettings(tx),
    ]);
    return c.json({
      kpis,
      absentRows,
      departments,
      employees,
      onboardingTasks,
      documents,
      letters,
      shifts,
      holidays,
      leaveTypes,
      leaveBalances,
      leaves,
      compOffs,
      attendance,
      monthlyAttendance,
      salaryStructures,
      payrollAdjustments,
      payslips,
      taxDeclarations,
      fnfSettlements,
      expenses,
      loans,
      performance,
      appraisalCycles,
      appraisalGoals,
      appraisals,
      assets,
      helpdesk,
      announcements,
      settings,
    });
  });

  // --- Dashboard & Reports ---
  app.get('/dashboard-kpis', readRole, async (c) => {
    const data = await getHrmsDashboardKpis(db(c), c.req.query('date'));
    return c.json(data);
  });

  app.get('/absent-report', readRole, async (c) => {
    const items = await getAbsentEmployeesReport(db(c), c.req.query('date'));
    return c.json({ items });
  });

  app.get('/org-chart', readRole, async (c) => {
    const data = await getOrgChart(db(c));
    return c.json(data);
  });

  // --- Departments ---
  app.get('/departments', readRole, async (c) => {
    const items = await listDepartments(db(c));
    return c.json({ items });
  });

  app.post('/departments', manageHrRole, async (c) => {
    const body = z
      .object({
        code: z.string().min(1),
        name: z.string().min(1),
        headEmployeeId: z.string().uuid().nullable().optional(),
      })
      .parse(await c.req.json());
    const item = await createDepartment(db(c), tenantOf(c), {
      code: body.code,
      name: body.name,
      headEmployeeId: body.headEmployeeId ?? null,
    });
    return c.json(item, 201);
  });

  // --- Employees ---
  app.get('/employees', readRole, async (c) => {
    const status = c.req.query('status');
    const departmentId = c.req.query('departmentId');
    const q = c.req.query('q');
    const items = await listEmployees(db(c), {
      ...(status ? { status } : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(q ? { q } : {}),
    });
    return c.json({ items });
  });

  app.post('/employees', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeCode: z.string().min(1),
        fullName: z.string().min(1),
        workEmail: z.string().optional(),
        phone: z.string().optional(),
        designation: z.string().optional(),
        departmentId: z.string().uuid().nullable().optional(),
        reportingManagerId: z.string().uuid().nullable().optional(),
        shiftId: z.string().uuid().nullable().optional(),
        principalId: z.string().uuid().nullable().optional(),
        dateOfJoining: z.string().nullable().optional(),
        employmentStatus: z.string().optional(),
        onboardingStatus: z.string().optional(),
        emergencyContact: z.string().optional(),
        pan: z.string().optional(),
        uan: z.string().optional(),
        aadhaarMasked: z.string().optional(),
        bankAccountMasked: z.string().optional(),
        ifscCode: z.string().optional(),
        bankName: z.string().optional(),
        esicNumber: z.string().optional(),
        location: z.string().optional(),
        workMode: z.string().optional(),
        employmentType: z.string().optional(),
        noticePeriodDays: z.number().int().nonnegative().optional(),
        gender: z.string().optional(),
        dateOfBirth: z.string().nullable().optional(),
      })
      .parse(await c.req.json());
    const item = await createEmployee(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.put('/employees/:id', manageHrRole, async (c) => {
    const id = c.req.param('id');
    const body = z.record(z.string(), z.unknown()).parse(await c.req.json());
    const item = await updateEmployee(db(c), id, body as Parameters<typeof updateEmployee>[2]);
    if (!item) return c.json({ error: 'Employee not found' }, 404);
    return c.json(item);
  });

  app.delete('/employees/:id', manageHrRole, async (c) => {
    const deleted = await deleteEmployee(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Employee not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/employees/:id/separate', manageHrRole, async (c) => {
    const id = c.req.param('id');
    const body = z.object({ dateOfExit: z.string().min(1), exitReason: z.string().optional() }).parse(await c.req.json());
    await separateEmployee(db(c), id, body.dateOfExit, body.exitReason);
    return c.json({ ok: true });
  });

  app.get('/employees/:id/availability', readRole, async (c) => {
    const id = c.req.param('id');
    const startDate = c.req.query('startDate') ?? new Date().toISOString().slice(0, 10);
    const endDate = c.req.query('endDate') ?? startDate;
    const result = await checkEmployeeAvailability(db(c), id, startDate, endDate);
    return c.json(result);
  });

  // --- Onboarding & Exit Tasks ---
  app.get('/onboarding-tasks', readRole, async (c) => {
    const items = await listOnboardingTasks(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/onboarding-tasks', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        phase: z.string().optional(),
        title: z.string().min(1),
        category: z.string().optional(),
        assignedTo: z.string().optional(),
        dueDate: z.string().nullable().optional(),
        notes: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await createOnboardingTask(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.patch('/onboarding-tasks/:id', manageHrRole, async (c) => {
    const body = z.object({ status: z.string().optional(), notes: z.string().optional() }).parse(await c.req.json());
    const item = await updateOnboardingTask(db(c), c.req.param("id"), clean(body));
    if (!item) return c.json({ error: 'Task not found' }, 404);
    return c.json(item);
  });

  app.delete('/onboarding-tasks/:id', manageHrRole, async (c) => {
    const deleted = await deleteOnboardingTask(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Task not found' }, 404);
    return c.json({ ok: true });
  });

  // --- Employee Documents & HR Letters ---
  app.get('/documents', readRole, async (c) => {
    const items = await listEmployeeDocuments(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/documents', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        docType: z.string().min(1),
        title: z.string().min(1),
        fileUrl: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await createEmployeeDocument(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/documents/:id/verify', manageHrRole, async (c) => {
    const body = z.object({ verified: z.boolean() }).parse(await c.req.json());
    const item = await verifyEmployeeDocument(db(c), c.req.param('id'), body.verified);
    if (!item) return c.json({ error: 'Document not found' }, 404);
    return c.json(item);
  });

  app.delete('/documents/:id', manageHrRole, async (c) => {
    const deleted = await deleteEmployeeDocument(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Document not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/letters', readRole, async (c) => {
    const items = await listGeneratedLetters(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/letters', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        letterType: z.string().min(1),
        referenceNo: z.string().optional(),
        subject: z.string().min(1),
        bodyMarkdown: z.string().min(1),
        issuedDate: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await createGeneratedLetter(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.delete('/letters/:id', manageHrRole, async (c) => {
    const deleted = await deleteGeneratedLetter(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Letter not found' }, 404);
    return c.json({ ok: true });
  });

  // --- Shifts & Holidays ---
  app.get('/shifts', readRole, async (c) => {
    const items = await listShifts(db(c));
    return c.json({ items });
  });

  app.post('/shifts', manageHrRole, async (c) => {
    const body = z
      .object({
        name: z.string().min(1),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        graceMinutes: z.number().int().nonnegative().optional(),
        weeklyOffDays: z.array(z.string()).optional(),
      })
      .parse(await c.req.json());
    const item = await createShift(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.put('/shifts/:id', manageHrRole, async (c) => {
    const body = z.record(z.string(), z.unknown()).parse(await c.req.json());
    const item = await updateShift(db(c), c.req.param('id'), body as Parameters<typeof updateShift>[2]);
    if (!item) return c.json({ error: 'Shift not found' }, 404);
    return c.json(item);
  });

  app.delete('/shifts/:id', manageHrRole, async (c) => {
    const deleted = await deleteShift(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Shift not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/holidays', readRole, async (c) => {
    const items = await listHolidays(db(c));
    return c.json({ items });
  });

  app.post('/holidays', manageHrRole, async (c) => {
    const body = z
      .object({
        holidayDate: z.string().min(1),
        name: z.string().min(1),
        isOptional: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const item = await createHoliday(db(c), tenantOf(c), {
      holidayDate: body.holidayDate,
      name: body.name,
      ...(body.isOptional !== undefined ? { isOptional: body.isOptional } : {}),
    });
    return c.json(item, 201);
  });

  app.delete('/holidays/:id', manageHrRole, async (c) => {
    const deleted = await deleteHoliday(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Holiday not found' }, 404);
    return c.json({ ok: true });
  });

  // --- Leaves & Comp-Off ---
  app.get('/leave-types', readRole, async (c) => {
    const items = await listLeaveTypes(db(c));
    return c.json({ items });
  });

  app.post('/leave-types', manageHrRole, async (c) => {
    const body = z
      .object({
        code: z.string().min(1),
        name: z.string().min(1),
        annualQuota: z.number().int().nonnegative().optional(),
        isPaid: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const item = await createLeaveType(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.get('/leave-balances', readRole, async (c) => {
    const items = await getLeaveBalances(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.get('/leaves', readRole, async (c) => {
    const items = await listLeaveRequests(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/leaves', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        leaveTypeId: z.string().uuid(),
        startDate: z.string().min(1),
        endDate: z.string().min(1),
        daysCount: z.coerce.number().positive(),
        reason: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await applyLeave(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/leaves/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['approved', 'rejected', 'cancelled']) }).parse(await c.req.json());
    const item = await reviewLeave(db(c), tenantOf(c), c.req.param('id'), body.status);
    if (!item) return c.json({ error: 'Leave request not found' }, 404);
    return c.json(item);
  });

  app.get('/comp-off', readRole, async (c) => {
    const items = await listCompOffRequests(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/comp-off', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        workedDate: z.string().min(1),
        daysCount: z.coerce.number().positive().optional(),
        reason: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await applyCompOff(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/comp-off/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['approved', 'rejected']) }).parse(await c.req.json());
    const item = await reviewCompOff(db(c), tenantOf(c), c.req.param('id'), body.status);
    if (!item) return c.json({ error: 'Comp-off request not found' }, 404);
    return c.json(item);
  });

  // --- Attendance & Monthly Register ---
  app.get('/attendance', readRole, async (c) => {
    const items = await listAttendance(db(c), c.req.query('workDate'));
    return c.json({ items });
  });

  app.post('/attendance', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        workDate: z.string().min(1),
        status: z.enum(['present', 'absent', 'half_day', 'on_leave', 'holiday', 'week_off']),
        remarks: z.string().optional(),
        checkInAt: z.string().optional(),
        checkOutAt: z.string().optional(),
        workMinutes: z.number().int().nonnegative().optional(),
      })
      .parse(await c.req.json());
    const item = await markAttendance(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/attendance/punch', readRole, async (c) => {
    const parsed = z
      .object({
        employeeId: z.string().uuid(),
        action: z.enum(['in', 'out']),
        workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        lat: z.number().min(-90).max(90).nullable().optional(),
        lng: z.number().min(-180).max(180).nullable().optional(),
        accuracyM: z.number().nonnegative().nullable().optional(),
        location: z.string().max(300).optional(),
        photo: z.string().max(1_500_000).nullable().optional(),
        remarks: z.string().max(500).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid punch payload.' }, 400);
    }
    const item = await punchAttendance(db(c), tenantOf(c), clean(parsed.data));
    return c.json(item, 201);
  });

  app.get('/attendance/monthly', readRole, async (c) => {
    const periodYm = c.req.query('periodYm') ?? new Date().toISOString().slice(0, 7);
    const data = await getMonthlyAttendanceSummary(db(c), periodYm);
    return c.json(data);
  });

  app.post('/attendance/monthly/lock', manageHrRole, async (c) => {
    const body = z.object({ periodYm: z.string().min(7), notes: z.string().optional() }).parse(await c.req.json());
    const item = await lockMonthlyAttendance(db(c), tenantOf(c), body.periodYm, body.notes);
    return c.json(item, 201);
  });

  // --- Expenses ---
  app.get('/expenses', readRole, async (c) => {
    const items = await listExpenseClaims(db(c));
    return c.json({ items });
  });

  app.post('/expenses', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        projectId: z.string().uuid().nullable().optional(),
        claimDate: z.string().min(1),
        category: z.string().min(1),
        amountPaise: z.string().regex(/^\d+$/),
        description: z.string().optional(),
        receiptUrl: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await submitExpenseClaim(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/expenses/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['approved', 'rejected', 'reimbursed']) }).parse(await c.req.json());
    const item = await reviewExpenseClaim(db(c), tenantOf(c), c.req.param('id'), body.status);
    if (!item) return c.json({ error: 'Expense claim not found' }, 404);
    return c.json(item);
  });

  app.delete('/expenses/:id', manageHrRole, async (c) => {
    const deleted = await deleteExpenseClaim(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Expense claim not found' }, 404);
    return c.json({ ok: true });
  });

  // --- Salary, Payroll, Payslips, Tax, PF ECR, F&F ---
  app.get('/salary-structures', readRole, async (c) => {
    const items = await listSalaryStructures(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/salary-structures', manageHrRole, async (c) => {
    const body = z
      .object({
        id: z.string().uuid().optional(),
        employeeId: z.string().uuid(),
        effectiveFrom: z.string().min(1),
        basicPaise: z.string().regex(/^\d+$/),
        hraPaise: z.string().regex(/^\d+$/).optional(),
        allowancesPaise: z.string().regex(/^\d+$/).optional(),
        specialAllowancePaise: z.string().regex(/^\d+$/).optional(),
        conveyancePaise: z.string().regex(/^\d+$/).optional(),
        medicalPaise: z.string().regex(/^\d+$/).optional(),
        pfDeductionPaise: z.string().regex(/^\d+$/).optional(),
        tdsDeductionPaise: z.string().regex(/^\d+$/).optional(),
        ptDeductionPaise: z.string().regex(/^\d+$/).optional(),
        esicDeductionPaise: z.string().regex(/^\d+$/).optional(),
        employerPfPaise: z.string().regex(/^\d+$/).optional(),
        taxRegime: z.enum(['new', 'old']).optional(),
      })
      .parse(await c.req.json());
    const item = await saveSalaryStructure(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.get('/payroll-adjustments', readRole, async (c) => {
    const items = await listPayrollAdjustments(db(c), c.req.query('periodYm'));
    return c.json({ items });
  });

  app.post('/payroll-adjustments', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        periodYm: z.string().min(7),
        kind: z.enum(['bonus', 'reimbursement', 'deduction', 'advance_recovery']),
        title: z.string().min(1),
        amountPaise: z.string().regex(/^\d+$/),
        remarks: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await savePayrollAdjustment(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.delete('/payroll-adjustments/:id', manageHrRole, async (c) => {
    const deleted = await deletePayrollAdjustment(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Adjustment not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/payslips', readRole, async (c) => {
    const periodYm = c.req.query('periodYm');
    const employeeId = c.req.query('employeeId');
    const items = await listPayslips(db(c), {
      ...(periodYm ? { periodYm } : {}),
      ...(employeeId ? { employeeId } : {}),
    });
    return c.json({ items });
  });

  app.post('/payslips/generate', manageHrRole, async (c) => {
    const body = z.object({ periodYm: z.string().min(7), allowUnlocked: z.boolean().optional() }).parse(await c.req.json());
    const result = await generateMonthlyPayslips(db(c), tenantOf(c), body.periodYm, {
      ...(body.allowUnlocked !== undefined ? { allowUnlocked: body.allowUnlocked } : {}),
    });
    return c.json(result, 201);
  });

  app.post('/payslips/:id/status', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['draft', 'approved', 'paid']) }).parse(await c.req.json());
    const item = await updatePayslipStatus(db(c), c.req.param('id'), body.status);
    if (!item) return c.json({ error: 'Payslip not found' }, 404);
    return c.json(item);
  });

  app.get('/tax-declarations', readRole, async (c) => {
    const items = await listTaxDeclarations(db(c), c.req.query('financialYear'));
    return c.json({ items });
  });

  app.post('/tax-declarations', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        financialYear: z.string().min(4),
        regime: z.enum(['new', 'old']).optional(),
        sec80cPaise: z.string().regex(/^\d+$/).optional(),
        sec80dPaise: z.string().regex(/^\d+$/).optional(),
        hraRentPaise: z.string().regex(/^\d+$/).optional(),
        homeLoanInterestPaise: z.string().regex(/^\d+$/).optional(),
        nps80ccdPaise: z.string().regex(/^\d+$/).optional(),
        otherExemptionsPaise: z.string().regex(/^\d+$/).optional(),
        status: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await saveTaxDeclaration(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/tax-declarations/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['verified', 'rejected']), reviewerNotes: z.string().optional() }).parse(await c.req.json());
    const item = await reviewTaxDeclaration(db(c), c.req.param("id"), clean(body));
    if (!item) return c.json({ error: 'Tax declaration not found' }, 404);
    return c.json(item);
  });

  app.get('/pf-ecr', readRole, async (c) => {
    const periodYm = c.req.query('periodYm') ?? new Date().toISOString().slice(0, 7);
    const items = await exportPfEcrData(db(c), periodYm);
    return c.json({ periodYm, items });
  });

  app.get('/fnf-settlements', readRole, async (c) => {
    const items = await listFnfSettlements(db(c));
    return c.json({ items });
  });

  app.post('/fnf-settlements', manageHrRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        resignationDate: z.string().min(1),
        lastWorkingDay: z.string().min(1),
        leaveEncashmentPaise: z.string().regex(/^\d+$/).optional(),
        recoveriesPaise: z.string().regex(/^\d+$/).optional(),
        clearanceStatus: z.enum(['pending', 'cleared', 'settled']).optional(),
      })
      .parse(await c.req.json());
    const item = await saveFnfSettlement(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  // --- Performance, OKRs & Appraisals ---
  app.get('/performance', readRole, async (c) => {
    const items = await getEmployeePerformance(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.get('/appraisal-cycles', readRole, async (c) => {
    const items = await listAppraisalCycles(db(c));
    return c.json({ items });
  });

  app.post('/appraisal-cycles', manageHrRole, async (c) => {
    const body = z
      .object({
        name: z.string().min(1),
        periodLabel: z.string().optional(),
        startDate: z.string().min(1),
        endDate: z.string().min(1),
        status: z.enum(['draft', 'active', 'closed']).optional(),
      })
      .parse(await c.req.json());
    const item = await saveAppraisalCycle(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.get('/appraisal-goals', readRole, async (c) => {
    const items = await listAppraisalGoals(db(c), c.req.query('cycleId'), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/appraisal-goals', readRole, async (c) => {
    const body = z
      .object({
        id: z.string().uuid().optional(),
        cycleId: z.string().uuid(),
        employeeId: z.string().uuid(),
        title: z.string().min(1),
        metricTarget: z.string().optional(),
        weightage: z.number().int().min(1).max(100).optional(),
        progressPct: z.number().int().min(0).max(100).optional(),
        status: z.enum(['on_track', 'at_risk', 'completed']).optional(),
      })
      .parse(await c.req.json());
    const item = await saveAppraisalGoal(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.get('/appraisals', readRole, async (c) => {
    const items = await listAppraisals(db(c), c.req.query('cycleId'));
    return c.json({ items });
  });

  app.post('/appraisals/review', manageHrRole, async (c) => {
    const body = z
      .object({
        cycleId: z.string().uuid(),
        employeeId: z.string().uuid(),
        selfRating: z.number().min(0).max(5).optional(),
        selfComments: z.string().optional(),
        managerRating: z.number().min(0).max(5).optional(),
        managerComments: z.string().optional(),
        finalRating: z.number().min(0).max(5).optional(),
        incrementPct: z.number().min(0).max(100).optional(),
        status: z.enum(['pending', 'self_submitted', 'reviewed', 'completed']).optional(),
      })
      .parse(await c.req.json());
    const item = await submitAppraisalReview(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  // --- Loans & Advances ---
  app.get('/loans', readRole, async (c) => {
    const items = await listLoansAdvances(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/loans', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        kind: z.enum(['salary_advance', 'loan']).optional(),
        principalPaise: z.string().regex(/^\d+$/),
        tenureMonths: z.number().int().positive().optional(),
        reason: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await applyLoanAdvance(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.post('/loans/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['approved', 'active', 'closed', 'rejected']) }).parse(await c.req.json());
    const item = await reviewLoanAdvance(db(c), tenantOf(c), c.req.param('id'), body.status);
    if (!item) return c.json({ error: 'Loan/advance not found' }, 404);
    return c.json(item);
  });

  // --- Company Assets ---
  app.get('/assets', readRole, async (c) => {
    const items = await listAssets(db(c));
    return c.json({ items });
  });

  app.post('/assets', manageHrRole, async (c) => {
    const body = z
      .object({
        id: z.string().uuid().optional(),
        assetTag: z.string().min(1),
        category: z.string().min(1),
        name: z.string().min(1),
        serialNumber: z.string().optional(),
        assignedToEmployeeId: z.string().uuid().nullable().optional(),
        assignedDate: z.string().nullable().optional(),
        condition: z.string().optional(),
        status: z.enum(['available', 'assigned', 'maintenance', 'retired']).optional(),
        notes: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await saveAsset(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.delete('/assets/:id', manageHrRole, async (c) => {
    const deleted = await deleteAsset(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Asset not found' }, 404);
    return c.json({ ok: true });
  });

  // --- HR Helpdesk ---
  app.get('/helpdesk', readRole, async (c) => {
    const items = await listHelpdeskTickets(db(c), c.req.query('employeeId'));
    return c.json({ items });
  });

  app.post('/helpdesk', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        category: z.string().optional(),
        priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
        subject: z.string().min(1),
        description: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await createHelpdeskTicket(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.patch('/helpdesk/:id', manageHrRole, async (c) => {
    const body = z
      .object({
        status: z.enum(['open', 'in_progress', 'resolved', 'closed']).optional(),
        assignedTo: z.string().optional(),
        resolutionNotes: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await updateHelpdeskTicket(db(c), c.req.param("id"), clean(body));
    if (!item) return c.json({ error: 'Ticket not found' }, 404);
    return c.json(item);
  });

  // --- Announcements & Settings ---
  app.get('/announcements', readRole, async (c) => {
    const items = await listAnnouncements(db(c));
    return c.json({ items });
  });

  app.post('/announcements', manageHrRole, async (c) => {
    const body = z
      .object({
        title: z.string().min(1),
        category: z.enum(['notice', 'policy', 'event', 'circular']).optional(),
        priority: z.enum(['normal', 'important', 'urgent']).optional(),
        body: z.string().min(1),
        isPinned: z.boolean().optional(),
        expiresAt: z.string().nullable().optional(),
      })
      .parse(await c.req.json());
    const item = await saveAnnouncement(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  app.delete('/announcements/:id', manageHrRole, async (c) => {
    const deleted = await deleteAnnouncement(db(c), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Announcement not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/settings', readRole, async (c) => {
    const settings = await getHrmsSettings(db(c));
    return c.json(settings);
  });

  app.post('/settings', manageHrRole, async (c) => {
    const body = z
      .object({
        companyDisplayName: z.string().optional(),
        pfEmployerPct: z.coerce.number().min(0).max(50).optional(),
        pfEmployeePct: z.coerce.number().min(0).max(50).optional(),
        esicEnabled: z.boolean().optional(),
        ptDefaultPaise: z.string().regex(/^\d+$/).optional(),
        workingDaysPerMonth: z.number().int().min(1).max(31).optional(),
        leaveAccrualDay: z.number().int().min(1).max(28).optional(),
        autoAbsentCutoffTime: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await saveHrmsSettings(db(c), tenantOf(c), clean(body));
    return c.json(item, 201);
  });

  // --- HR Admin Attendance Regularization Queue ---
  app.get('/attendance/regularizations', readRole, async (c) => {
    const items = await listAllRegularizations(db(c), c.req.query('status'));
    return c.json({ items });
  });

  app.post('/attendance/regularizations/:id/review', manageHrRole, async (c) => {
    const body = z
      .object({
        status: z.enum(['approved', 'rejected']),
        reviewNote: z.string().max(500).optional(),
      })
      .parse(await c.req.json());
    try {
      const item = await reviewAttendanceRegularization(db(c), tenantOf(c), c.req.param('id'), body.status, body.reviewNote ?? '');
      if (!item) return c.json({ error: 'Regularization request not found' }, 404);
      return c.json(item);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Could not review regularization' }, 409);
    }
  });

  // --- Employee Self-Service (/me/*) — strictly scoped to caller's own employee record ---
  app.get('/me/bootstrap', async (c) => {
    const ctx = tenantOf(c);
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const periodYm = c.req.query('periodYm') ?? todayIst.slice(0, 7);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) {
      return c.json({ employee: null, today: null, announcements: [], holidays: [], settings: null });
    }
    const [today, announcements, holidays, settings] = await Promise.all([
      getSelfTodayAttendance(db(c), employee.id, todayIst),
      listAnnouncements(db(c)),
      listHolidays(db(c)),
      getHrmsSettings(db(c)),
    ]);
    return c.json({ employee, today, periodYm, todayDate: todayIst, announcements, holidays, settings });
  });

  app.get('/me/attendance', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const periodYm = c.req.query('periodYm') ?? todayIst.slice(0, 7);
    const [logs, regularizations] = await Promise.all([
      listSelfAttendance(db(c), employee.id, periodYm),
      listSelfRegularizations(db(c), employee.id),
    ]);
    return c.json({ employee, periodYm, logs, regularizations });
  });

  app.post('/me/attendance/punch', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const body = z
      .object({
        action: z.enum(['in', 'out']),
        workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        lat: z.number().min(-90).max(90).nullable().optional(),
        lng: z.number().min(-180).max(180).nullable().optional(),
        accuracyM: z.number().min(0).nullable().optional(),
        location: z.string().max(500).optional(),
        photo: z.string().max(2_000_000).nullable().optional(),
        remarks: z.string().max(500).optional(),
      })
      .parse(await c.req.json());
    const item = await punchAttendance(db(c), ctx, clean({ ...body, employeeId: employee.id }));
    return c.json(item, 201);
  });

  app.post('/me/attendance/regularize', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const body = z
      .object({
        workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        requestedStatus: z.enum(['present', 'half_day', 'on_leave']).default('present'),
        requestedCheckIn: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
        requestedCheckOut: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
        reason: z.string().trim().min(3, 'Please provide a brief reason.').max(500),
      })
      .parse(await c.req.json());
    try {
      const item = await createAttendanceRegularization(db(c), ctx, employee.id, clean(body));
      return c.json(item, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Could not submit regularization.' }, 409);
    }
  });

  app.get('/me/expenses', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const items = await listSelfExpenses(db(c), employee.id);
    return c.json({ items });
  });

  app.post('/me/expenses', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const body = z
      .object({
        claimDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        category: z.string().trim().min(1).max(120),
        amountPaise: z.string().regex(/^\d+$/),
        description: z.string().max(1000).optional(),
        receiptUrl: z.string().max(1000).optional(),
      })
      .parse(await c.req.json());
    const item = await submitExpenseClaim(db(c), ctx, clean({ ...body, employeeId: employee.id }));
    return c.json(item, 201);
  });

  app.get('/me/documents', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const items = await listSelfDocuments(db(c), employee.id);
    return c.json({ items });
  });

  app.post('/me/documents', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const body = z
      .object({
        docType: z.string().trim().min(1).max(100),
        title: z.string().trim().min(1).max(200),
        fileUrl: z.string().trim().min(1).max(2_000_000),
      })
      .parse(await c.req.json());
    if (!/^(https?:\/\/|data:(image\/(jpeg|jpg|png|webp)|application\/pdf);base64,)/i.test(body.fileUrl)) {
      return c.json({ error: 'Only HTTPS links, PDF, or JPG/PNG/WebP images are allowed.' }, 400);
    }
    const item = await createEmployeeDocument(db(c), ctx, { ...body, employeeId: employee.id });
    return c.json(item, 201);
  });

  app.get('/me/salary', async (c) => {
    const ctx = tenantOf(c);
    const employee = await resolveSelfEmployee(db(c), ctx);
    if (!employee) return c.json({ error: 'No employee profile linked to your login.' }, 404);
    const [salary, payslips, settings] = await Promise.all([
      getSelfSalary(db(c), employee.id),
      listSelfPayslips(db(c), employee.id),
      getHrmsSettings(db(c)),
    ]);
    return c.json({ employee, salary, payslips, settings });
  });

  app.get('/me/announcements', async (c) => {
    const items = await listAnnouncements(db(c));
    return c.json({ items });
  });

  return app;
}
