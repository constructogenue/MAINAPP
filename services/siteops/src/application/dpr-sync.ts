import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';

export interface TxLike {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export type ScheduleSyncHook = (tx: TxLike, projectId: string) => Promise<unknown>;

export async function getMyTasks(
  tx: TxLike,
  input: { employeeId?: string; principalId?: string; date?: string },
) {
  const today = input.date || new Date().toISOString().slice(0, 10);
  let resolvedEmployeeId = input.employeeId ?? null;
  if (!resolvedEmployeeId && input.principalId) {
    const emp = await tx.query<{ id: string }>(
      `SELECT id FROM hrms.employees WHERE principal_id = $1 LIMIT 1`,
      [input.principalId],
    );
    resolvedEmployeeId = emp[0]?.id ?? null;
  }

  const rows = await tx.query<{
    id: string;
    projectId: string;
    projectCode: string;
    projectName: string;
    activityCode: string;
    name: string;
    floorLocation: string;
    departmentName: string;
    primaryEmployeeId: string | null;
    primaryEmployeeName: string;
    plannedStart: string;
    plannedFinish: string;
    forecastFinish: string;
    plannedQtyMicros: string;
    completedQtyMicros: string;
    provisionalQtyMicros: string;
    uom: string;
    plannedProgressBp: number;
    actualProgressBp: number;
    isCritical: boolean;
    delayDays: number;
    delayReasonType: string;
    delayReason: string;
    blockerDepartment: string;
    status: string;
    dprSubmittedToday: boolean;
  }>(
    `SELECT a.id, a.project_id AS "projectId", p.code AS "projectCode", p.name AS "projectName",
            a.activity_code AS "activityCode", a.name, a.floor_location AS "floorLocation",
            a.department_name AS "departmentName", a.primary_employee_id AS "primaryEmployeeId",
            COALESCE(e.full_name, '') AS "primaryEmployeeName",
            a.planned_start::text AS "plannedStart", a.planned_finish::text AS "plannedFinish",
            a.forecast_finish::text AS "forecastFinish",
            a.planned_qty_micros::text AS "plannedQtyMicros",
            a.completed_qty_micros::text AS "completedQtyMicros",
            a.provisional_qty_micros::text AS "provisionalQtyMicros",
            a.uom, a.planned_progress_bp AS "plannedProgressBp", a.actual_progress_bp AS "actualProgressBp",
            a.is_critical AS "isCritical", a.delay_days AS "delayDays",
            a.delay_reason_type AS "delayReasonType", a.delay_reason AS "delayReason",
            a.blocker_department AS "blockerDepartment", a.status,
            EXISTS (
              SELECT 1 FROM siteops.dpr_entries de
              JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
              WHERE de.activity_id = a.id AND ds.reporting_date = $2::date AND ds.status IN ('submitted', 'approved')
            ) AS "dprSubmittedToday"
       FROM projects.schedule_activities a
       JOIN projects.projects p ON p.tenant_id = a.tenant_id AND p.id = a.project_id
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE ($1::uuid IS NULL OR a.primary_employee_id = $1::uuid)
        AND a.status <> 'completed'
      ORDER BY a.is_critical DESC, a.planned_finish ASC, a.activity_code ASC`,
    [resolvedEmployeeId, today],
  );

  return {
    employeeId: resolvedEmployeeId,
    date: today,
    today: rows.filter((r) => r.plannedStart <= today && r.plannedFinish >= today),
    upcoming: rows.filter((r) => r.plannedStart > today),
    overdue: rows.filter((r) => r.plannedFinish < today && r.actualProgressBp < 10000),
    needsDpr: rows.filter((r) => r.plannedStart <= today && !r.dprSubmittedToday && r.actualProgressBp < 10000),
    blocked: rows.filter((r) => Boolean(r.blockerDepartment) || r.delayDays > 0),
    all: rows,
  };
}

export async function getDprSheetForDate(
  tx: TxLike,
  input: { projectId: string; reportingDate: string; employeeId?: string },
) {
  const activities = await tx.query<{
    id: string;
    activityCode: string;
    name: string;
    floorLocation: string;
    departmentName: string;
    primaryEmployeeId: string | null;
    primaryEmployeeName: string;
    plannedStart: string;
    plannedFinish: string;
    plannedDurationDays: number;
    plannedQtyMicros: string;
    completedQtyMicros: string;
    provisionalQtyMicros: string;
    uom: string;
    plannedProgressBp: number;
    actualProgressBp: number;
    status: string;
  }>(
    `SELECT a.id, a.activity_code AS "activityCode", a.name, a.floor_location AS "floorLocation",
            a.department_name AS "departmentName", a.primary_employee_id AS "primaryEmployeeId",
            COALESCE(e.full_name, '') AS "primaryEmployeeName",
            a.planned_start::text AS "plannedStart", a.planned_finish::text AS "plannedFinish",
            a.planned_duration_days AS "plannedDurationDays",
            a.planned_qty_micros::text AS "plannedQtyMicros",
            a.completed_qty_micros::text AS "completedQtyMicros",
            a.provisional_qty_micros::text AS "provisionalQtyMicros",
            a.uom, a.planned_progress_bp AS "plannedProgressBp", a.actual_progress_bp AS "actualProgressBp",
            a.status
       FROM projects.schedule_activities a
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE a.project_id = $1
        AND ($2::uuid IS NULL OR a.primary_employee_id = $2::uuid)
        AND a.actual_progress_bp < 10000
      ORDER BY a.planned_start ASC, a.activity_code ASC`,
    [input.projectId, input.employeeId ?? null],
  );

  const submissions = await tx.query(
    `SELECT s.id, s.project_id AS "projectId", s.reporting_date::text AS "reportingDate",
            s.employee_id AS "employeeId", COALESCE(e.full_name, '') AS "employeeName",
            s.status, s.rejection_reason AS "rejectionReason",
            s.next_day_plan AS "nextDayPlan", s.general_remarks AS "generalRemarks",
            s.submitted_at::text AS "submittedAt", s.reviewed_at::text AS "reviewedAt"
       FROM siteops.dpr_submissions s
       LEFT JOIN hrms.employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
      WHERE s.project_id = $1 AND s.reporting_date = $2::date
      ORDER BY s.created_at DESC`,
    [input.projectId, input.reportingDate],
  );

  return { activities, submissions };
}

export async function listDprSubmissions(
  tx: TxLike,
  filter: { projectId?: string; status?: string },
) {
  const subs = await tx.query<{
    id: string;
    projectId: string;
    projectCode: string;
    projectName: string;
    reportingDate: string;
    employeeId: string;
    employeeName: string;
    status: string;
    rejectionReason: string;
    nextDayPlan: string;
    generalRemarks: string;
    submittedAt: string | null;
    reviewedAt: string | null;
  }>(
    `SELECT s.id, s.project_id AS "projectId", p.code AS "projectCode", p.name AS "projectName",
            s.reporting_date::text AS "reportingDate", s.employee_id AS "employeeId",
            COALESCE(e.full_name, '') AS "employeeName", s.status,
            s.rejection_reason AS "rejectionReason", s.next_day_plan AS "nextDayPlan",
            s.general_remarks AS "generalRemarks",
            s.submitted_at::text AS "submittedAt", s.reviewed_at::text AS "reviewedAt"
       FROM siteops.dpr_submissions s
       JOIN projects.projects p ON p.tenant_id = s.tenant_id AND p.id = s.project_id
       LEFT JOIN hrms.employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
      WHERE ($1::uuid IS NULL OR s.project_id = $1::uuid)
        AND ($2::text IS NULL OR s.status = $2::text)
      ORDER BY s.reporting_date DESC, s.created_at DESC
      LIMIT 100`,
    [filter.projectId ?? null, filter.status ?? null],
  );

  if (subs.length === 0) return [];
  const subIds = subs.map((s) => s.id);
  const entries = await tx.query<{
    id: string;
    submissionId: string;
    activityId: string | null;
    activityName: string;
    isUnplanned: boolean;
    unplannedTitle: string;
    floorLocation: string;
    vendorName: string;
    plannedDailyMicros: string;
    actualDailyMicros: string;
    prevCumMicros: string;
    currCumMicros: string;
    manpowerCount: number;
    workPerformed: string;
    materialStatus: string;
    constraintsText: string;
    delayReasonType: string;
    delayReason: string;
    blockerDepartment: string;
    remarks: string;
  }>(
    `SELECT d.id, d.submission_id AS "submissionId", d.activity_id AS "activityId",
            COALESCE(a.name, d.unplanned_title) AS "activityName",
            d.is_unplanned AS "isUnplanned", d.unplanned_title AS "unplannedTitle",
            d.floor_location AS "floorLocation", d.vendor_name AS "vendorName",
            d.planned_daily_micros::text AS "plannedDailyMicros",
            d.actual_daily_micros::text AS "actualDailyMicros",
            d.prev_cum_micros::text AS "prevCumMicros",
            d.curr_cum_micros::text AS "currCumMicros",
            d.manpower_count AS "manpowerCount", d.work_performed AS "workPerformed",
            d.material_status AS "materialStatus", d.constraints_text AS "constraintsText",
            d.delay_reason_type AS "delayReasonType", d.delay_reason AS "delayReason",
            d.blocker_department AS "blockerDepartment", d.remarks
       FROM siteops.dpr_entries d
       LEFT JOIN projects.schedule_activities a ON a.tenant_id = d.tenant_id AND a.id = d.activity_id
      WHERE d.submission_id = ANY($1::uuid[])
      ORDER BY d.created_at ASC`,
    [subIds],
  );

  const bySub = new Map<string, typeof entries>();
  for (const e of entries) {
    const list = bySub.get(e.submissionId) ?? [];
    list.push(e);
    bySub.set(e.submissionId, list);
  }
  return subs.map((s) => ({ ...s, entries: bySub.get(s.id) ?? [] }));
}

export interface DprEntryInput {
  activityId?: string | null;
  isUnplanned?: boolean;
  unplannedTitle?: string;
  floorLocation?: string;
  vendorName?: string;
  plannedDailyMicros?: string;
  actualDailyMicros: string;
  manpowerCount?: number;
  workPerformed?: string;
  materialStatus?: string;
  constraintsText?: string;
  delayReasonType?: string;
  delayReason?: string;
  blockerDepartment?: string;
  photosJson?: string[];
  remarks?: string;
}

export async function upsertDprSubmission(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    projectId: string;
    reportingDate: string;
    employeeId: string;
    submit: boolean;
    nextDayPlan?: string;
    generalRemarks?: string;
    allowScopeOverrun?: boolean;
    entries: DprEntryInput[];
  },
) {
  const existing = await tx.query<{ id: string; status: string }>(
    `SELECT id, status FROM siteops.dpr_submissions
      WHERE project_id = $1 AND reporting_date = $2::date AND employee_id = $3`,
    [input.projectId, input.reportingDate, input.employeeId],
  );
  if (existing.length > 0 && existing[0]!.status === 'approved') {
    throw new Error('DPR_ALREADY_APPROVED: Approved DPR cannot be overwritten directly; reverse it first.');
  }

  const submissionId = existing[0]?.id ?? randomUUID();
  const nextStatus = input.submit ? 'submitted' : 'draft';

  if (existing.length === 0) {
    await tx.query(
      `INSERT INTO siteops.dpr_submissions
         (tenant_id, id, project_id, reporting_date, employee_id, status, submitted_at, next_day_plan, general_remarks)
       VALUES ($1, $2, $3, $4::date, $5, $6, CASE WHEN $6 = 'submitted' THEN now() ELSE NULL END, $7, $8)`,
      [ctx.tenantId, submissionId, input.projectId, input.reportingDate, input.employeeId, nextStatus, input.nextDayPlan ?? '', input.generalRemarks ?? ''],
    );
  } else {
    await tx.query(
      `UPDATE siteops.dpr_submissions
          SET status = $2,
              submitted_at = CASE WHEN $2 = 'submitted' THEN now() ELSE submitted_at END,
              next_day_plan = $3,
              general_remarks = $4,
              version = version + 1,
              updated_at = now()
        WHERE id = $1`,
      [submissionId, nextStatus, input.nextDayPlan ?? '', input.generalRemarks ?? ''],
    );
    await tx.query(`DELETE FROM siteops.dpr_entries WHERE submission_id = $1`, [submissionId]);
  }

  const touchedActivities = new Set<string>();
  for (const e of input.entries) {
    const actualMicros = BigInt(e.actualDailyMicros || '0');
    if (actualMicros < 0n) throw new Error('NEGATIVE_DPR_QUANTITY');

    let prevCum = 0n;
    if (e.activityId) {
      touchedActivities.add(e.activityId);
      const act = await tx.query<{ planned_qty_micros: string; completed_qty_micros: string; other_prov_micros: string }>(
        `SELECT a.planned_qty_micros::text,
                a.completed_qty_micros::text,
                COALESCE((
                  SELECT SUM(de.actual_daily_micros)
                    FROM siteops.dpr_entries de
                    JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
                   WHERE de.activity_id = a.id
                     AND ds.status = 'submitted'
                     AND ds.id <> $3::uuid
                ), 0)::text AS other_prov_micros
           FROM projects.schedule_activities a
          WHERE a.id = $1 AND a.project_id = $2
          FOR UPDATE OF a`,
        [e.activityId, input.projectId, submissionId],
      );
      if (act.length > 0) {
        const planned = BigInt(act[0]!.planned_qty_micros);
        prevCum = BigInt(act[0]!.completed_qty_micros);
        const otherProv = BigInt(act[0]!.other_prov_micros);
        if (planned > 0n && !input.allowScopeOverrun && prevCum + otherProv + actualMicros > planned) {
          throw new Error(`SCOPE_EXCEEDED: Activity ${e.activityId} cumulative quantity exceeds approved scope.`);
        }
      }
    }

    const currCum = prevCum + actualMicros;
    await tx.query(
      `INSERT INTO siteops.dpr_entries
         (tenant_id, id, submission_id, project_id, activity_id, is_unplanned, unplanned_title,
          floor_location, vendor_name, planned_daily_micros, actual_daily_micros,
          prev_cum_micros, curr_cum_micros, manpower_count, work_performed,
          material_status, constraints_text, delay_reason_type, delay_reason,
          blocker_department, photos_json, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22)`,
      [
        ctx.tenantId,
        randomUUID(),
        submissionId,
        input.projectId,
        e.activityId ?? null,
        Boolean(e.isUnplanned),
        e.unplannedTitle ?? '',
        e.floorLocation ?? '',
        e.vendorName ?? '',
        e.plannedDailyMicros ?? '0',
        actualMicros.toString(),
        prevCum.toString(),
        currCum.toString(),
        e.manpowerCount ?? 0,
        e.workPerformed ?? '',
        e.materialStatus ?? 'available',
        e.constraintsText ?? '',
        e.delayReasonType ?? '',
        e.delayReason ?? '',
        e.blockerDepartment ?? '',
        JSON.stringify(e.photosJson ?? []),
        e.remarks ?? '',
      ],
    );
  }

  for (const actId of touchedActivities) {
    await syncProvisionalForActivity(tx, actId);
  }

  return { id: submissionId, status: nextStatus };
}

