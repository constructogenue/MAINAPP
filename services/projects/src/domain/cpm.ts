/* ==========================================================================
   Deterministic Critical Path Method (CPM) & Working-Day Calendar Engine
   Supports FS, SS, FF, SF dependencies with Lead/Lag, Weighted Progress & SPI
   ========================================================================== */

import { mulRatio, paise, ratio, roundToPaise, shareBasisPoints, toRupeeString } from '@cog/money';

export type DepType = 'FS' | 'SS' | 'FF' | 'SF';

export interface CpmActivityInput {
  readonly id: string;
  readonly plannedStart: string;
  readonly plannedFinish: string;
  readonly durationDays: number;
  readonly actualProgressBp: number;  // 0..10000 (10000 = 100.00%)
  readonly plannedProgressBp: number; // 0..10000
  readonly weightageBp: number;
  readonly status: string;
}

export interface CpmDependencyInput {
  readonly predecessorId: string;
  readonly successorId: string;
  readonly type: DepType;
  readonly lagDays: number;
}

export interface CpmActivityOutput {
  readonly id: string;
  readonly earlyStartOffset: number;
  readonly earlyFinishOffset: number;
  readonly lateStartOffset: number;
  readonly lateFinishOffset: number;
  readonly totalFloatDays: number;
  readonly isCritical: boolean;
  readonly forecastStart: string;
  readonly forecastFinish: string;
}

export function addWorkingDays(
  startIso: string,
  deltaDays: number,
  holidays: ReadonlySet<string> = new Set(),
  weeklyOffDays: ReadonlySet<number> = new Set([0]), // 0 = Sunday
): string {
  const d = new Date(`${startIso}T00:00:00Z`);
  if (deltaDays === 0) return startIso;
  const step = deltaDays > 0 ? 1 : -1;
  let remaining = Math.abs(deltaDays);
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + step);
    const iso = d.toISOString().slice(0, 10);
    if (!weeklyOffDays.has(d.getUTCDay()) && !holidays.has(iso)) {
      remaining -= 1;
    }
  }
  return d.toISOString().slice(0, 10);
}

export function workingDaysBetween(
  startIso: string,
  endIso: string,
  holidays: ReadonlySet<string> = new Set(),
  weeklyOffDays: ReadonlySet<number> = new Set([0]),
): number {
  if (endIso <= startIso) return 0;
  const d = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  let count = 0;
  while (d < end) {
    d.setUTCDate(d.getUTCDate() + 1);
    const iso = d.toISOString().slice(0, 10);
    if (!weeklyOffDays.has(d.getUTCDay()) && !holidays.has(iso)) {
      count += 1;
    }
  }
  return count;
}

