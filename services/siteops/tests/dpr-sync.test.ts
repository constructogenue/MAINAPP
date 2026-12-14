import { describe, expect, it } from 'vitest';
import type { TenantContext } from '@cog/contracts';
import { reviewDprSubmission, upsertDprSubmission, type TxLike } from '../src/application/dpr-sync.js';

const CTX = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  principal: { id: '00000000-0000-0000-0000-000000000002' },
} as unknown as TenantContext;

describe('Schedule-Driven DPR Sync', () => {
  it('blocks cumulative quantity exceeding approved activity scope', async () => {
    const fakeTx: TxLike = {
      query: async (sql: string) => {
        if (sql.includes('FROM siteops.dpr_submissions')) return [];
        if (sql.includes('FROM projects.schedule_activities')) {
          return [{ planned_qty_micros: '10000000', completed_qty_micros: '8000000' }] as never;
        }
        return [] as never;
      },
    };

    await expect(
      upsertDprSubmission(fakeTx, CTX, {
        projectId: 'p-1',
        reportingDate: '2026-12-14',
        employeeId: 'e-1',
        submit: true,
        entries: [{ activityId: 'a-1', actualDailyMicros: '3000000' }],
      }),
    ).rejects.toThrow('SCOPE_EXCEEDED');
  });

  it('is idempotent when approving an already approved DPR', async () => {
    const fakeTx: TxLike = {
      query: async () => [{ id: 'sub-1', project_id: 'p-1', status: 'approved' }] as never,
    };
    const res = await reviewDprSubmission(fakeTx, CTX, 'sub-1', 'approve', '');
    expect(res).toEqual({ id: 'sub-1', status: 'approved', idempotent: true });
  });
});
