import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './boq-writes.js';
import { addWorkingDays, calculateResourceDurationDays, type DepType } from '../domain/cpm.js';
import { recalculateProjectSchedule, upsertProjectCalendar } from './schedule.js';

export type ProjectType =
  | 'corporate_office'
  | 'coworking'
  | 'retail'
  | 'restaurant'
  | 'hospitality'
  | 'institutional';

interface TradeBenchmark {
  readonly trade: string;
  readonly department: string;
  readonly uom: string;
  readonly outputPerDayMicros: bigint;
  readonly crewSize: number;
  readonly leadTimeDays: number;
}

const DEFAULT_BENCHMARKS: readonly TradeBenchmark[] = [
  { trade: 'Civil & Masonry', department: 'Civil', uom: 'sqft', outputPerDayMicros: 350_000_000n, crewSize: 6, leadTimeDays: 5 },
  { trade: 'Gypsum Partition', department: 'Interiors', uom: 'sqft', outputPerDayMicros: 500_000_000n, crewSize: 6, leadTimeDays: 7 },
  { trade: 'Electrical First Fix', department: 'MEP', uom: 'pts', outputPerDayMicros: 45_000_000n, crewSize: 4, leadTimeDays: 7 },
  { trade: 'HVAC Ducting', department: 'HVAC', uom: 'sqft', outputPerDayMicros: 600_000_000n, crewSize: 5, leadTimeDays: 14 },
  { trade: 'Firefighting Piping', department: 'MEP', uom: 'pts', outputPerDayMicros: 35_000_000n, crewSize: 4, leadTimeDays: 10 },
  { trade: 'Plumbing', department: 'MEP', uom: 'pts', outputPerDayMicros: 25_000_000n, crewSize: 3, leadTimeDays: 7 },
  { trade: 'False Ceiling', department: 'Interiors', uom: 'sqft', outputPerDayMicros: 550_000_000n, crewSize: 6, leadTimeDays: 10 },
  { trade: 'Flooring', department: 'Civil', uom: 'sqft', outputPerDayMicros: 450_000_000n, crewSize: 5, leadTimeDays: 10 },
  { trade: 'Carpentry & Joinery', department: 'Joinery', uom: 'sqft', outputPerDayMicros: 200_000_000n, crewSize: 6, leadTimeDays: 14 },
  { trade: 'Painting', department: 'Finishing', uom: 'sqft', outputPerDayMicros: 900_000_000n, crewSize: 6, leadTimeDays: 5 },
  { trade: 'Furniture & Fixtures', department: 'Procurement', uom: 'nos', outputPerDayMicros: 30_000_000n, crewSize: 6, leadTimeDays: 21 },
];

export interface ScheduleWizardInput {
  readonly projectType: ProjectType;
  readonly areaSqft: number;
  readonly floorsCount: number;
  readonly mobilizationDate: string;
  readonly contractualHandoverDate?: string | null;
  readonly workingDays?: number[];
  readonly holidaysJson?: string[];
  readonly dailyHours?: number;
  readonly availableManpower?: number;
  readonly materialLeadBufferDays?: number;
  readonly clientApprovalDays?: number;
  readonly siteRestrictions?: string;
  readonly replaceExistingDraft?: boolean;
}