async function syncProvisionalForActivity(tx: TxLike, activityId: string) {
  const rows = await tx.query<{ prov: string }>(
    `SELECT COALESCE(SUM(de.actual_daily_micros), 0)::text AS prov
       FROM siteops.dpr_entries de
       JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
      WHERE de.activity_id = $1 AND ds.status = 'submitted'`,
    [activityId],
  );
  await tx.query(
    `UPDATE projects.schedule_activities SET provisional_qty_micros = $2::bigint WHERE id = $1`,
    [activityId, rows[0]?.prov ?? '0'],
  );
}

export async function reviewDprSubmission(
  tx: TxLike,
  ctx: TenantContext,
  submissionId: string,
  action: 'approve' | 'reject' | 'reverse',
  reason: string,
  onScheduleSync?: ScheduleSyncHook,
) {
  const rows = await tx.query<{ id: string; project_id: string; employee_id: string; status: string }>(
    `SELECT id, project_id, employee_id, status FROM siteops.dpr_submissions WHERE id = $1 FOR UPDATE`,
    [submissionId],
  );
  if (rows.length === 0) return null;
  const sub = rows[0]!;
  const targetStatus = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'reversed';

  // Idempotent: repeated approve/reject/reverse returns without double-counting
  if (sub.status === targetStatus) {
    return { id: sub.id, status: sub.status, idempotent: true };
  }

  // Maker-checker: prevent self-approval of DPR submissions
  if (action === 'approve') {
    const empRows = await tx.query<{ principal_id: string | null }>(
      `SELECT principal_id FROM hrms.employees WHERE id = $1`,
      [sub.employee_id],
    );
    if (empRows[0]?.principal_id && empRows[0].principal_id === ctx.principal.id) {
      throw new Error('DPR_SELF_APPROVAL_FORBIDDEN: Employees cannot approve their own DPR submission.');
    }
  }

  await tx.query(
    `UPDATE siteops.dpr_submissions
        SET status = $2,
            reviewed_by = $3,
            reviewed_at = now(),
            rejection_reason = CASE WHEN $2 IN ('rejected', 'reversed') THEN $4 ELSE '' END,
            updated_at = now()
      WHERE id = $1`,
    [submissionId, targetStatus, ctx.principal.id, reason],
  );

  const entries = await tx.query<{ activity_id: string | null; delay_reason_type: string; delay_reason: string; blocker_department: string }>(
    `SELECT activity_id, delay_reason_type, delay_reason, blocker_department
       FROM siteops.dpr_entries
      WHERE submission_id = $1 AND activity_id IS NOT NULL`,
    [submissionId],
  );

  const activityIds = new Set<string>();
  for (const e of entries) {
    if (e.activity_id) activityIds.add(e.activity_id);
  }

  for (const actId of activityIds) {
    const agg = await tx.query<{
      approved_qty: string;
      prov_qty: string;
      first_date: string | null;
      last_date: string | null;
    }>(
      `SELECT COALESCE(SUM(CASE WHEN ds.status = 'approved' THEN de.actual_daily_micros ELSE 0 END), 0)::text AS approved_qty,
              COALESCE(SUM(CASE WHEN ds.status = 'submitted' THEN de.actual_daily_micros ELSE 0 END), 0)::text AS prov_qty,
              MIN(CASE WHEN ds.status = 'approved' THEN ds.reporting_date::text END) AS first_date,
              MAX(CASE WHEN ds.status = 'approved' THEN ds.reporting_date::text END) AS last_date
         FROM siteops.dpr_entries de
         JOIN siteops.dpr_submissions ds ON ds.tenant_id = de.tenant_id AND ds.id = de.submission_id
        WHERE de.activity_id = $1`,
      [actId],
    );
    const actRows = await tx.query<{ planned_qty_micros: string }>(
      `SELECT planned_qty_micros::text FROM projects.schedule_activities WHERE id = $1 FOR UPDATE`,
      [actId],
    );
    const approvedQty = BigInt(agg[0]?.approved_qty ?? '0');
    const provQty = BigInt(agg[0]?.prov_qty ?? '0');
    const plannedQty = BigInt(actRows[0]?.planned_qty_micros ?? '0');

    if (action === 'approve' && plannedQty > 0n && approvedQty > plannedQty) {
      throw new Error(`SCOPE_EXCEEDED: Activity ${actId} approved quantity (${approvedQty}) exceeds planned scope (${plannedQty}).`);
    }

    let progressBp = 0;
    if (plannedQty > 0n) {
      const scaled = (approvedQty * 10000n + plannedQty / 2n) / plannedQty;
      progressBp = Number(scaled > 10000n ? 10000n : scaled);
    } else if (approvedQty > 0n) {
      progressBp = 10000;
    }

    const latestEntry = entries.find((x) => x.activity_id === actId);
    await tx.query(
      `UPDATE projects.schedule_activities
          SET completed_qty_micros = $2::bigint,
              provisional_qty_micros = $3::bigint,
              actual_progress_bp = $4,
              actual_start = $5::date,
              actual_finish = CASE WHEN $4 >= 10000 THEN $6::date ELSE NULL END,
              delay_reason_type = CASE WHEN $7 <> '' THEN $7 ELSE delay_reason_type END,
              delay_reason = CASE WHEN $8 <> '' THEN $8 ELSE delay_reason END,
              blocker_department = CASE WHEN $9 <> '' THEN $9 ELSE blocker_department END
        WHERE id = $1`,
      [
        actId,
        approvedQty.toString(),
        provQty.toString(),
        progressBp,
        agg[0]?.first_date ?? null,
        agg[0]?.last_date ?? null,
        latestEntry?.delay_reason_type ?? '',
        latestEntry?.delay_reason ?? '',
        latestEntry?.blocker_department ?? '',
      ],
    );
  }

  if (onScheduleSync) {
    await onScheduleSync(tx, sub.project_id);
  }

  return { id: sub.id, status: targetStatus, syncedActivities: activityIds.size };
}

