import { randomUUID } from 'node:crypto';
import { paise, shareBasisPoints } from '@cog/money';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './boq-writes.js';
import { addWorkingDays, computeCpm, workingDaysBetween, type DepType } from '../domain/cpm.js';

export const COMMERCIAL_INTERIOR_TEMPLATE: readonly {
  code: string;
  name: string;
  department: string;
  durationDays: number;
  uom: string;
  weightageBp: number;
  isMilestone?: boolean;
  predCode?: string;
  depType?: DepType;
  lagDays?: number;
}[] = [
  { code: 'INT-01', name: 'Site mobilisation', department: 'Site Operations', durationDays: 3, uom: 'ls', weightageBp: 200 },
  { code: 'INT-02', name: 'Site survey and measurements', department: 'Engineering', durationDays: 3, uom: 'sqft', weightageBp: 200, predCode: 'INT-01', depType: 'FS' },
  { code: 'INT-03', name: 'Design development', department: 'Design', durationDays: 7, uom: 'ls', weightageBp: 500, predCode: 'INT-02', depType: 'FS' },
  { code: 'INT-04', name: 'Drawing approvals', department: 'Design', durationDays: 5, uom: 'ls', weightageBp: 300, isMilestone: true, predCode: 'INT-03', depType: 'FS' },
  { code: 'INT-05', name: 'Material approvals', department: 'Procurement', durationDays: 5, uom: 'ls', weightageBp: 300, predCode: 'INT-03', depType: 'SS', lagDays: 3 },
  { code: 'INT-06', name: 'Procurement', department: 'Procurement', durationDays: 10, uom: 'ls', weightageBp: 600, predCode: 'INT-05', depType: 'FS' },
  { code: 'INT-07', name: 'Civil work', department: 'Site Operations', durationDays: 10, uom: 'sqft', weightageBp: 700, predCode: 'INT-04', depType: 'FS' },
  { code: 'INT-08', name: 'Gypsum partition', department: 'Site Operations', durationDays: 10, uom: 'sqft', weightageBp: 800, predCode: 'INT-07', depType: 'SS', lagDays: 4 },
  { code: 'INT-09', name: 'HVAC', department: 'MEP', durationDays: 12, uom: 'tr', weightageBp: 800, predCode: 'INT-04', depType: 'FS' },
  { code: 'INT-10', name: 'Firefighting', department: 'MEP', durationDays: 8, uom: 'nos', weightageBp: 500, predCode: 'INT-09', depType: 'SS', lagDays: 3 },
  { code: 'INT-11', name: 'Electrical work', department: 'MEP', durationDays: 12, uom: 'pts', weightageBp: 800, predCode: 'INT-08', depType: 'SS', lagDays: 2 },
  { code: 'INT-12', name: 'Plumbing', department: 'MEP', durationDays: 7, uom: 'pts', weightageBp: 400, predCode: 'INT-07', depType: 'SS', lagDays: 3 },
  { code: 'INT-13', name: 'False ceiling', department: 'Site Operations', durationDays: 10, uom: 'sqft', weightageBp: 700, predCode: 'INT-09', depType: 'FS' },
  { code: 'INT-14', name: 'Carpentry and joinery', department: 'Joinery', durationDays: 12, uom: 'sqft', weightageBp: 800, predCode: 'INT-08', depType: 'FS' },
  { code: 'INT-15', name: 'Flooring', department: 'Site Operations', durationDays: 8, uom: 'sqft', weightageBp: 600, predCode: 'INT-13', depType: 'FS' },
  { code: 'INT-16', name: 'Glass installation', department: 'Site Operations', durationDays: 6, uom: 'sqft', weightageBp: 500, predCode: 'INT-15', depType: 'FS' },
  { code: 'INT-17', name: 'Painting', department: 'Site Operations', durationDays: 7, uom: 'sqft', weightageBp: 400, predCode: 'INT-14', depType: 'FS' },
  { code: 'INT-18', name: 'Furniture installation', department: 'Procurement', durationDays: 6, uom: 'nos', weightageBp: 500, predCode: 'INT-17', depType: 'FS' },
  { code: 'INT-19', name: 'Testing and commissioning', department: 'MEP', durationDays: 4, uom: 'ls', weightageBp: 300, predCode: 'INT-18', depType: 'FS' },
  { code: 'INT-20', name: 'Snag rectification', department: 'Quality', durationDays: 4, uom: 'ls', weightageBp: 200, predCode: 'INT-19', depType: 'FS' },
  { code: 'INT-21', name: 'Final handover', department: 'Management', durationDays: 1, uom: 'ls', weightageBp: 200, isMilestone: true, predCode: 'INT-20', depType: 'FS' },
];

