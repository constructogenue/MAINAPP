import { describe, expect, it } from 'vitest';
import { checkEmployeeAvailability, type TxLike } from '../src/application/employees.js';

describe('HRMS Availability & Leave Conflict', () => {
  it('detects approved leave conflict and active schedule workload', async () => {
    const fakeTx: TxLike = {
      query: async (sql: string) => {
        if (sql.includes('FROM hrms.employees')) {
          return [{ id: 'emp-1', full_name: 'Aarav Sharma', employment_status: 'active' }] as never;
        }
        if (sql.includes('FROM hrms.leave_requests')) {
          return [{ startDate: '2026-12-15', endDate: '2026-12-16', status: 'approved' }] as never;
        }
        if (sql.includes('FROM hrms.holiday_calendars')) {
          return [] as never;
        }
        if (sql.includes('FROM projects.schedule_activities')) {
          return [{ cnt: 3 }] as never;
        }
        return [] as never;
      },
    };
    const res = await checkEmployeeAvailability(fakeTx, 'emp-1', '2026-12-15', '2026-12-16');
    expect(res.eligible).toBe(true);
    expect(res.leaves).toHaveLength(1);
    expect(res.overlappingActivities).toBe(3);
  });
});
