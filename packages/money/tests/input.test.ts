import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  MoneyInputError,
  parsePercentToBasisPoints,
  parseQuantityToParts,
  parseRupeesToWire,
  parseWholeNumber,
  parseWholePercent,
} from '../src/input.js';
import { formatIndianRupees } from '../src/format.js';

/**
 * These exist so that `eslint.config.mjs` can ban `Number`, `parseInt` and
 * `parseFloat` under `apps/` outright. A ban with no alternative gets worked
 * around; the alternative has to land first.
 *
 * The assertion that carries the file is the round trip: rupees typed, sent as
 * paise, formatted back, identical. `Number("1234.56") * 100` is
 * `123455.99999999999`, so a float implementation fails it at the fourth case.
 */

describe('parseRupeesToWire', () => {
  it.each([
    ['50', '5000'],
    ['0', '0'],
    ['0.01', '1'],
    ['1234.56', '123456'],
    ['1,23,456.78', '12345678'],
    ['123456.7', '12345670'],
    ['-12.5', '-1250'],
    ['  1,000.00  ', '100000'],
    ['.5', '50'],
    ['1.', '100'],
    ['007', '700'],
    ['-0', '0'],
    // A PASTED AMOUNT ARRIVES DECORATED. `₹50` was on the refusal list below
    // until it cost a feature: the approval-chain editor prefilled a ceiling
    // with the symbol and the chain could then never be saved. The symbol is a
    // decoration on a number, so it is stripped where a symbol can appear —
    // and `'12 34'` stays on the refusal list, which is what shows the strip
    // is anchored rather than a blanket whitespace removal.
    ['₹50', '5000'],
    ['₹1,80,000.00', '18000000'],
    ['-₹50.00', '-5000'],
    ['1,000.00 ₹', '100000'],
    ['₹\u00A0250', '25000'],
  ])('parses %o as %o paise', (typed, wire) => {
    expect(parseRupeesToWire(typed)).toBe(wire);
  });

  it('is exact where a float is not', () => {
    // Number('1234.56') * 100 === 123455.99999999999, and Math.round hides it
    // for this value while failing for others. The string shift cannot.
    expect(parseRupeesToWire('1234.56')).toBe('123456');
    expect(parseRupeesToWire('8.29')).toBe('829');
  });

  it.each(['', '   ', 'abc', '12.345', '1e5', '12-3', '1..2', '-', '12 34', '5₹0'])(
    'refuses %o rather than coercing it to zero',
    (bad) => {
      expect(() => parseRupeesToWire(bad)).toThrow(MoneyInputError);
    },
  );

  it('refuses more precision than paise, rather than rounding it silently', () => {
    expect(() => parseRupeesToWire('10.005')).toThrow(/more precision/);
  });

  it('round-trips through the formatter for any amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 18n }), (paise) => {
        const typed = formatIndianRupees(paise.toString(10)).replace('₹', '');
        expect(parseRupeesToWire(typed)).toBe(paise.toString(10));
      }),
    );
  });
});

