import { describe, expect, it } from 'vitest';
import { calculateResourceDurationDays, computeCpm } from '../src/domain/cpm.js';

describe('Enterprise CPM & Resource Scheduling Regression Suite', () => {
  it('calculates resource-based duration from remaining quantity and crew productivity', () => {
    // 5,000 sqft / 500 sqft per day = 10 working days
    expect(calculateResourceDurationDays(5_000_000_000n, 500_000_000n, 1)).toBe(10);
    // 2 crews -> 5 working days
    expect(calculateResourceDurationDays(5_000_000_000n, 500_000_000n, 2)).toBe(5);
  });

  it('preserves completed historical actual dates regardless of later data dates', () => {
    const res = computeCpm(
      '2026-11-02',
      [
        {
          id: 'done-1',
          plannedStart: '2026-11-02',
          plannedFinish: '2026-11-05',
          actualStart: '2026-11-02',
          actualFinish: '2026-11-04',
          durationDays: 4,
          actualProgressBp: 10000,
          plannedProgressBp: 10000,
          weightageBp: 100,
          status: 'completed',
        },
      ],
      [],
      new Set(),
      '2026-12-18',
    );
    const out = res.items.get('done-1')!;
    expect(out.forecastStart).toBe('2026-11-02');
    expect(out.forecastFinish).toBe('2026-11-04');
    expect(out.isCritical).toBe(false);
    expect(out.remainingDurationDays).toBe(0);
  });

  it('propagates delayed critical predecessors and partial completion to successor forecasts', () => {
    const res = computeCpm(
      '2026-12-01',
      [
        {
          id: 'A',
          plannedStart: '2026-12-01',
          plannedFinish: '2026-12-05',
          durationDays: 5,
          actualProgressBp: 2000, // 20% done -> 4 days remaining from 2026-12-18
          plannedProgressBp: 10000,
          weightageBp: 100,
          status: 'in_progress',
        },
        {
          id: 'B',
          plannedStart: '2026-12-06',
          plannedFinish: '2026-12-10',
          durationDays: 5,
          actualProgressBp: 0,
          plannedProgressBp: 0,
          weightageBp: 100,
          status: 'not_started',
        },
      ],
      [{ predecessorId: 'A', successorId: 'B', type: 'FS', lagDays: 0 }],
      new Set(),
      '2026-12-18',
    );
    const a = res.items.get('A')!;
    const b = res.items.get('B')!;
    expect(a.forecastFinish > '2026-12-18').toBe(true);
    expect(b.forecastStart > a.forecastFinish).toBe(true);
    expect(res.criticalPath).toContain('A');
    expect(res.criticalPath).toContain('B');
  });

  it('computes free float, total float, material readiness constraint, and EVM PV/EV/SPI', () => {
    const res = computeCpm(
      '2026-12-01',
      [
        {
          id: 'crit',
          plannedStart: '2026-12-01',
          plannedFinish: '2026-12-10',
          durationDays: 9,
          actualProgressBp: 5000,
          plannedProgressBp: 10000,
          weightageBp: 200,
          status: 'in_progress',
          budgetPaise: 1_000_000n,
        },
        {
          id: 'noncrit',
          plannedStart: '2026-12-01',
          plannedFinish: '2026-12-03',
          durationDays: 3,
          actualProgressBp: 0,
          plannedProgressBp: 10000,
          weightageBp: 100,
          status: 'not_started',
          materialReadyDate: '2026-12-02',
          budgetPaise: 500_000n,
        },
      ],
      [{ predecessorId: 'noncrit', successorId: 'crit', type: 'FF', lagDays: 0 }],
      new Set(),
      '2026-12-01',
    );
    expect(res.items.get('noncrit')!.totalFloatDays).toBeGreaterThan(0);
    expect(res.items.get('noncrit')!.freeFloatDays).toBeGreaterThanOrEqual(0);
    expect(res.evm.plannedValuePaise).toBe('1500000');
    expect(res.evm.earnedValuePaise).toBe('500000');
    expect(res.evm.scheduleVariancePaise).toBe('-1000000');
  });

  it('computes CPM for 1,000 linked activities in under 250ms', () => {
    const acts = Array.from({ length: 1000 }, (_, i) => ({
      id: `act-${i}`,
      plannedStart: '2026-12-01',
      plannedFinish: '2026-12-05',
      durationDays: 4,
      actualProgressBp: i < 200 ? 10000 : 0,
      plannedProgressBp: 5000,
      weightageBp: 100,
      status: i < 200 ? 'completed' : 'not_started',
    }));
    const deps = Array.from({ length: 999 }, (_, i) => ({
      predecessorId: `act-${i}`,
      successorId: `act-${i + 1}`,
      type: 'FS' as const,
      lagDays: 0,
    }));
    const t0 = performance.now();
    const out = computeCpm('2026-12-01', acts, deps, new Set(), '2026-12-18');
    const ms = performance.now() - t0;
    expect(out.items.size).toBe(1000);
    expect(ms).toBeLessThan(250);
  });
});
