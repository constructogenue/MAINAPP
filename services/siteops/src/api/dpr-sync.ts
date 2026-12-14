import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { tenantOf, txOf } from '@cog/service-kit';
import {
  getDprSheetForDate,
  getMyTasks,
  listDprSubmissions,
  listRecoveryPlans,
  reviewDprSubmission,
  submitRecoveryPlan,
  upsertDprSubmission,
  type ScheduleSyncHook,
  type TxLike,
} from '../application/dpr-sync.js';

const db = (c: Context): TxLike => txOf(c) as unknown as TxLike;

const dprEntrySchema = z.object({
  activityId: z.string().uuid().nullable().optional(),
  isUnplanned: z.boolean().optional(),
  unplannedTitle: z.string().max(200).optional(),
  floorLocation: z.string().max(120).optional(),
  vendorName: z.string().max(160).optional(),
  plannedDailyMicros: z.string().regex(/^\d+$/).optional(),
  actualDailyMicros: z.string().regex(/^\d+$/),
  manpowerCount: z.number().int().min(0).optional(),
  workPerformed: z.string().max(1000).optional(),
  materialStatus: z.string().max(40).optional(),
  constraintsText: z.string().max(1000).optional(),
  delayReasonType: z.string().max(60).optional(),
  delayReason: z.string().max(500).optional(),
  blockerDepartment: z.string().max(100).optional(),
  photosJson: z.array(z.string()).optional(),
  remarks: z.string().max(500).optional(),
});

export function dprSyncRoutes(options: { onScheduleSync?: ScheduleSyncHook } = {}): Hono {
  const app = new Hono();

  app.get('/my-tasks', async (c) => {
    const ctx = tenantOf(c);
    const employeeId = c.req.query('employeeId') || undefined;
    const date = c.req.query('date') || undefined;
    const data = await getMyTasks(db(c), {
      principalId: ctx.principal.id,
      ...(employeeId ? { employeeId } : {}),
      ...(date ? { date } : {}),
    });
    return c.json(data);
  });

  app.get('/dpr-sheet', async (c) => {
    const projectId = c.req.query('projectId');
    if (!projectId) return c.json({ error: 'projectId required' }, 400);
    const reportingDate = c.req.query('reportingDate') || new Date().toISOString().slice(0, 10);
    const employeeId = c.req.query('employeeId') || undefined;
    const data = await getDprSheetForDate(db(c), {
      projectId,
      reportingDate,
      ...(employeeId ? { employeeId } : {}),
    });
    return c.json(data);
  });

  app.get('/dpr-submissions', async (c) => {
    const projectId = c.req.query('projectId') || undefined;
    const status = c.req.query('status') || undefined;
    const items = await listDprSubmissions(db(c), {
      ...(projectId ? { projectId } : {}),
      ...(status ? { status } : {}),
    });
    return c.json({ items });
  });

  app.post('/dpr-submissions', async (c) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        reportingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        employeeId: z.string().uuid(),
        submit: z.boolean().default(true),
        nextDayPlan: z.string().max(1000).optional(),
        generalRemarks: z.string().max(1000).optional(),
        allowScopeOverrun: z.boolean().optional(),
        entries: z.array(dprEntrySchema).min(1),
      })
      .parse(await c.req.json());

    const res = await upsertDprSubmission(db(c), tenantOf(c), {
      projectId: body.projectId,
      reportingDate: body.reportingDate,
      employeeId: body.employeeId,
      submit: body.submit,
      ...(body.nextDayPlan !== undefined ? { nextDayPlan: body.nextDayPlan } : {}),
      ...(body.generalRemarks !== undefined ? { generalRemarks: body.generalRemarks } : {}),
      ...(body.allowScopeOverrun !== undefined ? { allowScopeOverrun: body.allowScopeOverrun } : {}),
      entries: body.entries.map((e) => ({
        actualDailyMicros: e.actualDailyMicros,
        ...(e.activityId !== undefined ? { activityId: e.activityId } : {}),
        ...(e.isUnplanned !== undefined ? { isUnplanned: e.isUnplanned } : {}),
        ...(e.unplannedTitle !== undefined ? { unplannedTitle: e.unplannedTitle } : {}),
        ...(e.floorLocation !== undefined ? { floorLocation: e.floorLocation } : {}),
        ...(e.vendorName !== undefined ? { vendorName: e.vendorName } : {}),
        ...(e.plannedDailyMicros !== undefined ? { plannedDailyMicros: e.plannedDailyMicros } : {}),
        ...(e.manpowerCount !== undefined ? { manpowerCount: e.manpowerCount } : {}),
        ...(e.workPerformed !== undefined ? { workPerformed: e.workPerformed } : {}),
        ...(e.materialStatus !== undefined ? { materialStatus: e.materialStatus } : {}),
        ...(e.constraintsText !== undefined ? { constraintsText: e.constraintsText } : {}),
        ...(e.delayReasonType !== undefined ? { delayReasonType: e.delayReasonType } : {}),
        ...(e.delayReason !== undefined ? { delayReason: e.delayReason } : {}),
        ...(e.blockerDepartment !== undefined ? { blockerDepartment: e.blockerDepartment } : {}),
        ...(e.photosJson !== undefined ? { photosJson: e.photosJson } : {}),
        ...(e.remarks !== undefined ? { remarks: e.remarks } : {}),
      })),
    });
    return c.json(res, 201);
  });

  app.post('/dpr-submissions/:id/review', async (c) => {
    const body = z
      .object({
        action: z.enum(['approve', 'reject', 'reverse']),
        reason: z.string().max(500).optional(),
      })
      .parse(await c.req.json());
    const res = await reviewDprSubmission(
      db(c),
      tenantOf(c),
      c.req.param('id'),
      body.action,
      body.reason ?? '',
      options.onScheduleSync,
    );
    return res ? c.json(res) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/recovery-plans', async (c) => {
    const items = await listRecoveryPlans(db(c), c.req.query('projectId') || undefined);
    return c.json({ items });
  });

  app.post('/recovery-plans', async (c) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        activityId: z.string().uuid(),
        ownerEmployeeId: z.string().uuid(),
        reasonType: z.string().min(1),
        rootCause: z.string().min(1),
        correctiveAction: z.string().min(1),
        committedFinishDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .parse(await c.req.json());
    const res = await submitRecoveryPlan(db(c), tenantOf(c), body);
    return c.json(res, 201);
  });

  return app;
}
