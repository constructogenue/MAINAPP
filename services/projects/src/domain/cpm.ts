/* ==========================================================================
   Deterministic Critical Path Method (CPM) & Working-Day Calendar Engine
   Supports FS, SS, FF, SF dependencies with Lead/Lag, Free Float, Total Float,
   Weighted Progress, Earned Value (PV/EV/SPI) & Project Completion Forecast
   ========================================================================== */

import { ZERO, add, bp, mulRate, mulRatio, paise, ratio, roundToPaise, shareBasisPoints, sub, toRupeeString, toWire } from '@cog/money';

export type DepType = 'FS' | 'SS' | 'FF' | 'SF';

export interface CpmActivityInput {
  readonly id: string;
  readonly plannedStart: string;
  readonly plannedFinish: string;
  readonly actualStart?: string | null;
  readonly actualFinish?: string | null;
  readonly durationDays: number;
  readonly actualProgressBp: number;  // 0..10000 (10000 = 100.00%)
  readonly plannedProgressBp: number; // 0..10000
  readonly weightageBp: number;
  readonly status: string;
  readonly plannedQtyMicros?: bigint;
  readonly completedQtyMicros?: bigint;
  readonly productivityPerDayMicros?: bigint;
  readonly crewCount?: number;
  readonly materialReadyDate?: string | null;
  readonly budgetPaise?: bigint;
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
  readonly freeFloatDays: number;
  readonly isCritical: boolean;
  readonly remainingDurationDays: number;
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
  // Guard against misconfigured 7-day weekly-off calendars
  if (weeklyOffDays.size >= 7) return startIso;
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
  if (weeklyOffDays.size >= 7) return 0;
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

export function calculateResourceDurationDays(
  remainingQtyMicros: bigint,
  productivityPerDayMicros: bigint,
  crewCount = 1,
  fallbackDurationDays = 1,
): number {
  if (remainingQtyMicros <= 0n) return 0;
  if (productivityPerDayMicros <= 0n) return Math.max(1, fallbackDurationDays);
  const effectiveOutput = productivityPerDayMicros * BigInt(Math.max(1, crewCount));
  const days = (remainingQtyMicros + effectiveOutput - 1n) / effectiveOutput;
  return Number(days < 1n ? 1n : days);
}

export function computeCpm(
  projectOriginIso: string,
  activities: readonly CpmActivityInput[],
  dependencies: readonly CpmDependencyInput[],
  holidays: ReadonlySet<string> = new Set(),
  todayIso?: string,
  weeklyOffDays: ReadonlySet<number> = new Set([0]),
): {
  readonly items: Map<string, CpmActivityOutput>;
  readonly projectDurationDays: number;
  readonly projectCompletionForecast: string | null;
  readonly criticalPath: readonly string[];
  readonly weightedPlannedPct: number;
  readonly weightedActualPct: number;
  readonly spi: number | null;
  readonly evm: {
    readonly plannedValuePaise: string;
    readonly earnedValuePaise: string;
    readonly scheduleVariancePaise: string;
    readonly spi: number | null;
  };
} {
  if (activities.length === 0) {
    return {
      items: new Map(),
      projectDurationDays: 0,
      projectCompletionForecast: null,
      criticalPath: [],
      weightedPlannedPct: 0,
      weightedActualPct: 0,
      spi: null,
      evm: { plannedValuePaise: '0', earnedValuePaise: '0', scheduleVariancePaise: '0', spi: null },
    };
  }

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
  for (const a of activities) if (!order.includes(a.id)) order.push(a.id);

  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  const remDurMap = new Map<string, number>();
  const todayOffset = todayIso ? workingDaysBetween(projectOriginIso, todayIso, holidays, weeklyOffDays) : 0;

  for (const id of order) {
    const act = byId.get(id)!;
    const dur = Math.max(1, act.durationDays);
    const isCompleted = act.status === 'completed' || act.actualProgressBp >= 10000;

    if (isCompleted) {
      const actStartOff = act.actualStart
        ? workingDaysBetween(projectOriginIso, act.actualStart, holidays, weeklyOffDays)
        : workingDaysBetween(projectOriginIso, act.plannedStart, holidays, weeklyOffDays);
      const actFinOff = act.actualFinish
        ? workingDaysBetween(projectOriginIso, act.actualFinish, holidays, weeklyOffDays) + 1
        : actStartOff + dur;
      es.set(id, actStartOff);
      ef.set(id, Math.max(actStartOff + 1, actFinOff));
      remDurMap.set(id, 0);
      continue;
    }

    const baseOffset = workingDaysBetween(projectOriginIso, act.plannedStart, holidays, weeklyOffDays);
    let earlyStart = baseOffset;

    if (act.actualStart) {
      earlyStart = workingDaysBetween(projectOriginIso, act.actualStart, holidays, weeklyOffDays);
    } else if (todayIso && todayOffset > earlyStart) {
      // Unstarted activities cannot start before data date
      earlyStart = todayOffset;
    }

    if (act.materialReadyDate) {
      const matOffset = workingDaysBetween(projectOriginIso, act.materialReadyDate, holidays, weeklyOffDays);
      if (matOffset > earlyStart) earlyStart = matOffset;
    }

    for (const dep of preds.get(id) ?? []) {
      const pEs = es.get(dep.predecessorId) ?? 0;
      const pEf = ef.get(dep.predecessorId) ?? 1;
      if (dep.type === 'FS') earlyStart = Math.max(earlyStart, pEf + dep.lagDays);
      else if (dep.type === 'SS') earlyStart = Math.max(earlyStart, pEs + dep.lagDays);
      else if (dep.type === 'FF') earlyStart = Math.max(earlyStart, pEf + dep.lagDays - dur);
      else if (dep.type === 'SF') earlyStart = Math.max(earlyStart, pEs + dep.lagDays - dur);
    }

    let remainingDur = dur;
    if (act.plannedQtyMicros && act.plannedQtyMicros > 0n && act.productivityPerDayMicros && act.productivityPerDayMicros > 0n) {
      const remQty = act.plannedQtyMicros - (act.completedQtyMicros ?? 0n);
      remainingDur = remQty > 0n
        ? calculateResourceDurationDays(remQty, act.productivityPerDayMicros, act.crewCount ?? 1, dur)
        : 0;
    } else if (act.actualProgressBp > 0) {
      const remBp = Math.max(0, 10000 - act.actualProgressBp);
      remainingDur = Math.max(1, Math.ceil((dur * remBp) / 10000));
    }

    let earlyFinish = earlyStart + (act.actualProgressBp > 0 ? Math.max(dur, remainingDur) : dur);
    if (todayIso && todayOffset + remainingDur > earlyFinish) {
      earlyFinish = todayOffset + remainingDur;
    }

    es.set(id, earlyStart);
    ef.set(id, Math.max(earlyStart + 1, earlyFinish));
    remDurMap.set(id, remainingDur);
  }

  let projectDurationDays = 1;
  for (const v of ef.values()) if (v > projectDurationDays) projectDurationDays = v;

  const ls = new Map<string, number>();
  const lf = new Map<string, number>();
  for (const id of [...order].reverse()) {
    const aEs = es.get(id) ?? 0;
    const aEf = ef.get(id) ?? 1;
    const span = Math.max(1, aEf - aEs);
    let lateFinish = projectDurationDays;

    for (const dep of succs.get(id) ?? []) {
      const sLs = ls.get(dep.successorId) ?? projectDurationDays;
      const sLf = lf.get(dep.successorId) ?? projectDurationDays;
      if (dep.type === 'FS') lateFinish = Math.min(lateFinish, sLs - dep.lagDays);
      else if (dep.type === 'SS') lateFinish = Math.min(lateFinish, sLs - dep.lagDays + span);
      else if (dep.type === 'FF') lateFinish = Math.min(lateFinish, sLf - dep.lagDays);
      else if (dep.type === 'SF') lateFinish = Math.min(lateFinish, sLf - dep.lagDays + span);
    }
    lf.set(id, lateFinish);
    ls.set(id, lateFinish - span);
  }

  // Precompute O(1) working-day offset -> ISO date lookup for large networks (1000+ activities)
  let maxPositiveOffset = 0;
  for (const a of activities) {
    const aEs = es.get(a.id) ?? 0;
    const aEf = ef.get(a.id) ?? 1;
    if (aEs > maxPositiveOffset) maxPositiveOffset = aEs;
    if (aEf > maxPositiveOffset) maxPositiveOffset = aEf;
  }
  const offsetToIso = new Array<string>(maxPositiveOffset + 2);
  if (weeklyOffDays.size < 7) {
    const cursor = new Date(`${projectOriginIso}T00:00:00Z`);
    offsetToIso[0] = projectOriginIso;
    let w = 0;
    while (w < maxPositiveOffset) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      const iso = cursor.toISOString().slice(0, 10);
      if (!weeklyOffDays.has(cursor.getUTCDay()) && !holidays.has(iso)) {
        w += 1;
        offsetToIso[w] = iso;
      }
    }
  }
  const fastAddWorkingDays = (offset: number): string =>
    offset >= 0 && offsetToIso[offset] ? offsetToIso[offset]! : addWorkingDays(projectOriginIso, offset, holidays, weeklyOffDays);

