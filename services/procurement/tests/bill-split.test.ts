import { describe, expect, it } from 'vitest';
import { fromWire } from '@cog/money';
import { gstExceedsOrderRates } from '../src/domain/bill-split.js';

const check = (taxable: string, gst: string, rateBp: number): boolean => gstExceedsOrderRates(fromWire(taxable), fromWire(gst), rateBp);

describe('a bill split against its order’s highest line rate (RPT-F-7)', () => {
  it('refuses a zero taxable value with the whole claim as GST, which zeroed the vendor’s TDS', () => {
    expect(check('0', '5900000', 1800)).toBe(true);
  });

  it('allows GST at the rate, on ₹50,000 at 18%', () => {
    expect(check('5000000', '900000', 1800)).toBe(false);
  });

  it('allows one rupee over the rate for an invoice’s rounding, and refuses a paisa more', () => {
    expect(check('5000000', '900100', 1800)).toBe(false);
    expect(check('5000000', '900101', 1800)).toBe(true);
  });

  it('allows less GST than the rate gives, down to none: an unregistered vendor charges none', () => {
    expect(check('5900000', '0', 1800)).toBe(false);
    expect(check('5000000', '250000', 1800)).toBe(false);
  });

  it('an order with no GST on its lines says nothing about the rate: GST may not pass the taxable value', () => {
    expect(check('5000000', '900000', 0)).toBe(false);
    expect(check('2950000', '2950000', 0)).toBe(false);
    expect(check('2950000', '2950101', 0)).toBe(true);
    // the defect itself is refused there too
    expect(check('0', '5900000', 0)).toBe(true);
  });
});