export async function listRecoveryPlans(tx: TxLike, projectId?: string) {
  return tx.query(
    `SELECT r.id, r.project_id AS "projectId", r.activity_id AS "activityId",
            a.name AS "activityName", a.activity_code AS "activityCode",
            r.owner_employee_id AS "ownerEmployeeId", COALESCE(e.full_name, '') AS "ownerName",
            r.reason_type AS "reasonType", r.root_cause AS "rootCause",
            r.corrective_action AS "correctiveAction",
            r.committed_finish_date::text AS "committedFinishDate",
            r.status, r.created_at::text AS "createdAt"
       FROM siteops.delay_recovery_plans r
       JOIN projects.schedule_activities a ON a.tenant_id = r.tenant_id AND a.id = r.activity_id
       LEFT JOIN hrms.employees e ON e.tenant_id = r.tenant_id AND e.id = r.owner_employee_id
      WHERE ($1::uuid IS NULL OR r.project_id = $1::uuid)
      ORDER BY r.created_at DESC`,
    [projectId ?? null],
  );
}

export async function submitRecoveryPlan(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    projectId: string;
    activityId: string;
    ownerEmployeeId: string;
    reasonType: string;
    rootCause: string;
    correctiveAction: string;
    committedFinishDate: string;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO siteops.delay_recovery_plans
       (tenant_id, id, project_id, activity_id, owner_employee_id, reason_type, root_cause, corrective_action, committed_finish_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date)
     RETURNING id, status`,
    [ctx.tenantId, id, input.projectId, input.activityId, input.ownerEmployeeId, input.reasonType, input.rootCause, input.correctiveAction, input.committedFinishDate],
  );
  await tx.query(
    `UPDATE projects.schedule_activities
        SET delay_reason_type = $2, delay_reason = $3
      WHERE id = $1`,
    [input.activityId, input.reasonType, input.rootCause],
  );
  return rows[0];
}