export async function listWbsNodes(tx: TxLike, projectId: string) {
  return tx.query(
    `SELECT id, parent_id AS "parentId", node_type AS "nodeType", code, name,
            floor_label AS "floorLabel", zone_label AS "zoneLabel", sort_order AS "sortOrder"
       FROM projects.wbs_nodes
      WHERE project_id = $1
      ORDER BY sort_order ASC, code ASC`,
    [projectId],
  );
}

export async function createWbsNode(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  input: { parentId?: string | null; nodeType: string; code: string; name: string; floorLabel?: string; zoneLabel?: string; sortOrder?: number },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO projects.wbs_nodes (tenant_id, id, project_id, parent_id, node_type, code, name, floor_label, zone_label, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, parent_id AS "parentId", node_type AS "nodeType", code, name`,
    [ctx.tenantId, id, projectId, input.parentId ?? null, input.nodeType, input.code.trim(), input.name.trim(), input.floorLabel ?? '', input.zoneLabel ?? '', input.sortOrder ?? 0],
  );
  return rows[0];
}

export async function applyScheduleTemplate(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  startDateIso: string,
) {
  const existing = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM projects.schedule_activities WHERE project_id = $1`,
    [projectId],
  );
  if ((existing[0]?.cnt ?? 0) > 0) return { created: 0 };

  const codeToId = new Map<string, string>();
  const codeToDates = new Map<string, { start: string; finish: string }>();

  for (const item of COMMERCIAL_INTERIOR_TEMPLATE) {
    const id = randomUUID();
    codeToId.set(item.code, id);
    let pStart = startDateIso;
    if (item.predCode && codeToDates.has(item.predCode)) {
      const pred = codeToDates.get(item.predCode)!;
      const base = item.depType === 'SS' ? pred.start : pred.finish;
      const offset = (item.depType === 'SS' ? 0 : 1) + (item.lagDays ?? 0);
      pStart = addWorkingDays(base, Math.max(0, offset));
    }
    const pFinish = addWorkingDays(pStart, Math.max(0, item.durationDays - 1));
    codeToDates.set(item.code, { start: pStart, finish: pFinish });

    await tx.query(
      `INSERT INTO projects.schedule_activities
         (tenant_id, id, project_id, activity_code, name, is_milestone, department_name,
          planned_start, planned_finish, planned_duration_days, forecast_start, forecast_finish,
          uom, weightage_bp, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $8, $9, $11, $12, 'not_started')`,
      [ctx.tenantId, id, projectId, item.code, item.name, Boolean(item.isMilestone), item.department, pStart, pFinish, item.durationDays, item.uom, item.weightageBp],
    );
  }

  for (const item of COMMERCIAL_INTERIOR_TEMPLATE) {
    if (!item.predCode) continue;
    const predId = codeToId.get(item.predCode);
    const succId = codeToId.get(item.code);
    if (!predId || !succId) continue;
    await tx.query(
      `INSERT INTO projects.activity_dependencies (tenant_id, id, project_id, predecessor_id, successor_id, dep_type, lag_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [ctx.tenantId, randomUUID(), projectId, predId, succId, item.depType ?? 'FS', item.lagDays ?? 0],
    );
  }

  await recalculateProjectSchedule(tx, projectId);
  return { created: COMMERCIAL_INTERIOR_TEMPLATE.length };
}

export async function listScheduleActivities(tx: TxLike, projectId: string) {
  const activities = await tx.query(
    `SELECT a.id, a.project_id AS "projectId", a.wbs_node_id AS "wbsNodeId",
            a.activity_code AS "activityCode", a.name, a.is_milestone AS "isMilestone",
            a.floor_location AS "floorLocation", a.department_name AS "departmentName",
            a.primary_employee_id AS "primaryEmployeeId",
            COALESCE(e.full_name, '') AS "primaryEmployeeName",
            a.reporting_manager_id AS "reportingManagerId",
            a.vendor_id AS "vendorId", a.boq_item_id AS "boqItemId", a.purchase_order_id AS "purchaseOrderId",
            a.expected_delivery_date::text AS "expectedDeliveryDate",
            a.baseline_start::text AS "baselineStart", a.baseline_finish::text AS "baselineFinish",
            a.planned_start::text AS "plannedStart", a.planned_finish::text AS "plannedFinish",
            a.planned_duration_days AS "plannedDurationDays",
            a.actual_start::text AS "actualStart", a.actual_finish::text AS "actualFinish",
            a.forecast_start::text AS "forecastStart", a.forecast_finish::text AS "forecastFinish",
            a.planned_qty_micros::text AS "plannedQtyMicros",
            a.completed_qty_micros::text AS "completedQtyMicros",
            a.provisional_qty_micros::text AS "provisionalQtyMicros",
            a.uom, a.planned_progress_bp AS "plannedProgressBp", a.actual_progress_bp AS "actualProgressBp",
            a.weightage_bp AS "weightageBp", a.priority, a.status,
            a.is_critical AS "isCritical", a.total_float_days AS "totalFloatDays",
            a.delay_days AS "delayDays", a.delay_reason_type AS "delayReasonType",
            a.delay_reason AS "delayReason", a.blocker_department AS "blockerDepartment"
       FROM projects.schedule_activities a
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE a.project_id = $1
      ORDER BY a.planned_start ASC, a.activity_code ASC`,
    [projectId],
  );
  const dependencies = await tx.query(
    `SELECT id, predecessor_id AS "predecessorId", successor_id AS "successorId",
            dep_type AS "depType", lag_days AS "lagDays"
       FROM projects.activity_dependencies
      WHERE project_id = $1`,
    [projectId],
  );
  return { activities, dependencies };
}

export async function createScheduleActivity(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  input: {
    activityCode: string;
    name: string;
    wbsNodeId?: string | null;
    floorLocation?: string;
    departmentName?: string;
    primaryEmployeeId?: string | null;
    reportingManagerId?: string | null;
    vendorId?: string | null;
    boqItemId?: string | null;
    purchaseOrderId?: string | null;
    plannedStart: string;
    plannedFinish: string;
    plannedQtyMicros?: string;
    uom?: string;
    weightageBp?: number;
    priority?: string;
    isMilestone?: boolean;
  },
) {
  const id = randomUUID();
  const dur = Math.max(1, workingDaysBetween(input.plannedStart, input.plannedFinish) + 1);
  await tx.query(
    `INSERT INTO projects.schedule_activities
       (tenant_id, id, project_id, wbs_node_id, activity_code, name, is_milestone, floor_location, department_name,
        primary_employee_id, reporting_manager_id, vendor_id, boq_item_id, purchase_order_id,
        planned_start, planned_finish, planned_duration_days, forecast_start, forecast_finish,
        planned_qty_micros, uom, weightage_bp, priority)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$15,$16,$18,$19,$20,$21)`,
    [
      ctx.tenantId, id, projectId, input.wbsNodeId ?? null, input.activityCode.trim(), input.name.trim(),
      Boolean(input.isMilestone), input.floorLocation ?? '', input.departmentName ?? '',
      input.primaryEmployeeId ?? null, input.reportingManagerId ?? null, input.vendorId ?? null,
      input.boqItemId ?? null, input.purchaseOrderId ?? null,
      input.plannedStart, input.plannedFinish, dur, input.plannedQtyMicros ?? '0',
      input.uom ?? 'ls', input.weightageBp ?? 100, input.priority ?? 'medium',
    ],
  );
  await recalculateProjectSchedule(tx, projectId);
  return id;
}

export async function freezeScheduleBaseline(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  name: string,
) {
  const { activities } = await listScheduleActivities(tx, projectId);
  const countRows = await tx.query<{ maxNo: number }>(
    `SELECT COALESCE(MAX(baseline_no), 0)::int AS "maxNo" FROM projects.schedule_baselines WHERE project_id = $1`,
    [projectId],
  );
  const nextNo = (countRows[0]?.maxNo ?? 0) + 1;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO projects.schedule_baselines (tenant_id, id, project_id, baseline_no, name, approved_by, snapshot_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [ctx.tenantId, id, projectId, nextNo, name.trim() || `Baseline ${nextNo}`, ctx.principal.id, JSON.stringify(activities)],
  );
  // Stamp baseline dates ONLY where not already frozen (immutable original baseline rule)
  await tx.query(
    `UPDATE projects.schedule_activities
        SET baseline_start = COALESCE(baseline_start, planned_start),
            baseline_finish = COALESCE(baseline_finish, planned_finish)
      WHERE project_id = $1`,
    [projectId],
  );
  return { id, baselineNo: nextNo };
}

export async function recalculateProjectSchedule(tx: TxLike, projectId: string) {
  const rows = await tx.query<{
    id: string;
    planned_start: string;
    planned_finish: string;
    planned_duration_days: number;
    actual_progress_bp: number;
    planned_progress_bp: number;
    weightage_bp: number;
    status: string;
  }>(
    `SELECT id, planned_start::text, planned_finish::text, planned_duration_days,
            actual_progress_bp, planned_progress_bp, weightage_bp, status
       FROM projects.schedule_activities
      WHERE project_id = $1
      ORDER BY planned_start ASC`,
    [projectId],
  );
  if (rows.length === 0) return { weightedPlannedPct: 0, weightedActualPct: 0, spi: null };

  const deps = await tx.query<{
    predecessor_id: string;
    successor_id: string;
    dep_type: DepType;
    lag_days: number;
  }>(
    `SELECT predecessor_id, successor_id, dep_type, lag_days
       FROM projects.activity_dependencies
      WHERE project_id = $1`,
    [projectId],
  );

  const origin = rows[0]!.planned_start;
  const todayIso = new Date().toISOString().slice(0, 10);

  const cpm = computeCpm(
    origin,
    rows.map((r) => {
      // Planned progress based on elapsed working days up to today
      let plannedBp = 0;
      if (todayIso >= r.planned_finish) plannedBp = 10000;
      else if (todayIso > r.planned_start) {
        const totalD = Math.max(1, r.planned_duration_days);
        const elapsedD = workingDaysBetween(r.planned_start, todayIso) + 1;
        plannedBp = Math.min(10000, shareBasisPoints(paise(BigInt(elapsedD)), paise(BigInt(totalD))));
      }
      return {
        id: r.id,
        plannedStart: r.planned_start,
        plannedFinish: r.planned_finish,
        durationDays: r.planned_duration_days,
        actualProgressBp: r.actual_progress_bp,
        plannedProgressBp: plannedBp,
        weightageBp: r.weightage_bp,
        status: r.status,
      };
    }),
    deps.map((d) => ({
      predecessorId: d.predecessor_id,
      successorId: d.successor_id,
      type: d.dep_type,
      lagDays: d.lag_days,
    })),
    new Set(),
    todayIso,
  );

  for (const r of rows) {
    const out = cpm.items.get(r.id);
    if (!out) continue;
    const delayDays = out.forecastFinish > r.planned_finish
      ? workingDaysBetween(r.planned_finish, out.forecastFinish)
      : 0;
    let nextStatus = r.status;
    if (r.actual_progress_bp >= 10000) nextStatus = 'completed';
    else if (delayDays > 0 || (todayIso > r.planned_finish && r.actual_progress_bp < 10000)) nextStatus = 'delayed';
    else if (r.actual_progress_bp > 0) nextStatus = 'in_progress';

    await tx.query(
      `UPDATE projects.schedule_activities
          SET forecast_start = $2,
              forecast_finish = $3,
              is_critical = $4,
              total_float_days = $5,
              delay_days = $6,
              status = $7
        WHERE id = $1`,
      [r.id, out.forecastStart, out.forecastFinish, out.isCritical, out.totalFloatDays, delayDays, nextStatus],
    );
  }

  return {
    weightedPlannedPct: cpm.weightedPlannedPct,
    weightedActualPct: cpm.weightedActualPct,
    spi: cpm.spi,
  };
}