export async function generateProposedSchedule(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  input: ScheduleWizardInput,
) {
  const calendar = await upsertProjectCalendar(tx, ctx, projectId, {
    projectType: input.projectType,
    areaSqft: input.areaSqft,
    floorsCount: input.floorsCount,
    mobilizationDate: input.mobilizationDate,
    contractualHandoverDate: input.contractualHandoverDate ?? null,
    workingDays: input.workingDays ?? [1, 2, 3, 4, 5, 6],
    holidaysJson: input.holidaysJson ?? [],
    dailyHours: input.dailyHours ?? 8.0,
    siteRestrictions: input.siteRestrictions ?? '',
  });

  if (input.replaceExistingDraft) {
    await tx.query(`DELETE FROM projects.activity_dependencies WHERE project_id = $1`, [projectId]);
    await tx.query(`DELETE FROM projects.schedule_activities WHERE project_id = $1 AND baseline_start IS NULL`, [projectId]);
    await tx.query(`DELETE FROM projects.wbs_nodes WHERE project_id = $1`, [projectId]);
  }

  const holidays = new Set<string>(calendar.holidaysJson ?? []);
  const workingSet = new Set<number>(calendar.workingDays ?? [1, 2, 3, 4, 5, 6]);
  const weeklyOffDays = new Set<number>([0, 1, 2, 3, 4, 5, 6].filter((d) => !workingSet.has(d)));

  // Read approved BOQ items to derive scope quantities
  const boqItems = await tx.query<{
    id: string;
    section: string;
    description: string;
    uom: string;
    quantity_micros: string;
    cost_rate: string;
  }>(
    `SELECT id, section, description, uom, quantity_micros::text, cost_rate::text
       FROM projects.boq_items
      WHERE project_id = $1
      ORDER BY section ASC, item_no ASC`,
    [projectId],
  );

  // Load org productivity benchmarks if configured
  const dbBench = await tx.query<{
    trade_name: string;
    uom: string;
    output_per_day_micros: string;
    default_crew_size: number;
    default_lead_time_days: number;
  }>(
    `SELECT trade_name, uom, output_per_day_micros::text, default_crew_size, default_lead_time_days
       FROM projects.trade_productivity_benchmarks
      WHERE project_id IS NULL OR project_id = $1`,
    [projectId],
  );
  const benchMap = new Map<string, TradeBenchmark>(DEFAULT_BENCHMARKS.map((b) => [b.trade.toLowerCase(), b]));
  for (const b of dbBench) {
    const existing = benchMap.get(b.trade_name.toLowerCase());
    benchMap.set(b.trade_name.toLowerCase(), {
      trade: b.trade_name,
      department: existing?.department ?? 'Interiors',
      uom: b.uom,
      outputPerDayMicros: BigInt(b.output_per_day_micros || '100000000'),
      crewSize: b.default_crew_size,
      leadTimeDays: b.default_lead_time_days,
    });
  }

  const mobDate = input.mobilizationDate;
  const floors = Math.max(1, input.floorsCount);
  const areaPerFloorMicros = BigInt(Math.max(500, Math.round(input.areaSqft / floors))) * 1_000_000n;
  const clientApprovalDays = Math.max(2, input.clientApprovalDays ?? 5);
  const leadBuffer = Math.max(0, input.materialLeadBufferDays ?? 0);

  const createdActs: Array<{ id: string; code: string; start: string; finish: string }> = [];
  let depCount = 0;
  let wbsCount = 0;

  async function addWbs(parentId: string | null, type: string, code: string, name: string, floorLabel = '', zoneLabel = '', sort = 0) {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO projects.wbs_nodes (tenant_id, id, project_id, parent_id, node_type, code, name, floor_label, zone_label, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [ctx.tenantId, id, projectId, parentId, type, code, name, floorLabel, zoneLabel, sort],
    );
    wbsCount++;
    return id;
  }

  async function addAct(p: {
    wbsId: string | null;
    code: string;
    name: string;
    floor?: string;
    trade?: string;
    dept: string;
    start: string;
    durDays: number;
    qtyMicros?: bigint;
    prodMicros?: bigint;
    crewCount?: number;
    manpower?: number;
    leadDays?: number;
    boqItemId?: string | null;
    uom?: string;
    weightBp?: number;
    isMilestone?: boolean;
  }) {
    const id = randomUUID();
    const dur = Math.max(1, p.durDays);
    const finish = p.isMilestone ? p.start : addWorkingDays(p.start, dur - 1, holidays, weeklyOffDays);
    const lead = (p.leadDays ?? 0) + leadBuffer;
    const latestOrder = lead > 0 ? addWorkingDays(p.start, -lead, holidays, weeklyOffDays) : null;
    await tx.query(
      `INSERT INTO projects.schedule_activities
         (tenant_id, id, project_id, wbs_node_id, activity_code, name, is_milestone,
          floor_location, trade_name, department_name, boq_item_id,
          planned_start, planned_finish, planned_duration_days, forecast_start, forecast_finish,
          planned_qty_micros, planned_productivity_micros, crew_count, required_manpower,
          lead_time_days, latest_order_date, uom, weightage_bp, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::date,$13::date,$14,$12::date,$13::date,$15,$16,$17,$18,$19,$20::date,$21,$22,$23)`,
      [
        ctx.tenantId, id, projectId, p.wbsId, p.code, p.name, Boolean(p.isMilestone),
        p.floor ?? '', p.trade ?? '', p.dept, p.boqItemId ?? null,
        p.start, finish, dur,
        (p.qtyMicros ?? 0n).toString(), (p.prodMicros ?? 0n).toString(),
        p.crewCount ?? 1, p.manpower ?? 4,
        lead, latestOrder, p.uom ?? 'ls', p.weightBp ?? 100, p.isMilestone ? 'high' : 'medium',
      ],
    );
    createdActs.push({ id, code: p.code, start: p.start, finish });
    return { id, start: p.start, finish };
  }

  async function addDep(predId: string, succId: string, type: DepType = 'FS', lagDays = 0) {
    await tx.query(
      `INSERT INTO projects.activity_dependencies (tenant_id, id, project_id, predecessor_id, successor_id, dep_type, lag_days)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, predecessor_id, successor_id) DO NOTHING`,
      [ctx.tenantId, randomUUID(), projectId, predId, succId, type, lagDays],
    );
    depCount++;
  }

  // Phase 1: Pre-Construction & Approvals
  const wbsPre = await addWbs(null, 'phase', 'WBS-01', 'Pre-Construction & Engineering', '', '', 1);
  const aMob = await addAct({ wbsId: wbsPre, code: 'PRE-01', name: 'Site Mobilisation & Safety Barricading', dept: 'Operations', start: mobDate, durDays: 2, manpower: 4, weightBp: 30, isMilestone: true });
  const aSurvey = await addAct({ wbsId: wbsPre, code: 'PRE-02', name: 'Laser Site Survey & As-Built Verification', dept: 'Design', start: addWorkingDays(aMob.finish, 1, holidays, weeklyOffDays), durDays: 2, manpower: 3, weightBp: 30 });
  await addDep(aMob.id, aSurvey.id, 'FS', 0);

  const aGfc = await addAct({ wbsId: wbsPre, code: 'PRE-03', name: 'GFC Drawing Release & Client Approval', dept: 'Design', start: addWorkingDays(aSurvey.finish, 1, holidays, weeklyOffDays), durDays: clientApprovalDays, manpower: 2, weightBp: 50 });
  await addDep(aSurvey.id, aGfc.id, 'FS', 0);

  const aMat = await addAct({ wbsId: wbsPre, code: 'PRE-04', name: 'Material Sample Approvals & Long-Lead Procurement', dept: 'Procurement', start: addWorkingDays(aSurvey.finish, 1, holidays, weeklyOffDays), durDays: clientApprovalDays + 2, manpower: 2, leadDays: 7, weightBp: 50 });
  await addDep(aSurvey.id, aMat.id, 'SS', 1);

  // Match BOQ items by keyword if available
  const findBoq = (kw: string) => boqItems.find((b) => `${b.section} ${b.description}`.toLowerCase().includes(kw));

  const handoverDeps: string[] = [];

  // Phase 2: Floor-by-Floor Execution (parallel across floors with staggered start)
  for (let f = 1; f <= floors; f++) {
    const floorLabel = floors === 1 ? 'Main Floor' : `Floor ${f}`;
    const wbsFloor = await addWbs(null, 'floor', `WBS-F${f}`, floorLabel, floorLabel, '', f + 1);
    const floorStart = addWorkingDays(aGfc.finish, (f - 1) * 2 + 1, holidays, weeklyOffDays);

    const gypBoq = findBoq('gypsum') ?? findBoq('partition');
    const gypQty = gypBoq ? BigInt(gypBoq.quantity_micros) / BigInt(floors) : areaPerFloorMicros / 2n;
    const gypBench = benchMap.get('gypsum partition')!;
    const gypDur = calculateResourceDurationDays(gypQty, gypBench.outputPerDayMicros, 1, 5);

    const aCivil = await addAct({
      wbsId: wbsFloor, code: `F${f}-CIV`, name: `${floorLabel} — Civil Masonry & Surface Prep`, floor: floorLabel, trade: 'Civil & Masonry', dept: 'Civil',
      start: floorStart, durDays: Math.max(3, Math.ceil(gypDur * 0.6)), qtyMicros: areaPerFloorMicros / 3n, prodMicros: benchMap.get('civil & masonry')!.outputPerDayMicros,
      manpower: 6, leadDays: 5, boqItemId: findBoq('civil')?.id ?? null, uom: 'sqft', weightBp: 80,
    });
    await addDep(aGfc.id, aCivil.id, 'FS', 0);

    const aGypFrame = await addAct({
      wbsId: wbsFloor, code: `F${f}-GYP-1`, name: `${floorLabel} — Gypsum Partition Framing & Marking`, floor: floorLabel, trade: 'Gypsum Partition', dept: 'Interiors',
      start: addWorkingDays(aCivil.start, 2, holidays, weeklyOffDays), durDays: Math.max(2, Math.ceil(gypDur * 0.4)), qtyMicros: gypQty, prodMicros: gypBench.outputPerDayMicros,
      manpower: gypBench.crewSize, leadDays: gypBench.leadTimeDays, boqItemId: gypBoq?.id ?? null, uom: 'sqft', weightBp: 90,
    });
    await addDep(aCivil.id, aGypFrame.id, 'SS', 2);

    // Concealed MEP trades run in parallel after framing starts
    const mepStart = addWorkingDays(aGypFrame.start, 1, holidays, weeklyOffDays);
    const aElec1 = await addAct({
      wbsId: wbsFloor, code: `F${f}-EL-1`, name: `${floorLabel} — Electrical Conduiting & First Fix`, floor: floorLabel, trade: 'Electrical First Fix', dept: 'MEP',
      start: mepStart, durDays: Math.max(3, Math.ceil(gypDur * 0.7)), manpower: 4, leadDays: 7, boqItemId: findBoq('electr')?.id ?? null, uom: 'pts', weightBp: 100,
    });
    const aHvac = await addAct({
      wbsId: wbsFloor, code: `F${f}-HVAC`, name: `${floorLabel} — HVAC Ducting & Copper Piping`, floor: floorLabel, trade: 'HVAC Ducting', dept: 'HVAC',
      start: mepStart, durDays: Math.max(4, Math.ceil(gypDur * 0.8)), manpower: 5, leadDays: 14, boqItemId: findBoq('hvac')?.id ?? null, uom: 'sqft', weightBp: 110,
    });
    const aFire = await addAct({
      wbsId: wbsFloor, code: `F${f}-FF`, name: `${floorLabel} — Firefighting Sprinklers & Hydrant`, floor: floorLabel, trade: 'Firefighting Piping', dept: 'MEP',
      start: mepStart, durDays: Math.max(3, Math.ceil(gypDur * 0.6)), manpower: 4, leadDays: 10, boqItemId: findBoq('fire')?.id ?? null, uom: 'pts', weightBp: 80,
    });
    await addDep(aGypFrame.id, aElec1.id, 'SS', 1);
    await addDep(aGypFrame.id, aHvac.id, 'SS', 1);
    await addDep(aGypFrame.id, aFire.id, 'SS', 1);
    await addDep(aMat.id, aHvac.id, 'FS', 0);

    // Concealed MEP Clearance Milestone before Ceiling & Board Closure
    const mepMaxFin = [aElec1.finish, aHvac.finish, aFire.finish].sort().pop()!;
    const aMepClear = await addAct({
      wbsId: wbsFloor, code: `F${f}-MEP-CLR`, name: `${floorLabel} — Concealed MEP Clearance & Pressure Test`, floor: floorLabel, dept: 'QA/MEP',
      start: addWorkingDays(mepMaxFin, 1, holidays, weeklyOffDays), durDays: 1, manpower: 2, weightBp: 40, isMilestone: true,
    });
    await addDep(aElec1.id, aMepClear.id, 'FS', 0);
    await addDep(aHvac.id, aMepClear.id, 'FS', 0);
    await addDep(aFire.id, aMepClear.id, 'FS', 0);

    // Board Closure & False Ceiling (blocked until concealed MEP clearance)
    const ceilBench = benchMap.get('false ceiling')!;
    const ceilDur = calculateResourceDurationDays(areaPerFloorMicros, ceilBench.outputPerDayMicros, 1, 5);
    const aCeil = await addAct({
      wbsId: wbsFloor, code: `F${f}-CEIL`, name: `${floorLabel} — False Ceiling & Board Closure`, floor: floorLabel, trade: 'False Ceiling', dept: 'Interiors',
      start: addWorkingDays(aMepClear.finish, 1, holidays, weeklyOffDays), durDays: ceilDur, qtyMicros: areaPerFloorMicros, prodMicros: ceilBench.outputPerDayMicros,
      manpower: ceilBench.crewSize, leadDays: ceilBench.leadTimeDays, boqItemId: findBoq('ceiling')?.id ?? null, uom: 'sqft', weightBp: 110,
    });
    await addDep(aMepClear.id, aCeil.id, 'FS', 0);

    // Flooring, Joinery & Painting
    const flrBench = benchMap.get('flooring')!;
    const aFloor = await addAct({
      wbsId: wbsFloor, code: `F${f}-FLR`, name: `${floorLabel} — Vitrified / Carpet Flooring`, floor: floorLabel, trade: 'Flooring', dept: 'Civil',
      start: addWorkingDays(aCeil.finish, -1, holidays, weeklyOffDays), durDays: calculateResourceDurationDays(areaPerFloorMicros, flrBench.outputPerDayMicros, 1, 4),
      qtyMicros: areaPerFloorMicros, prodMicros: flrBench.outputPerDayMicros, manpower: flrBench.crewSize, leadDays: flrBench.leadTimeDays, boqItemId: findBoq('floor')?.id ?? null, uom: 'sqft', weightBp: 100,
    });
    await addDep(aCeil.id, aFloor.id, 'FF', 1);

    const aJoin = await addAct({
      wbsId: wbsFloor, code: `F${f}-JOIN`, name: `${floorLabel} — Custom Joinery, Glass & Doors`, floor: floorLabel, trade: 'Carpentry & Joinery', dept: 'Joinery',
      start: addWorkingDays(aFloor.finish, 1, holidays, weeklyOffDays), durDays: Math.max(5, Math.ceil(ceilDur * 1.1)),
      manpower: 6, leadDays: 14, boqItemId: findBoq('joinery')?.id ?? null, uom: 'sqft', weightBp: 120,
    });
    await addDep(aFloor.id, aJoin.id, 'FS', 0);

    const aPaint = await addAct({
      wbsId: wbsFloor, code: `F${f}-PNT`, name: `${floorLabel} — Putty, Primer & Final Painting`, floor: floorLabel, trade: 'Painting', dept: 'Finishing',
      start: addWorkingDays(aJoin.start, 2, holidays, weeklyOffDays), durDays: calculateResourceDurationDays(areaPerFloorMicros * 2n, benchMap.get('painting')!.outputPerDayMicros, 1, 4),
      manpower: 6, leadDays: 5, boqItemId: findBoq('paint')?.id ?? null, uom: 'sqft', weightBp: 80,
    });
    await addDep(aJoin.id, aPaint.id, 'SS', 2);

    const aFurn = await addAct({
      wbsId: wbsFloor, code: `F${f}-FURN`, name: `${floorLabel} — Modular Furniture & Electrical Fixtures`, floor: floorLabel, trade: 'Furniture & Fixtures', dept: 'Procurement',
      start: addWorkingDays(aPaint.finish, 1, holidays, weeklyOffDays), durDays: Math.max(4, Math.ceil(ceilDur * 0.8)),
      manpower: 6, leadDays: 21, boqItemId: findBoq('furnit')?.id ?? null, uom: 'nos', weightBp: 110,
    });
    await addDep(aPaint.id, aFurn.id, 'FS', 0);
    await addDep(aJoin.id, aFurn.id, 'FS', 0);

    handoverDeps.push(aFurn.id);
  }

  // Phase 3: Testing, Snagging & Final Handover
  const wbsClose = await addWbs(null, 'phase', 'WBS-99', 'Testing, Commissioning & Handover', '', '', floors + 5);
  const lastFin = createdActs.map((a) => a.finish).sort().pop() ?? mobDate;
  const aTest = await addAct({
    wbsId: wbsClose, code: 'CLS-01', name: 'MEP Testing, Balancing & Commissioning', dept: 'MEP',
    start: addWorkingDays(lastFin, 1, holidays, weeklyOffDays), durDays: 3, manpower: 4, weightBp: 60,
  });
  for (const depId of handoverDeps) await addDep(depId, aTest.id, 'FS', 0);

  const aSnag = await addAct({
    wbsId: wbsClose, code: 'CLS-02', name: 'Joint Walkthrough & Snag Rectification', dept: 'QA',
    start: addWorkingDays(aTest.finish, 1, holidays, weeklyOffDays), durDays: 3, manpower: 5, weightBp: 50,
  });
  await addDep(aTest.id, aSnag.id, 'FS', 0);

  const aHandover = await addAct({
    wbsId: wbsClose, code: 'CLS-03', name: 'Final Client Handover & As-Built Dossier', dept: 'Operations',
    start: addWorkingDays(aSnag.finish, 1, holidays, weeklyOffDays), durDays: 1, manpower: 2, weightBp: 40, isMilestone: true,
  });
  await addDep(aSnag.id, aHandover.id, 'FS', 0);

  const recalc = await recalculateProjectSchedule(tx, projectId);
  const forecastHandover = recalc.projectCompletionForecast;
  const exceedsContractual = Boolean(
    input.contractualHandoverDate && forecastHandover && forecastHandover > input.contractualHandoverDate,
  );

  return {
    calendar,
    wbsCount,
    activityCount: createdActs.length,
    dependencyCount: depCount,
    forecastHandoverDate: forecastHandover,
    contractualHandoverDate: input.contractualHandoverDate ?? null,
    exceedsContractualHandover: exceedsContractual,
    recalc,
    disclaimer: 'Generated durations are indicative estimates based on configured trade productivity benchmarks and approved BOQ scope, not guaranteed completion dates.',
  };
}

