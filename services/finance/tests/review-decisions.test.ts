import { describe, expect, it } from 'vitest';
import { decidePaymentRequestInput, type TenantContext } from '@cog/contracts';
import { decidePaymentRequest } from '../src/application/payment-requests.js';

const ctx = { principal: { id: 'actor' } } as TenantContext;
const valid = { decision: 'approve', approvedAmount: '7500', tdsAmount: '500', expectedStage: 'finance' } as const;
function fixture(stage = 'finance') {
  const writes: unknown[][] = [];
  return {
    writes,
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      if (sql.includes('FOR UPDATE')) return [{ stage, requested_amount: '10000', tds_amount: '300' }] as unknown as T[];
      writes.push([...(params ?? [])]);
      return [];
    },
  };
}

describe('Payment request decisions', () => {
  it('records gross approval and TDS with the acting principal', async () => {
    const tx = fixture();
    await decidePaymentRequest(tx, ctx, 'id', valid, ['finance']);
    expect(tx.writes[0]?.slice(0, 5)).toEqual(['id', 'director', 'actor', '7500', '500']);
    expect(JSON.parse(String(tx.writes[0]?.[5]))).toMatchObject([{ actor: 'actor', decision: 'approve', stage: 'finance' }]);
  });

  it('records the reason on rejection', async () => {
    const tx = fixture();
    await decidePaymentRequest(tx, ctx, 'id', { expectedStage: 'finance', decision: 'reject', reason: 'Wrong bill' }, ['finance']);
    expect(tx.writes[0]?.[1]).toBe('rejected');
    expect(String(tx.writes[0]?.[5])).toContain('Wrong bill');
  });

  it.each(['remitted', 'approved', 'rejected', 'director'])('rejects a stale decision at %s', async (stage) => {
    const tx = fixture(stage);
    await decidePaymentRequest(tx, ctx, 'id', valid, ['admin']);
    expect(tx.writes).toHaveLength(0);
  });

  it('rejects wrong roles and excess approvals', async () => {
    const tx = fixture();
    await decidePaymentRequest(tx, ctx, 'id', valid, ['proc']);
    await decidePaymentRequest(tx, ctx, 'id', { ...valid, approvedAmount: '11000' }, ['finance']);
    expect(tx.writes).toHaveLength(0);
  });

  it('requires valid amounts or a nonblank rejection reason', () => {
    expect(decidePaymentRequestInput.safeParse(valid).success).toBe(true);
    for (const extra of [{ tdsAmount: '7501' }, { approvedAmount: '0' }, { approvedAmount: 'bad' }, { decision: 'reject', reason: '  ' }]) {
      expect(decidePaymentRequestInput.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
  });
});
