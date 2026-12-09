import { describe, expect, it } from 'vitest';
import { stageAmounts } from '../src/application/commercial-agreement.js';

/**
 * A payment schedule's amounts (RPT-D-26). Shares are basis points of the contract value. The last stage takes the
 * remainder only when the shares make the whole contract; short of it, each stage is its own share.
 */
describe('stageAmounts', () => {
  it('splits the whole contract exactly, the last stage taking the rounding', () => {
    // 33.33% / 33.33% / 33.34% of ₹29,60,000 (T-DB-145)
    expect(stageAmounts(296_000_000n, [3333, 3333, 3334])).toEqual(['98656800', '98656800', '98686400']);
    // a third of ₹1,00,000.01 three times: each rounded, the last takes the paisa
    expect(stageAmounts(10_000_001n, [3333, 3333, 3334])).toEqual(['3333000', '3333000', '3334001']);
  });

  it('prints each stage at its own share when the shares come to less than the whole', () => {
    // 30% and 30% of ₹30,00,000 are ₹9,00,000 each, not ₹9,00,000 and ₹21,00,000 (T-SEC-508)
    expect(stageAmounts(300_000_000n, [3000, 3000])).toEqual(['90000000', '90000000']);
    // and of ₹29,60,000 (T-DB-146)
    expect(stageAmounts(296_000_000n, [3000, 3000])).toEqual(['88800000', '88800000']);
  });

  it('has no amounts without a contract value', () => {
    expect(stageAmounts(null, [5000, 5000])).toEqual([null, null]);
  });
});