  const items = new Map<string, CpmActivityOutput>();
  const criticalPath: string[] = [];
  let totalWeight = 0;
  let weightedPlanned = 0;
  let weightedActual = 0;
  let plannedValue = ZERO;
  let earnedValue = ZERO;
  let maxForecastFinish: string | null = null;

  for (const a of activities) {
    const aEs = es.get(a.id) ?? 0;
    const aEf = ef.get(a.id) ?? 1;
    const aLs = ls.get(a.id) ?? aEs;
    const aLf = lf.get(a.id) ?? aEf;
    const totalFloatDays = aLs - aEs;

    let freeFloatDays = totalFloatDays;
    const outgoing = succs.get(a.id) ?? [];
    if (outgoing.length > 0) {
      freeFloatDays = Infinity;
      for (const dep of outgoing) {
        const sEs = es.get(dep.successorId) ?? aEf;
        const sEf = ef.get(dep.successorId) ?? sEs + 1;
        let gap = totalFloatDays;
        if (dep.type === 'FS') gap = sEs - dep.lagDays - aEf;
        else if (dep.type === 'SS') gap = sEs - dep.lagDays - aEs;
        else if (dep.type === 'FF') gap = sEf - dep.lagDays - aEf;
        else if (dep.type === 'SF') gap = sEf - dep.lagDays - aEs;
        if (gap < freeFloatDays) freeFloatDays = gap;
      }
      if (!Number.isFinite(freeFloatDays)) freeFloatDays = totalFloatDays;
    }

    const isCompleted = a.status === 'completed' || a.actualProgressBp >= 10000;
    const isCritical = !isCompleted && totalFloatDays <= 0;
    if (isCritical) criticalPath.push(a.id);

    const forecastStart = isCompleted && a.actualStart
      ? a.actualStart
      : fastAddWorkingDays(aEs);
    const forecastFinish = isCompleted && a.actualFinish
      ? a.actualFinish
      : fastAddWorkingDays(Math.max(0, aEf - 1));

    if (!maxForecastFinish || forecastFinish > maxForecastFinish) {
      maxForecastFinish = forecastFinish;
    }

    items.set(a.id, {
      id: a.id,
      earlyStartOffset: aEs,
      earlyFinishOffset: aEf,
      lateStartOffset: aLs,
      lateFinishOffset: aLf,
      totalFloatDays,
      freeFloatDays: Math.max(0, freeFloatDays),
      isCritical,
      remainingDurationDays: remDurMap.get(a.id) ?? 0,
      forecastStart,
      forecastFinish,
    });

    const w = Math.max(1, a.weightageBp);
    totalWeight += w;
    weightedPlanned += a.plannedProgressBp * w;
    weightedActual += a.actualProgressBp * w;

    if (a.budgetPaise && a.budgetPaise > 0n) {
      plannedValue = add(plannedValue, mulRate(paise(a.budgetPaise), bp(a.plannedProgressBp), roundToPaise));
      earnedValue = add(earnedValue, mulRate(paise(a.budgetPaise), bp(a.actualProgressBp), roundToPaise));
    }
  }