export async function checkEmployeeResourceConflicts(tx: TxLike, projectId?: string) {
  // 1. Overlapping activities across all projects for assigned employees
  const activities = await tx.query<{
    id: string;
    project_id: string;
    project_code: string;
    activity_code: string;
    name: string;
    primary_employee_id: string | null;
    employee_name: string;
    planned_start: string;
    planned_finish: string;
    is_critical: boolean;
    status: string;
  }>(
    `SELECT a.id, a.project_id, p.code AS project_code, a.activity_code, a.name,
            a.primary_employee_id, COALESCE(e.full_name, '') AS employee_name,
            a.planned_start::text, a.planned_finish::text, a.is_critical, a.status
       FROM projects.schedule_activities a
       JOIN projects.projects p ON p.tenant_id = a.tenant_id AND p.id = a.project_id
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
      WHERE a.status <> 'completed'
        AND ($1::uuid IS NULL OR a.project_id = $1::uuid)`,
    [projectId ?? null],
  );

  // 2. Approved HRMS leaves
  const leaves = await tx.query<{
    employee_id: string;
    employee_name: string;
    from_date: string;
    to_date: string;
    status: string;
  }>(
    `SELECT lr.employee_id, COALESCE(e.full_name, '') AS employee_name,
            lr.start_date::text AS from_date, lr.end_date::text AS to_date, lr.status
       FROM hrms.leave_requests lr
       LEFT JOIN hrms.employees e ON e.tenant_id = lr.tenant_id AND e.id = lr.employee_id
      WHERE lr.status = 'approved'`,
  );

  const leaveConflicts: Array<{
    activityId: string;
    activityCode: string;
    activityName: string;
    employeeId: string;
    employeeName: string;
    leaveFrom: string;
    leaveTo: string;
  }> = [];

  const unassignedCritical: Array<{
    activityId: string;
    projectCode: string;
    activityCode: string;
    activityName: string;
  }> = [];

  for (const act of activities) {
    if (!act.primary_employee_id) {
      if (act.is_critical) {
        unassignedCritical.push({
          activityId: act.id,
          projectCode: act.project_code,
          activityCode: act.activity_code,
          activityName: act.name,
        });
      }
      continue;
    }
    for (const lv of leaves) {
      if (lv.employee_id === act.primary_employee_id && lv.from_date <= act.planned_finish && lv.to_date >= act.planned_start) {
        leaveConflicts.push({
          activityId: act.id,
          activityCode: act.activity_code,
          activityName: act.name,
          employeeId: act.primary_employee_id,
          employeeName: act.employee_name || lv.employee_name,
          leaveFrom: lv.from_date,
          leaveTo: lv.to_date,
        });
      }
    }
  }

  // 3. Employee workload & multi-project overload (>3 concurrent activities or >1 project)
  const byEmp = new Map<string, { employeeId: string; employeeName: string; projects: Set<string>; activeCount: number }>();
  for (const act of activities) {
    if (!act.primary_employee_id) continue;
    const cur = byEmp.get(act.primary_employee_id) ?? {
      employeeId: act.primary_employee_id,
      employeeName: act.employee_name,
      projects: new Set<string>(),
      activeCount: 0,
    };
    cur.projects.add(act.project_code);
    cur.activeCount++;
    byEmp.set(act.primary_employee_id, cur);
  }

  const overloaded = Array.from(byEmp.values())
    .filter((e) => e.activeCount > 3 || e.projects.size > 1)
    .map((e) => ({
      employeeId: e.employeeId,
      employeeName: e.employeeName,
      activeActivities: e.activeCount,
      projectCodes: Array.from(e.projects),
    }));

  return { leaveConflicts, unassignedCritical, overloaded };
}