describe('the Indian ways of writing an amount (D-04)', () => {
  it.each([
    ['5,000/-', '500000'],
    ['Rs. 5000', '500000'],
    ['Rs.5000', '500000'],
    ['rs 145.50', '14550'],
    ['RS. 1,000/-', '100000'],
    ['INR 2,50,000.00', '25000000'],
    ['inr50', '5000'],
    ['145.50/-', '14550'],
    ['₹5,000/-', '500000'],
    ['-Rs. 50', '-5000'],
    ['  Rs. 40,000/-  ', '4000000'],
  ])('reads %o as %o paise: the decoration says only that it is rupees', (typed, wire) => {
    expect(parseRupeesToWire(typed, 'Amount')).toBe(wire);
  });

  it.each(['2.5 lakh', '1 crore', 'ten lakh', '4.72 lakh', '25 lakh', '29.6 L', '2.5k', 'abc', 'Rsx5', 'Rs -50', '5,000/- only', '/-'])(
    'refuses %o, saying how to type the amount, with an example in figures',
    (typed) => {
      expect(() => parseRupeesToWire(typed, 'Amount')).toThrow(
        new MoneyInputError(`Amount: "${typed}" is not a number. Type the amount in figures, for example 2,50,000.00`),
      );
    },
  );

  it('says how to type a quantity too', () => {
    for (const typed of ['12.5 sqft', '1 lakh', 'ten'])
      expect(() => parseQuantityToParts(typed, 'Quantity')).toThrow(
        new MoneyInputError(`Quantity: "${typed}" is not a number. Type the quantity in figures, for example 12.5`),
      );
  });

  it('takes no rupee decoration on a quantity, a whole number or a rate', () => {
    expect(() => parseQuantityToParts('Rs. 5')).toThrow(MoneyInputError);
    expect(() => parseWholeNumber('5/-')).toThrow(MoneyInputError);
    expect(() => parsePercentToBasisPoints('Rs. 18')).toThrow(MoneyInputError);
  });

  it('a decoration never changes the figure it decorates', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.constantFrom('Rs. ', 'Rs.', 'Rs ', 'INR ', 'inr', '₹', ''),
        fc.constantFrom('/-', ' /-', ''),
        (paise, before, after) => {
          const figure = formatIndianRupees(paise.toString(10)).replace('₹', '');
          expect(parseRupeesToWire(`${before}${figure}${after}`)).toBe(paise.toString(10));
        },
      ),
    );
  });
});

describe('a percentage written with its sign (D-04)', () => {
  it.each([
    ['18%', 1800],
    ['18 %', 1800],
    ['0.75%', 75],
    ['6%', 600],
  ])('reads %o as %i bp', (typed, bp) => {
    expect(parsePercentToBasisPoints(typed)).toBe(bp);
  });

  it.each([
    ['50%', 50],
    ['50', 50],
    ['0%', 0],
  ])('reads a whole percentage %o as %i', (typed, value) => {
    expect(parseWholePercent(typed, 'Probability')).toBe(value);
  });

  it('refuses what is still not a percentage', () => {
    expect(() => parsePercentToBasisPoints('18%%')).toThrow(MoneyInputError);
    expect(() => parsePercentToBasisPoints('%18')).toThrow(MoneyInputError);
    // refused as parseWholeNumber refuses a decimal: the field holds no decimal places
    expect(() => parseWholePercent('50.5%', 'Probability')).toThrow(/^Probability: "50\.5%" has more precision than this field holds \(0 decimal places\)$/);
    expect(() => parseWholeNumber('50%', 'Probability')).toThrow(MoneyInputError);
  });
});

describe('parseQuantityToParts', () => {
  it.each([
    ['12.375', 12, 375_000],
    ['108', 108, 0],
    ['0.000001', 0, 1],
    ['1,000.5', 1000, 500_000],
    ['0', 0, 0],
  ])('parses %o as %i and %i millionths', (typed, whole, millionths) => {
    expect(parseQuantityToParts(typed)).toEqual({
      quantityWhole: whole,
      quantityMillionths: millionths,
    });
  });

  it('refuses a seventh decimal rather than truncating it', () => {
    expect(() => parseQuantityToParts('1.0000001')).toThrow(/more precision/);
  });

  it('refuses a negative quantity', () => {
    expect(() => parseQuantityToParts('-1')).toThrow(MoneyInputError);
  });
});

describe('parseWholeNumber', () => {
  it.each([
    ['12', 12],
    ['0', 0],
    ['-3', -3],
    ['1,000', 1000],
  ])('parses %o as %i', (typed, value) => {
    expect(parseWholeNumber(typed)).toBe(value);
  });

  it('refuses a decimal rather than truncating it, unlike parseInt', () => {
    // parseInt('12.9') is 12 and reports no problem.
    expect(() => parseWholeNumber('12.9')).toThrow(MoneyInputError);
  });

  it('refuses a value too large to send exactly', () => {
    // Number('9007199254740993') is 9007199254740992 — silently off by one.
    expect(() => parseWholeNumber('9007199254740993')).toThrow(/too large/);
  });
});

