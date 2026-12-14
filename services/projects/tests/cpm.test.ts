import { describe, expect, it } from 'vitest';
import { addWorkingDays, computeCpm, workingDaysBetween } from '../src/domain/cpm.js';

describe('CPM Scheduling Engine', () => {
  it('skips Sundays when adding working days', () => {
    // 2026-12-12 is Saturday; +1 working day skips Sunday 2026-12-13 -> Monday 2026-12-14
    expect(addWorkingDays('2026-12-12', 1)).toBe('2026-12-14');
    expect(workingDaysBetween('2026-12-12', '2026-12-14')).toBe(1);
  });

  it('computes critical path, float, weighted progress and SPI', () => {
    const res = computeCpm(
      '2026-12-01',
      [
        {
          id: 'A',
          plannedStart: '2026-12-01',
          plannedFinish: '2026-12-03',
          durationDays: 3,
          actualProgressBp: 10000,
          plannedProgressBp: 10000,
          weightageBp: 500,
          status: 'completed',
        },
        {
          id: 'B',
          plannedStart: '2026-12-04',
          plannedFinish: '2026-12-08',
          durationDays: 5,
          actualProgressBp: 5000,
          plannedProgressBp: 10000,
          weightageBp: 500,
          status: 'in_progress',
        },
        {
          id: 'C',
          plannedStart: '2026-12-04',
          plannedFinish: '2026-12-05',
          durationDays: 2,
          actualProgressBp: 10000,
          plannedProgressBp: 10000,
          weightageBp: 200,
          status: 'completed',
        },
      ],
      [
        { predecessorId: 'A', successorId: 'B', type: 'FS', lagDays: 0 },
        { predecessorId: 'A', successorId: 'C', type: 'FS', lagDays: 0 },
      ],
    );

    expect(res.items.get('A')?.isCritical).toBe(true);
    expect(res.items.get('B')?.isCritical).toBe(true);
    expect(res.items.get('C')?.isCritical).toBe(false);
    expect(res.items.get('C')?.totalFloatDays).toBeGreaterThan(0);
    expect(res.weightedPlannedPct).toBe(100);
    expect(res.weightedActualPct).toBe(79.17);
    expect(res.spi).toBe(0.79);
  });
});
