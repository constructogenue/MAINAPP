import { paise, ratio, mulRatio, roundToPaise, shareBasisPoints, toRupeeString } from '@cog/money';
import type { TxLike } from './boq-writes.js';
import { workingDaysBetween } from '../domain/cpm.js';

export type HealthStatus = 'on_track' | 'at_risk' | 'delayed' | 'ahead' | 'not_started';

export async function getCommandCentreOverview(tx: TxLike, scope: readonly string[] | null = null) {
  const scopeParam = scope === null ? null : [...scope];
  const projects = await tx.query<{
    id: string;
    code: string;
    name: string;
    state: string;
  }>(
    `SELECT id, code, name, state
       FROM projects.projects
      WHERE state NOT IN ('closed', 'cancelled')
        AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
      ORDER BY code ASC`,
    [scopeParam],
  );

  const activities = await tx.query<{
    id: string;
    project_id: string;
    project_code: string;
    project_name: string;
    activity_code: string;
    name: string;
    department_name: string;
    primary_employee_id: string | null;
    employee_name: string;
    planned_start: string;
    planned_finish: string;
    forecast_finish: string;
    planned_progress_bp: number;
    actual_progress_bp: number;
    weightage_bp: number;
    is_critical: boolean;
    is_milestone: boolean;
    delay_days: number;
    delay_reason_type: string;
    delay_reason: string;
    blocker_department: string;
    status: string;
    purchase_order_id: string | null;
    expected_delivery_date: string | null;
  }>(
    `SELECT a.id, a.project_id, p.code AS project_code, p.name AS project_name,
            a.activity_code, a.name, a.department_name, a.primary_employee_id,
            COALESCE(e.full_name, 'Unassigned') AS employee_name,
            a.planned_start::text, a.planned_finish::text, a.forecast_finish::text,
            a.planned_progress_bp, a.actual_progress_bp, a.weightage_bp,
            a.is_critical, a.is_milestone, a.delay_days,
            a.delay_reason_type, a.delay_reason, a.blocker_department, a.status,
            a.purchase_order_id, a.expected_delivery_date::text
       FROM projects.schedule_activities a
       JOIN projects.projects p ON p.tenant_id = a.tenant_id AND p.id = a.project_id
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE p.state NOT IN ('closed', 'cancelled')
        AND ($1::uuid[] IS NULL OR p.id = ANY($1::uuid[]))
      ORDER BY a.delay_days DESC, a.is_critical DESC, a.planned_finish ASC`,
    [scopeParam],
  );

  const pendingDprRows = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM siteops.dpr_submissions WHERE status = 'submitted'`,
  );
  const recoveryRows = await tx.query<{
    activity_id: string;
    committed_finish_date: string;
    status: string;
  }>(
    `SELECT DISTINCT ON (activity_id) activity_id, committed_finish_date::text, status
       FROM siteops.delay_recovery_plans
      ORDER BY activity_id, created_at DESC`,
  );
  const recoveryByAct = new Map(recoveryRows.map((r) => [r.activity_id, r]));

  const today = new Date().toISOString().slice(0, 10);
  const projectHealth: Array<{
    projectId: string;
    code: string;
    name: string;
    health: HealthStatus;
    weightedPlannedPct: number;
    weightedActualPct: number;
    spi: number | null;
    forecastHandover: string | null;
    delayedCount: number;
    criticalDelayedCount: number;
  }> = [];

  for (const p of projects) {
    const acts = activities.filter((a) => a.project_id === p.id);
    if (acts.length === 0) {
      projectHealth.push({
        projectId: p.id,
        code: p.code,
        name: p.name,
        health: 'not_started',
        weightedPlannedPct: 0,
        weightedActualPct: 0,
        spi: null,
        forecastHandover: null,
        delayedCount: 0,
        criticalDelayedCount: 0,
      });
      continue;
    }

    let totalW = 0;
    let planSum = 0;
    let actSum = 0;
    let maxForecast = acts[0]!.forecast_finish;
    let delayedCount = 0;
    let criticalDelayedCount = 0;
    let maxDelay = 0;

    for (const a of acts) {
      const w = Math.max(1, a.weightage_bp);
      totalW += w;
      planSum += a.planned_progress_bp * w;
      actSum += a.actual_progress_bp * w;
      if (a.forecast_finish > maxForecast) maxForecast = a.forecast_finish;
      if (a.delay_days > 0) {
        delayedCount++;
        if (a.is_critical) criticalDelayedCount++;
        if (a.delay_days > maxDelay) maxDelay = a.delay_days;
      }
    }

    const denom10k = mulRatio(paise(BigInt(Math.round(totalW))), ratio(10000n, 1n), roundToPaise);
    const planBp = totalW > 0 ? shareBasisPoints(paise(BigInt(Math.round(planSum))), denom10k) : 0;
    const actBp = totalW > 0 ? shareBasisPoints(paise(BigInt(Math.round(actSum))), denom10k) : 0;
    const weightedPlannedPct = Number(toRupeeString(paise(BigInt(planBp))));
    const weightedActualPct = Number(toRupeeString(paise(BigInt(actBp))));
    const spi =
      planBp > 0
        ? Number(toRupeeString(roundToPaise(BigInt(shareBasisPoints(paise(BigInt(actBp)), paise(BigInt(planBp)))), 100n)))
        : null;

    let health: HealthStatus = 'on_track';
    if (weightedActualPct === 0 && weightedPlannedPct === 0) health = 'not_started';
    else if (criticalDelayedCount > 0 || maxDelay > 5) health = 'delayed';
    else if (delayedCount > 0 || (spi !== null && spi < 0.9)) health = 'at_risk';
    else if (spi !== null && spi > 1.05) health = 'ahead';

    projectHealth.push({
      projectId: p.id,
      code: p.code,
      name: p.name,
      health,
      weightedPlannedPct,
      weightedActualPct,
      spi,
      forecastHandover: maxForecast,
      delayedCount,
      criticalDelayedCount,
    });
  }

  const delayedAccountability = activities
    .filter((a) => a.delay_days > 0 || (a.planned_finish < today && a.actual_progress_bp < 10000))
    .map((a) => {
      const rec = recoveryByAct.get(a.id);
      return {
        activityId: a.id,
        projectId: a.project_id,
        projectCode: a.project_code,
        projectName: a.project_name,
        activityCode: a.activity_code,
        activityName: a.name,
        plannedFinish: a.planned_finish,
        forecastFinish: a.forecast_finish,
        delayDays: a.delay_days,
        plannedProgressPct: Math.round(a.planned_progress_bp / 100),
        actualProgressPct: Math.round(a.actual_progress_bp / 100),
        variancePp: Math.round((a.actual_progress_bp - a.planned_progress_bp) / 100),
        responsibleEmployeeId: a.primary_employee_id,
        responsibleEmployee: a.employee_name,
        department: a.department_name,
        blockerOwner: a.blocker_department || a.department_name || 'Operations',
        delayReasonType: a.delay_reason_type || 'execution',
        delayReason: a.delay_reason || '',
        recoveryCommitment: rec?.committed_finish_date ?? null,
        escalationStatus: a.delay_days > 5 ? 'Management Escalated' : a.delay_days > 2 ? 'Dept Head Escalated' : 'Monitoring',
      };
    });

  const procurementBlockers = activities
    .filter((a) => a.expected_delivery_date && a.expected_delivery_date > a.planned_start && a.actual_progress_bp < 10000)
    .map((a) => ({
      activityId: a.id,
      projectCode: a.project_code,
      activityName: a.name,
      plannedStart: a.planned_start,
      expectedDeliveryDate: a.expected_delivery_date,
      purchaseOrderId: a.purchase_order_id,
    }));

  const upcomingMilestones = activities
    .filter((a) => a.is_milestone && a.actual_progress_bp < 10000)
    .slice(0, 12)
    .map((a) => ({
      activityId: a.id,
      projectCode: a.project_code,
      name: a.name,
      plannedFinish: a.planned_finish,
      forecastFinish: a.forecast_finish,
      isCritical: a.is_critical,
    }));

  const deptMap = new Map<string, { department: string; total: number; delayed: number; progressSum: number }>();
  const empMap = new Map<string, { employeeId: string; employeeName: string; total: number; delayed: number; progressSum: number }>();
  for (const a of activities) {
    const dept = a.department_name || 'General';
    const d = deptMap.get(dept) ?? { department: dept, total: 0, delayed: 0, progressSum: 0 };
    d.total++;
    if (a.delay_days > 0) d.delayed++;
    d.progressSum += a.actual_progress_bp / 100;
    deptMap.set(dept, d);

    if (a.primary_employee_id) {
      const e = empMap.get(a.primary_employee_id) ?? {
        employeeId: a.primary_employee_id,
        employeeName: a.employee_name,
        total: 0,
        delayed: 0,
        progressSum: 0,
      };
      e.total++;
      if (a.delay_days > 0) e.delayed++;
      e.progressSum += a.actual_progress_bp / 100;
      empMap.set(a.primary_employee_id, e);
    }
  }

  return {
    summary: {
      totalActiveProjects: projects.length,
      onSchedule: projectHealth.filter((p) => p.health === 'on_track').length,
      delayed: projectHealth.filter((p) => p.health === 'delayed').length,
      atRisk: projectHealth.filter((p) => p.health === 'at_risk').length,
      ahead: projectHealth.filter((p) => p.health === 'ahead').length,
      notStarted: projectHealth.filter((p) => p.health === 'not_started').length,
      criticalOverdueCount: activities.filter((a) => a.is_critical && a.delay_days > 0).length,
      pendingDprApprovals: pendingDprRows[0]?.cnt ?? 0,
      procurementBlockerCount: procurementBlockers.length,
    },
    projectHealth,
    delayedAccountability,
    procurementBlockers,
    upcomingMilestones,
    departmentPerformance: Array.from(deptMap.values()).map((d) => ({
      department: d.department,
      totalActivities: d.total,
      delayedActivities: d.delayed,
      avgProgressPct: Math.round(shareBasisPoints(paise(BigInt(Math.round(d.progressSum))), mulRatio(paise(BigInt(Math.max(1, d.total))), ratio(100n, 1n), roundToPaise))),
    })),
    employeeWorkload: Array.from(empMap.values()).map((e) => ({
      employeeId: e.employeeId,
      employeeName: e.employeeName,
      assignedActivities: e.total,
      delayedActivities: e.delayed,
      avgProgressPct: Math.round(shareBasisPoints(paise(BigInt(Math.round(e.progressSum))), mulRatio(paise(BigInt(Math.max(1, e.total))), ratio(100n, 1n), roundToPaise))),
    })),
  };
}

export async function generateProjectReport(
  tx: TxLike,
  input: {
    projectId: string;
    reportType: 'dpr' | 'wpr' | 'mpr' | 'executive_summary';
    audience: 'internal' | 'client';
    fromDate: string;
    toDate: string;
  },
) {
  const projRows = await tx.query<{ code: string; name: string; state: string }>(
    `SELECT code, name, state FROM projects.projects WHERE id = $1`,
    [input.projectId],
  );
  const project = projRows[0] ?? { code: '', name: '', state: '' };

  const activities = await tx.query<{
    id: string;
    activity_code: string;
    name: string;
    department_name: string;
    employee_name: string;
    planned_start: string;
    planned_finish: string;
    planned_duration_days: number;
    forecast_finish: string;
    planned_qty_micros: string;
    hist_approved_micros: string;
    period_approved_micros: string;
    actual_progress_bp: number;
    weightage_bp: number;
    delay_days: number;
    delay_reason: string;
    status: string;
  }>(
    `SELECT a.id, a.activity_code, a.name, a.department_name,
            COALESCE(e.full_name, 'Unassigned') AS employee_name,
            a.planned_start::text, a.planned_finish::text, a.planned_duration_days, a.forecast_finish::text,
            a.planned_qty_micros::text,
            COALESCE((
              SELECT SUM(de.actual_daily_micros)
                FROM siteops.dpr_entries de
                JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
               WHERE de.activity_id = a.id AND ds.status = 'approved' AND ds.reporting_date <= $3::date
            ), 0)::text AS hist_approved_micros,
            COALESCE((
              SELECT SUM(de.actual_daily_micros)
                FROM siteops.dpr_entries de
                JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
               WHERE de.activity_id = a.id AND ds.status = 'approved' AND ds.reporting_date BETWEEN $2::date AND $3::date
            ), 0)::text AS period_approved_micros,
            a.actual_progress_bp, a.weightage_bp,
            a.delay_days, a.delay_reason, a.status
       FROM projects.schedule_activities a
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE a.project_id = $1
      ORDER BY a.planned_start ASC, a.activity_code ASC`,
    [input.projectId, input.fromDate, input.toDate],
  );

  const manpowerRows = await tx.query<{ total_manpower: number; dpr_days: number }>(
    `SELECT COALESCE(SUM(de.manpower_count), 0)::int AS total_manpower,
            COUNT(DISTINCT ds.reporting_date)::int AS dpr_days
       FROM siteops.dpr_submissions ds
       JOIN siteops.dpr_entries de ON de.tenant_id = ds.tenant_id AND de.submission_id = ds.id
      WHERE ds.project_id = $1
        AND ds.reporting_date BETWEEN $2::date AND $3::date
        AND ds.status = 'approved'`,
    [input.projectId, input.fromDate, input.toDate],
  );

  // Historical planned & actual progress as of input.toDate (immune to later DPR approvals)
  const planVsActual = activities.map((a) => {
    let histPlannedBp = 0;
    if (input.toDate >= a.planned_finish) histPlannedBp = 10000;
    else if (input.toDate > a.planned_start) {
      const totalD = Math.max(1, a.planned_duration_days);
      const elapsedD = workingDaysBetween(a.planned_start, input.toDate) + 1;
      histPlannedBp = Math.min(10000, shareBasisPoints(paise(BigInt(elapsedD)), paise(BigInt(totalD))));
    }

    const plannedQty = BigInt(a.planned_qty_micros || '0');
    const histQty = BigInt(a.hist_approved_micros || '0');
    const periodQty = BigInt(a.period_approved_micros || '0');
    const histActualBp = plannedQty > 0n
      ? Math.min(10000, shareBasisPoints(paise(histQty), paise(plannedQty)))
      : a.actual_progress_bp;

    const plannedPct = Math.round(histPlannedBp / 100);
    const actualPct = Math.round(histActualBp / 100);
    const variancePp = actualPct - plannedPct;
    const labelStatus =
      histActualBp >= 10000
        ? 'Completed'
        : variancePp < 0 && input.toDate > a.planned_finish
          ? 'Delayed'
          : variancePp > 0
            ? 'Ahead'
            : 'On Track';
    const baseRow = {
      activityCode: a.activity_code,
      activity: a.name,
      plannedProgressPct: plannedPct,
      actualProgressPct: actualPct,
      periodQtyMicros: periodQty.toString(),
      cumulativeQtyMicros: histQty.toString(),
      variancePp,
      delayDays: a.delay_days,
      status: labelStatus,
    };
    // Client-facing version strips internal employee accountability & internal remarks
    if (input.audience === 'client') {
      return baseRow;
    }
    return {
      ...baseRow,
      responsibleEmployee: a.employee_name,
      department: a.department_name,
      internalDelayReason: a.delay_reason,
    };
  });

  const lookAhead = activities
    .filter((a) => a.actual_progress_bp < 10000 && a.planned_start >= input.fromDate)
    .slice(0, 10)
    .map((a) => ({
      activityCode: a.activity_code,
      activity: a.name,
      plannedStart: a.planned_start,
      plannedFinish: a.planned_finish,
    }));

  return {
    project,
    reportType: input.reportType,
    audience: input.audience,
    period: { fromDate: input.fromDate, toDate: input.toDate },
    manpowerTotal: manpowerRows[0]?.total_manpower ?? 0,
    approvedDprDays: manpowerRows[0]?.dpr_days ?? 0,
    planVsActual,
    lookAhead,
  };
}