export function computeCpm(
  projectOriginIso: string,
  activities: readonly CpmActivityInput[],
  dependencies: readonly CpmDependencyInput[],
  holidays: ReadonlySet<string> = new Set(),
  todayIso?: string,
): {
  readonly items: Map<string, CpmActivityOutput>;
  readonly projectDurationDays: number;
  readonly weightedPlannedPct: number;
  readonly weightedActualPct: number;
  readonly spi: number | null;
} {
  const byId = new Map(activities.map((a) => [a.id, a]));
  const preds = new Map<string, CpmDependencyInput[]>();
  const succs = new Map<string, CpmDependencyInput[]>();
  const inDegree = new Map<string, number>();

  for (const a of activities) {
    preds.set(a.id, []);
    succs.set(a.id, []);
    inDegree.set(a.id, 0);
  }
  for (const dep of dependencies) {
    if (!byId.has(dep.predecessorId) || !byId.has(dep.successorId)) continue;
    preds.get(dep.successorId)!.push(dep);
    succs.get(dep.predecessorId)!.push(dep);
    inDegree.set(dep.successorId, (inDegree.get(dep.successorId) ?? 0) + 1);
  }

  // Kahn topological sort
  const queue: string[] = [];
  for (const [id, deg] of inDegree) if (deg === 0) queue.push(id);
  const order: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    order.push(u);
    for (const dep of succs.get(u) ?? []) {
      const next = (inDegree.get(dep.successorId) ?? 1) - 1;
      inDegree.set(dep.successorId, next);
      if (next === 0) queue.push(dep.successorId);
    }
  }
  // Append any remaining nodes if cyclic guard needed
  for (const a of activities) if (!order.includes(a.id)) order.push(a.id);

  const es = new Map<string, number>();
  const ef = new Map<string, number>();

  const todayOffset = todayIso ? workingDaysBetween(projectOriginIso, todayIso, holidays) : 0;

  for (const id of order) {
    const act = byId.get(id)!;
    const dur = Math.max(1, act.durationDays);
    const baseOffset = workingDaysBetween(projectOriginIso, act.plannedStart, holidays);
    let earlyStart = baseOffset;

    for (const dep of preds.get(id) ?? []) {
      const pEs = es.get(dep.predecessorId) ?? 0;
      const pEf = ef.get(dep.predecessorId) ?? 1;
      if (dep.type === 'FS') earlyStart = Math.max(earlyStart, pEf + dep.lagDays);
      else if (dep.type === 'SS') earlyStart = Math.max(earlyStart, pEs + dep.lagDays);
      else if (dep.type === 'FF') earlyStart = Math.max(earlyStart, pEf + dep.lagDays - dur);
      else if (dep.type === 'SF') earlyStart = Math.max(earlyStart, pEs + dep.lagDays - dur);
    }
    let earlyFinish = earlyStart + dur;
    if (todayIso && act.status !== 'completed' && act.actualProgressBp < 10000) {
      const remainingBp = Math.max(0, 10000 - act.actualProgressBp);
      const remainingDur = Math.max(1, Math.ceil((dur * remainingBp) / 10000));
      if (todayOffset + remainingDur > earlyFinish) {
        earlyFinish = todayOffset + remainingDur;
      }
    }
    es.set(id, earlyStart);
    ef.set(id, earlyFinish);
  }

  let projectDurationDays = 1;
  for (const v of ef.values()) if (v > projectDurationDays) projectDurationDays = v;

  const ls = new Map<string, number>();
  const lf = new Map<string, number>();
  for (const id of [...order].reverse()) {
    const act = byId.get(id)!;
    const dur = Math.max(1, act.durationDays);
    let lateFinish = projectDurationDays;

    for (const dep of succs.get(id) ?? []) {
      const sLs = ls.get(dep.successorId) ?? projectDurationDays;
      const sLf = lf.get(dep.successorId) ?? projectDurationDays;
      if (dep.type === 'FS') lateFinish = Math.min(lateFinish, sLs - dep.lagDays);
      else if (dep.type === 'SS') lateFinish = Math.min(lateFinish, sLs - dep.lagDays + dur);
      else if (dep.type === 'FF') lateFinish = Math.min(lateFinish, sLf - dep.lagDays);
      else if (dep.type === 'SF') lateFinish = Math.min(lateFinish, sLf - dep.lagDays + dur);
    }
    lf.set(id, lateFinish);
    ls.set(id, lateFinish - dur);
  }

  const items = new Map<string, CpmActivityOutput>();
  let totalWeight = 0;
  let weightedPlanned = 0;
  let weightedActual = 0;

  for (const a of activities) {
    const aEs = es.get(a.id) ?? 0;
    const aEf = ef.get(a.id) ?? 1;
    const aLs = ls.get(a.id) ?? aEs;
    const aLf = lf.get(a.id) ?? aEf;
    const totalFloatDays = aLs - aEs;
    const isCritical = totalFloatDays <= 0;
    items.set(a.id, {
      id: a.id,
      earlyStartOffset: aEs,
      earlyFinishOffset: aEf,
      lateStartOffset: aLs,
      lateFinishOffset: aLf,
      totalFloatDays,
      isCritical,
      forecastStart: addWorkingDays(projectOriginIso, aEs, holidays),
      forecastFinish: addWorkingDays(projectOriginIso, Math.max(0, aEf - 1), holidays),
    });

    const w = Math.max(1, a.weightageBp);
    totalWeight += w;
    weightedPlanned += a.plannedProgressBp * w;
    weightedActual += a.actualProgressBp * w;
  }

  const denom10k = mulRatio(paise(BigInt(totalWeight)), ratio(10000n, 1n), roundToPaise);
  const planBp = totalWeight > 0 ? shareBasisPoints(paise(BigInt(Math.round(weightedPlanned))), denom10k) : 0;
  const actBp = totalWeight > 0 ? shareBasisPoints(paise(BigInt(Math.round(weightedActual))), denom10k) : 0;
  const weightedPlannedPct = Number(toRupeeString(paise(BigInt(planBp))));
  const weightedActualPct = Number(toRupeeString(paise(BigInt(actBp))));
  const spi = planBp > 0 ? Number(toRupeeString(roundToPaise(BigInt(shareBasisPoints(paise(BigInt(actBp)), paise(BigInt(planBp)))), 100n))) : null;

  return { items, projectDurationDays, weightedPlannedPct, weightedActualPct, spi };
}
