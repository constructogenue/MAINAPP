import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tenantOf, txOf } from '@cog/service-kit';
import {
  COMMERCIAL_INTERIOR_TEMPLATE,
  applyScheduleTemplate,
  checkBoqAllocationCap,
  createScheduleActivity,
  createWbsNode,
  freezeScheduleBaseline,
  getProjectCalendar,
  listScheduleActivities,
  listWbsNodes,
  recalculateProjectSchedule,
  upsertProjectCalendar,
} from '../application/schedule.js';
import {
  checkEmployeeResourceConflicts,
  evaluateActivityReadiness,
  generateProposedSchedule,
} from '../application/schedule-wizard.js';
import { workingDaysBetween } from '../domain/cpm.js';

const wbsSchema = z.object({
  parentId: z.string().uuid().nullable().optional(),
  nodeType: z.enum(['project', 'phase', 'floor', 'zone', 'room', 'trade', 'work_package', 'subactivity']),
  code: z.string().min(1).max(32),
  name: z.string().min(1).max(160),
  floorLabel: z.string().max(64).optional(),
  zoneLabel: z.string().max(64).optional(),
  sortOrder: z.number().int().optional(),
});

const activitySchema = z.object({
  activityCode: z.string().min(1).max(32),
  name: z.string().min(1).max(200),
  wbsNodeId: z.string().uuid().nullable().optional(),
  floorLocation: z.string().max(120).optional(),
  departmentName: z.string().max(100).optional(),
  primaryEmployeeId: z.string().uuid().nullable().optional(),
  reportingManagerId: z.string().uuid().nullable().optional(),
  vendorId: z.string().uuid().nullable().optional(),
  boqItemId: z.string().uuid().nullable().optional(),
  purchaseOrderId: z.string().uuid().nullable().optional(),
  plannedStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  plannedFinish: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  plannedQtyMicros: z.string().optional(),
  uom: z.string().max(24).optional(),
  weightageBp: z.number().int().min(0).max(10000).optional(),
  priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  isMilestone: z.boolean().optional(),
});

const dependencySchema = z.object({
  predecessorId: z.string().uuid(),
  successorId: z.string().uuid(),
  depType: z.enum(['FS', 'SS', 'FF', 'SF']).default('FS'),
  lagDays: z.number().int().min(-60).max(180).default(0),
});