export async function evaluateActivityReadiness(tx: TxLike, activityId: string) {
  const rows = await tx.query<{
    id: string;
    project_id: string;
    purchase_order_id: string | null;
    expected_delivery_date: string | null;
    material_approval_status: string;
    readiness_gates_json: Record<string, unknown>;
  }>(
    `SELECT id, project_id, purchase_order_id, expected_delivery_date::text, material_approval_status, readiness_gates_json
       FROM projects.schedule_activities WHERE id = $1`,
    [activityId],
  );
  if (rows.length === 0) return null;
  const act = rows[0]!;

  const incompletePreds = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM projects.activity_dependencies d
       JOIN projects.schedule_activities p ON p.tenant_id = d.tenant_id AND p.id = d.predecessor_id
      WHERE d.successor_id = $1 AND d.dep_type = 'FS' AND p.status <> 'completed' AND p.actual_progress_bp < 10000`,
    [activityId],
  );

  // Check authoritative GFC drawing & design deliverable status from source tables
  const gfcRows = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM projects.gfc_drawings
      WHERE project_id = $1 AND status = 'active' AND document_id IS NOT NULL`,
    [act.project_id],
  );
  const pendingDesignRows = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM projects.design_deliverables
      WHERE project_id = $1 AND status IN ('revision_requested', 'rejected')`,
    [act.project_id],
  );

  const gates = act.readiness_gates_json ?? {};
  const predecessorsClear = (incompletePreds[0]?.cnt ?? 0) === 0;
  const materialReady = act.material_approval_status === 'approved' || Boolean(gates['materialAvailable']);
  const drawingReady = (gfcRows[0]?.cnt ?? 0) > 0 || Boolean(gates['gfcApproved']);
  const clientApproved = (pendingDesignRows[0]?.cnt ?? 0) === 0 && Boolean(gates['clientApproved'] ?? true);
  const overridden = Boolean(gates['overrideReason']);
  const isReady = overridden || (predecessorsClear && materialReady && drawingReady && clientApproved);

  await tx.query(`UPDATE projects.schedule_activities SET is_ready = $2 WHERE id = $1`, [activityId, isReady]);

  return {
    activityId,
    isReady,
    predecessorsClear,
    materialReady,
    drawingReady,
    clientApproved,
    overridden,
    overrideReason: (gates['overrideReason'] as string | undefined) ?? null,
  };
}
