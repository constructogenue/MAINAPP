import { describe, expect, it } from 'vitest';
import { vendorAnswer } from '../lib/vendor-answer';

/**
 * What staff read of a vendor's answer to an order (CF-PO-07), the day in India: 2026-11-25T20:00Z is 26 November there.
 */
const at = '2026-11-25T20:00:00.000Z';
const answer = (decision: 'accepted' | 'rejected', remarks: string) => ({
  vendorName: 'Sahyadri Fabricators',
  vendorAcceptance: { decision, remarks, decidedAt: at },
});

describe('vendorAnswer', () => {
  it('names the vendor who accepted, and the day', () => {
    expect(vendorAnswer(answer('accepted', ''))).toBe('Accepted by Sahyadri Fabricators on 2026-11-26');
  });

  it('gives a rejection the vendor’s remarks, without a full stop of theirs before the ", on"', () => {
    expect(vendorAnswer(answer('rejected', 'Plywood rate revised'))).toBe('Rejected by the vendor: Plywood rate revised, on 2026-11-26');
    expect(vendorAnswer(answer('rejected', ' Plywood rate revised. '))).toBe('Rejected by the vendor: Plywood rate revised, on 2026-11-26');
    expect(vendorAnswer(answer('rejected', '   '))).toBe('Rejected by the vendor on 2026-11-26');
  });

  it('says nothing while the vendor has not answered', () => {
    expect(vendorAnswer({ vendorName: 'Sahyadri Fabricators', vendorAcceptance: null })).toBeNull();
  });
});