export function scheduleRoutes(): Hono {
  const app = new Hono();

  app.get('/templates/commercial-interior', (c) => {
    return c.json({ items: COMMERCIAL_INTERIOR_TEMPLATE });
  });

  app.get('/:projectId/schedule', async (c) => {
    const projectId = c.req.param('projectId');
    const tx = txOf(c);
    const [wbs, schedule, baselines] = await Promise.all([
      listWbsNodes(tx, projectId),
      listScheduleActivities(tx, projectId),
      tx.query(
        `SELECT id, baseline_no AS "baselineNo", name, approved_at::text AS "approvedAt"
           FROM projects.schedule_baselines
          WHERE project_id = $1
          ORDER BY baseline_no DESC`,
        [projectId],
      ),
    ]);
    return c.json({ wbs, ...schedule, baselines });
  });

  app.post('/:projectId/schedule/apply-template', async (c) => {
    const projectId = c.req.param('projectId');
    const body = await c.req.json().catch(() => ({}));
    const startDate = typeof body.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate)
      ? body.startDate
      : new Date().toISOString().slice(0, 10);
    const result = await applyScheduleTemplate(txOf(c), tenantOf(c), projectId, startDate);
    return c.json(result, 201);
  });

  app.post('/:projectId/wbs', async (c) => {
    const parsed = wbsSchema.parse(await c.req.json());
    const row = await createWbsNode(txOf(c), tenantOf(c), c.req.param('projectId'), {
      nodeType: parsed.nodeType,
      code: parsed.code,
      name: parsed.name,
      parentId: parsed.parentId ?? null,
      floorLabel: parsed.floorLabel ?? '',
      zoneLabel: parsed.zoneLabel ?? '',
      sortOrder: parsed.sortOrder ?? 0,
    });
    return c.json(row, 201);
  });

  app.post('/:projectId/schedule/activities', async (c) => {
    const parsed = activitySchema.parse(await c.req.json());
    const id = await createScheduleActivity(txOf(c), tenantOf(c), c.req.param('projectId'), {
      activityCode: parsed.activityCode,
      name: parsed.name,
      plannedStart: parsed.plannedStart,
      plannedFinish: parsed.plannedFinish,
      wbsNodeId: parsed.wbsNodeId ?? null,
      floorLocation: parsed.floorLocation ?? '',
      departmentName: parsed.departmentName ?? '',
      primaryEmployeeId: parsed.primaryEmployeeId ?? null,
      reportingManagerId: parsed.reportingManagerId ?? null,
      vendorId: parsed.vendorId ?? null,
      boqItemId: parsed.boqItemId ?? null,
      purchaseOrderId: parsed.purchaseOrderId ?? null,
      plannedQtyMicros: parsed.plannedQtyMicros ?? '0',
      uom: parsed.uom ?? 'ls',
      weightageBp: parsed.weightageBp ?? 100,
      priority: parsed.priority ?? 'medium',
      isMilestone: parsed.isMilestone ?? false,
    });
    return c.json({ id }, 201);
  });

  app.patch('/:projectId/schedule/activities/:activityId', async (c) => {
    const projectId = c.req.param('projectId');
    const activityId = c.req.param('activityId');
    const body = await c.req.json();
    const tx = txOf(c);

    const existing = await tx.query<{
      planned_start: string;
      planned_finish: string;
    }>(
      `SELECT planned_start::text, planned_finish::text
         FROM projects.schedule_activities
        WHERE id = $1 AND project_id = $2`,
      [activityId, projectId],
    );
    if (existing.length === 0) return c.json({ error: 'NOT_FOUND' }, 404);

    const nextStart = typeof body.plannedStart === 'string' ? body.plannedStart : existing[0]!.planned_start;
    const nextFinish = typeof body.plannedFinish === 'string' ? body.plannedFinish : existing[0]!.planned_finish;
    const dur = Math.max(1, workingDaysBetween(nextStart, nextFinish) + 1);

    await tx.query(
      `UPDATE projects.schedule_activities
          SET name = COALESCE($3, name),
              floor_location = COALESCE($4, floor_location),
              department_name = COALESCE($5, department_name),
              primary_employee_id = CASE WHEN $6::boolean THEN $7::uuid ELSE primary_employee_id END,
              vendor_id = CASE WHEN $8::boolean THEN $9::uuid ELSE vendor_id END,
              boq_item_id = CASE WHEN $10::boolean THEN $11::uuid ELSE boq_item_id END,
              purchase_order_id = CASE WHEN $12::boolean THEN $13::uuid ELSE purchase_order_id END,
              planned_start = $14::date,
              planned_finish = $15::date,
              planned_duration_days = $16,
              planned_qty_micros = COALESCE($17::bigint, planned_qty_micros),
              uom = COALESCE($18, uom),
              weightage_bp = COALESCE($19::int, weightage_bp),
              priority = COALESCE($20, priority),
              delay_reason_type = COALESCE($21, delay_reason_type),
              delay_reason = COALESCE($22, delay_reason),
              blocker_department = COALESCE($23, blocker_department)
        WHERE id = $1 AND project_id = $2`,
      [
        activityId,
        projectId,
        body.name ?? null,
        body.floorLocation ?? null,
        body.departmentName ?? null,
        body.primaryEmployeeId !== undefined,
        body.primaryEmployeeId ?? null,
        body.vendorId !== undefined,
        body.vendorId ?? null,
        body.boqItemId !== undefined,
        body.boqItemId ?? null,
        body.purchaseOrderId !== undefined,
        body.purchaseOrderId ?? null,
        nextStart,
        nextFinish,
        dur,
        body.plannedQtyMicros ?? null,
        body.uom ?? null,
        body.weightageBp ?? null,
        body.priority ?? null,
        body.delayReasonType ?? null,
        body.delayReason ?? null,
        body.blockerDepartment ?? null,
      ],
    );
    const recalc = await recalculateProjectSchedule(tx, projectId);
    return c.json({ ok: true, recalc });
  });

  app.post('/:projectId/schedule/dependencies', async (c) => {
    const projectId = c.req.param('projectId');
    const parsed = dependencySchema.parse(await c.req.json());
    if (parsed.predecessorId === parsed.successorId) {
      return c.json({ error: 'SELF_DEPENDENCY' }, 400);
    }
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const acts = await tx.query<{ id: string }>(
      `SELECT id FROM projects.schedule_activities WHERE project_id = $1 AND id IN ($2, $3)`,
      [projectId, parsed.predecessorId, parsed.successorId],
    );
    if (acts.length !== 2) {
      return c.json({ error: 'ACTIVITY_NOT_IN_PROJECT' }, 400);
    }
    // Reject circular dependencies: if predecessor is reachable from successor, adding predecessor -> successor creates a cycle
    const existingDeps = await tx.query<{ predecessor_id: string; successor_id: string }>(
      `SELECT predecessor_id, successor_id FROM projects.activity_dependencies WHERE project_id = $1`,
      [projectId],
    );
    const adj = new Map<string, string[]>();
    for (const d of existingDeps) {
      const list = adj.get(d.predecessor_id) ?? [];
      list.push(d.successor_id);
      adj.set(d.predecessor_id, list);
    }
    const queue: string[] = [parsed.successorId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur === parsed.predecessorId) {
        return c.json({ error: 'CIRCULAR_DEPENDENCY' }, 400);
      }
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of adj.get(cur) ?? []) queue.push(nxt);
    }
    const id = randomUUID();
    await tx.query(
      `INSERT INTO projects.activity_dependencies (tenant_id, id, project_id, predecessor_id, successor_id, dep_type, lag_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, predecessor_id, successor_id)
       DO UPDATE SET dep_type = EXCLUDED.dep_type, lag_days = EXCLUDED.lag_days`,
      [ctx.tenantId, id, projectId, parsed.predecessorId, parsed.successorId, parsed.depType, parsed.lagDays],
    );
    const recalc = await recalculateProjectSchedule(tx, projectId);
    return c.json({ id, recalc }, 201);
  });

  app.delete('/:projectId/schedule/dependencies/:depId', async (c) => {
    const projectId = c.req.param('projectId');
    const depId = c.req.param('depId');
    const tx = txOf(c);
    await tx.query(
      `DELETE FROM projects.activity_dependencies WHERE id = $1 AND project_id = $2`,
      [depId, projectId],
    );
    const recalc = await recalculateProjectSchedule(tx, projectId);
    return c.json({ ok: true, recalc });
  });

  app.post('/:projectId/schedule/baselines', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = typeof body.name === 'string' ? body.name : 'Approved Baseline';
    const res = await freezeScheduleBaseline(txOf(c), tenantOf(c), c.req.param('projectId'), name);
    return c.json(res, 201);
  });

  app.post('/:projectId/schedule/recalculate', async (c) => {
    const res = await recalculateProjectSchedule(txOf(c), c.req.param('projectId'));
    return c.json(res);
  });

  app.get('/:projectId/schedule/calendar', async (c) => {
    const cal = await getProjectCalendar(txOf(c), c.req.param('projectId'));
    return c.json(cal);
  });

  app.put('/:projectId/schedule/calendar', async (c) => {
    const body = await c.req.json();
    const cal = await upsertProjectCalendar(txOf(c), tenantOf(c), c.req.param('projectId'), body);
    const recalc = await recalculateProjectSchedule(txOf(c), c.req.param('projectId'));
    return c.json({ calendar: cal, recalc });
  });

  app.post('/:projectId/schedule/wizard', async (c) => {
    const body = await c.req.json();
    const res = await generateProposedSchedule(txOf(c), tenantOf(c), c.req.param('projectId'), body);
    return c.json(res, 201);
  });

  app.get('/:projectId/schedule/resources', async (c) => {
    const res = await checkEmployeeResourceConflicts(txOf(c), c.req.param('projectId'));
    return c.json(res);
  });

  app.get('/:projectId/schedule/activities/:activityId/readiness', async (c) => {
    const res = await evaluateActivityReadiness(txOf(c), c.req.param('activityId'));
    if (!res) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(res);
  });

  return app;
}
