import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { tenantOf, txOf, type Logger } from '@cog/service-kit';
import {
  checkEmployeeAvailability,
  createDepartment,
  createEmployee,
  listDepartments,
  listEmployees,
  separateEmployee,
  type TxLike,
} from '../application/employees.js';
import {
  applyLeave,
  createHoliday,
  createLeaveType,
  getEmployeePerformance,
  listAttendance,
  listExpenseClaims,
  listHolidays,
  listLeaveRequests,
  listLeaveTypes,
  markAttendance,
  reviewLeave,
  submitExpenseClaim,
} from '../application/operations.js';

export interface HrmsRoutesOptions {
  readonly readRole?: MiddlewareHandler;
  readonly manageHrRole?: MiddlewareHandler;
  readonly logger?: Logger;
}

const passThrough: MiddlewareHandler = async (_c, next) => next();
const db = (c: Context): TxLike => txOf(c) as unknown as TxLike;

export function hrmsRoutes(options: HrmsRoutesOptions = {}): Hono {
  const app = new Hono();
  const readRole = options.readRole ?? passThrough;
  const manageHrRole = options.manageHrRole ?? passThrough;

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
        principalId: z.string().uuid().nullable().optional(),
        dateOfJoining: z.string().nullable().optional(),
        employmentStatus: z.string().optional(),
        pan: z.string().optional(),
        uan: z.string().optional(),
      })
      .parse(await c.req.json());
    const item = await createEmployee(db(c), tenantOf(c), {
      employeeCode: body.employeeCode,
      fullName: body.fullName,
      ...(body.workEmail !== undefined ? { workEmail: body.workEmail } : {}),
      ...(body.phone !== undefined ? { phone: body.phone } : {}),
      ...(body.designation !== undefined ? { designation: body.designation } : {}),
      ...(body.departmentId !== undefined ? { departmentId: body.departmentId } : {}),
      ...(body.reportingManagerId !== undefined ? { reportingManagerId: body.reportingManagerId } : {}),
      ...(body.principalId !== undefined ? { principalId: body.principalId } : {}),
      ...(body.dateOfJoining !== undefined ? { dateOfJoining: body.dateOfJoining } : {}),
      ...(body.employmentStatus !== undefined ? { employmentStatus: body.employmentStatus } : {}),
      ...(body.pan !== undefined ? { pan: body.pan } : {}),
      ...(body.uan !== undefined ? { uan: body.uan } : {}),
    });
    return c.json(item, 201);
  });

  app.post('/employees/:id/separate', manageHrRole, async (c) => {
    const body = z.object({ dateOfExit: z.string().min(8) }).parse(await c.req.json());
    await separateEmployee(db(c), c.req.param('id'), body.dateOfExit);
    return c.json({ ok: true });
  });

  app.get('/employees/:id/availability', readRole, async (c) => {
    const startDate = c.req.query('startDate') || new Date().toISOString().slice(0, 10);
    const endDate = c.req.query('endDate') || startDate;
    const result = await checkEmployeeAvailability(db(c), c.req.param('id'), startDate, endDate);
    return c.json(result);
  });

  app.get('/holidays', readRole, async (c) => {
    return c.json({ items: await listHolidays(db(c)) });
  });

  app.post('/holidays', manageHrRole, async (c) => {
    const body = z
      .object({ holidayDate: z.string().min(8), name: z.string().min(1), isOptional: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(
      await createHoliday(db(c), tenantOf(c), {
        holidayDate: body.holidayDate,
        name: body.name,
        ...(body.isOptional !== undefined ? { isOptional: body.isOptional } : {}),
      }),
      201,
    );
  });

  app.get('/leave-types', readRole, async (c) => {
    return c.json({ items: await listLeaveTypes(db(c)) });
  });

  app.post('/leave-types', manageHrRole, async (c) => {
    const body = z
      .object({ code: z.string().min(1), name: z.string().min(1), annualQuota: z.number().int().optional(), isPaid: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(
      await createLeaveType(db(c), tenantOf(c), {
        code: body.code,
        name: body.name,
        ...(body.annualQuota !== undefined ? { annualQuota: body.annualQuota } : {}),
        ...(body.isPaid !== undefined ? { isPaid: body.isPaid } : {}),
      }),
      201,
    );
  });

  app.get('/leaves', readRole, async (c) => {
    return c.json({ items: await listLeaveRequests(db(c), c.req.query('employeeId') || undefined) });
  });

  app.post('/leaves', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        leaveTypeId: z.string().uuid(),
        startDate: z.string().min(8),
        endDate: z.string().min(8),
        daysCount: z.number().positive(),
        reason: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await applyLeave(db(c), tenantOf(c), {
        employeeId: body.employeeId,
        leaveTypeId: body.leaveTypeId,
        startDate: body.startDate,
        endDate: body.endDate,
        daysCount: body.daysCount,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      }),
      201,
    );
  });

  app.post('/leaves/:id/review', manageHrRole, async (c) => {
    const body = z.object({ status: z.enum(['approved', 'rejected']) }).parse(await c.req.json());
    const item = await reviewLeave(db(c), tenantOf(c), c.req.param('id'), body.status);
    return item ? c.json(item) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/attendance', readRole, async (c) => {
    return c.json({ items: await listAttendance(db(c), c.req.query('workDate') || undefined) });
  });

  app.post('/attendance', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        workDate: z.string().min(8),
        status: z.enum(['present', 'absent', 'half_day', 'on_leave', 'holiday', 'week_off']),
        remarks: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await markAttendance(db(c), tenantOf(c), {
        employeeId: body.employeeId,
        workDate: body.workDate,
        status: body.status,
        ...(body.remarks !== undefined ? { remarks: body.remarks } : {}),
      }),
      201,
    );
  });

  app.get('/expenses', readRole, async (c) => {
    return c.json({ items: await listExpenseClaims(db(c)) });
  });

  app.post('/expenses', readRole, async (c) => {
    const body = z
      .object({
        employeeId: z.string().uuid(),
        projectId: z.string().uuid().nullable().optional(),
        claimDate: z.string().min(8),
        category: z.string().min(1),
        amountPaise: z.string().regex(/^\d+$/),
        description: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await submitExpenseClaim(db(c), tenantOf(c), {
        employeeId: body.employeeId,
        claimDate: body.claimDate,
        category: body.category,
        amountPaise: body.amountPaise,
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
      }),
      201,
    );
  });

  app.get('/performance', readRole, async (c) => {
    return c.json({ items: await getEmployeePerformance(db(c), c.req.query('employeeId') || undefined) });
  });

  return app;
}