describe('parsePercentToBasisPoints', () => {
  it.each([
    ['18', 1800],
    ['0.1', 10],
    ['0.75', 75],
    ['100', 10_000],
    ['0', 0],
    ['6', 600],
  ])('parses %o%% as %i bp', (typed, bp) => {
    expect(parsePercentToBasisPoints(typed)).toBe(bp);
  });

  it('refuses a rate finer than a basis point', () => {
    // 10.608% is a real Sec 195 composite. It is not an integer number of
    // basis points, so it belongs in an exact Ratio decided server-side.
    expect(() => parsePercentToBasisPoints('10.608')).toThrow(/more precision/);
  });

  it('refuses a negative rate', () => {
    expect(() => parsePercentToBasisPoints('-1')).toThrow(MoneyInputError);
  });
});

describe('a comma goes where grouping puts one (D-01)', () => {
  it.each([
    ['1,000', '100000'],
    ['12,345', '1234500'],
    ['1,23,456', '12345600'],
    ['12,34,567.50', '123456750'],
    ['1,00,00,000', '1000000000'],
    ['1,234,567', '123456700'],
    ['123,456,789.25', '12345678925'],
    ['-1,000.50', '-100050'],
    ['123,456.50', '12345650'],
    ['₹1,80,000.00', '18000000'],
  ])('reads %s as grouped', (typed, wire) => {
    expect(parseRupeesToWire(typed)).toBe(wire);
  });

  it.each(['12,5', '2500,50', '45000,75', '500,50', '1,00,00', '245,375', '1000,000', ',500', '500,', '1,,000', '10.5,0', '50000,00', '1,0000', '0,250', '0,500', '00,500'])(
    'refuses %s, and says what to use instead',
    (typed) => {
      expect(() => parseRupeesToWire(typed, 'Claim')).toThrow(new MoneyInputError('Claim: use a point for decimals'));
    },
  );

  it('leaves what is not a number to the sentence that says so, with how to type it', () => {
    expect(() => parseRupeesToWire('50,000/=', 'Claim')).toThrow(
      new MoneyInputError('Claim: "50,000/=" is not a number. Type the amount in figures, for example 2,50,000.00'),
    );
    expect(() => parseQuantityToParts('12,5.5', 'Quantity')).toThrow('use a point for decimals');
  });

  it('holds for a quantity, where a decimal comma multiplied by ten', () => {
    expect(() => parseQuantityToParts('12,5')).toThrow('use a point for decimals');
    expect(() => parseQuantityToParts('0,250')).toThrow('use a point for decimals');
    expect(parseQuantityToParts('1,000.5')).toEqual({ quantityWhole: 1000, quantityMillionths: 500_000 });
  });

  it('never takes a grouping for anything but the digits it groups', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1000, max: 99_99_99_999 }), (n) => {
        const digits = String(n);
        const last3 = digits.slice(-3);
        const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
        expect(parseRupeesToWire(`${rest},${last3}`)).toBe(`${digits}00`);
      }),
    );
  });
});

describe('what does not fit a column is refused, naming the field (CF-RG-28)', () => {
  it('stops an amount at what a bigint holds', () => {
    expect(parseRupeesToWire('92233720368547758.07')).toBe('9223372036854775807');
    expect(() => parseRupeesToWire('92233720368547758.08', 'Claim')).toThrow(new MoneyInputError('Claim: "92233720368547758.08" is too large an amount'));
    expect(() => parseRupeesToWire('999999999999999999', 'Claim')).toThrow('too large');
  });

  it('stops a quantity at what its millionths hold', () => {
    expect(parseQuantityToParts('9223372036853').quantityWhole).toBe(9_223_372_036_853);
    expect(() => parseQuantityToParts('9223372036854', 'Quantity')).toThrow('Quantity: "9223372036854" is too large to be a quantity');
  });
});