  const denom10k = mulRatio(paise(BigInt(totalWeight)), ratio(10000n, 1n), roundToPaise);
  const planBp = totalWeight > 0 ? shareBasisPoints(paise(BigInt(Math.round(weightedPlanned))), denom10k) : 0;
  const actBp = totalWeight > 0 ? shareBasisPoints(paise(BigInt(Math.round(weightedActual))), denom10k) : 0;
  const weightedPlannedPct = Number(toRupeeString(paise(BigInt(planBp))));
  const weightedActualPct = Number(toRupeeString(paise(BigInt(actBp))));
  const spi = planBp > 0 ? Number(toRupeeString(roundToPaise(BigInt(shareBasisPoints(paise(BigInt(actBp)), paise(BigInt(planBp)))), 100n))) : null;
  const evmSpi = plannedValue > 0n ? Number(toRupeeString(roundToPaise(BigInt(shareBasisPoints(earnedValue, plannedValue)), 100n))) : null;

  return {
    items,
    projectDurationDays,
    projectCompletionForecast: maxForecastFinish,
    criticalPath,
    weightedPlannedPct,
    weightedActualPct,
    spi,
    evm: {
      plannedValuePaise: toWire(plannedValue),
      earnedValuePaise: toWire(earnedValue),
      scheduleVariancePaise: toWire(sub(earnedValue, plannedValue)),
      spi: evmSpi,
    },
  };
}
