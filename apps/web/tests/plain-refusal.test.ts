import { describe, expect, it } from 'vitest';
import { MoneyInputError, parsePercentToBasisPoints, parseQuantityToParts, parseRupeesToWire, parseWholeNumber } from '@cog/money';
import { plainRefusal } from '../lib/plain-refusal';

/** The refusal the parser throws for a typed value, so the test reads what the screen reads. */
function refusalOf(parse: () => unknown): MoneyInputError {
  try {
    parse();
  } catch (error) {
    if (error instanceof MoneyInputError) return error;
    throw error;
  }
  throw new Error('the parser accepted it');
}

describe('plainRefusal (D-16)', () => {
  it('says rupees and paise for a rupee field, with what was typed and the example the field gives', () => {
    const error = refusalOf(() => parseRupeesToWire('1000.555', 'Contracted rate'));
    expect(plainRefusal(error, { 'Contracted rate': { example: '4500.13' } })).toBe(
      'Contracted rate: "1000.555" has more precision than this field holds: rupees and paise, like 4500.13',
    );
  });

  it('says rupees and paise with no example when the field gives none', () => {
    const error = refusalOf(() => parseRupeesToWire('9.999', 'Budget to'));
    expect(plainRefusal(error, { 'Budget to': {} })).toBe('Budget to: "9.999" has more precision than this field holds: rupees and paise');
  });

  it('says a whole number for a count, and no machine count of places', () => {
    const error = refusalOf(() => parseWholeNumber('1.5', 'Probability'));
    const said = plainRefusal(error, { Probability: { example: '50' } });
    expect(error.message).toMatch(/decimal places/);
    expect(said).toBe('Probability is a whole number, like 50');
    expect(said).not.toMatch(/decimal places/);
  });

  it('says the places a quantity holds when it is neither money nor a count', () => {
    const error = refusalOf(() => parseQuantityToParts('12.3456789', 'Quantity'));
    expect(plainRefusal(error, { Quantity: {} })).toBe('Quantity: "12.3456789" has more precision than this field holds: at most 6 decimal places.');
  });

  it('tells a text with no number in front how a number is typed, and says a figure with words after it is not one', () => {
    const about = refusalOf(() => parseQuantityToParts('about 12500', 'Built-up area'));
    expect(plainRefusal(about, { 'Built-up area': { example: '12500.5' } })).toBe('Built-up area: type a number, like 12500.5');
    const unit = refusalOf(() => parseQuantityToParts('12.5 sqft', 'Built-up area'));
    expect(plainRefusal(unit, { 'Built-up area': { example: '12500.5' } })).toBe('Built-up area: "12.5 sqft" is not a number. Type it in figures, like 12500.5');
    // with no example to give, the parser's sentence stands, and it says how a quantity is typed (D-04)
    expect(plainRefusal(about, { 'Built-up area': {} })).toBe(about.message);
    expect(about.message).toBe('Built-up area: "about 12500" is not a number. Type the quantity in figures, for example 12.5');
  });

  it('leaves a field it was not told about, and any other refusal, as the parser wrote it', () => {
    const precision = refusalOf(() => parseRupeesToWire('1.234', 'Cost rate'));
    expect(plainRefusal(precision, { 'Unit price': {} })).toBe(precision.message);
    const notANumber = refusalOf(() => parseRupeesToWire('abc', 'Unit price'));
    expect(plainRefusal(notANumber, { 'Unit price': {} })).toBe(notANumber.message);
    // a minus on a field it was not told about is the parser's sentence too
    const negative = refusalOf(() => parseQuantityToParts('-3', 'Quantity'));
    expect(plainRefusal(negative, { 'Unit price': {} })).toBe('Quantity: a quantity must not be negative');
  });

  it('says a minus on a quantity or a rate once, by the field: not "Quantity: a quantity must not be negative"', () => {
    const quantity = refusalOf(() => parseQuantityToParts('-3', 'Quantity'));
    expect(quantity.message).toBe('Quantity: a quantity must not be negative');
    expect(plainRefusal(quantity, { Quantity: {} })).toBe('Quantity cannot be negative');
    const area = refusalOf(() => parseQuantityToParts('-12500', 'Built-up area'));
    expect(plainRefusal(area, { 'Built-up area': { example: '12500.5' } })).toBe('Built-up area cannot be negative');
    const rate = refusalOf(() => parsePercentToBasisPoints('-6', 'Site overhead (%)'));
    expect(rate.message).toBe('Site overhead (%): a rate must not be negative');
    expect(plainRefusal(rate, { 'Site overhead (%)': { example: '6.5', percent: true } })).toBe('Site overhead (%) cannot be negative');
  });

  it('tells a percentage the places it holds, never rupees and paise', () => {
    const error = refusalOf(() => parsePercentToBasisPoints('6.125', 'Site overhead (%)'));
    expect(plainRefusal(error, { 'Site overhead (%)': { example: '6.5', percent: true } })).toBe(
      'Site overhead (%): "6.125" has more precision than this field holds: at most 2 decimal places, like 6.5.',
    );
    const words = refusalOf(() => parsePercentToBasisPoints('about six', 'Site overhead (%)'));
    expect(plainRefusal(words, { 'Site overhead (%)': { example: '6.5', percent: true } })).toBe('Site overhead (%): type a number, like 6.5');
  });

  it('names the rate analysis fields by the labels the form prints (Material (A), Labour (B))', () => {
    const labour = refusalOf(() => parseRupeesToWire('28.755', 'Labour (B)'));
    expect(plainRefusal(labour, { 'Labour (B)': { example: '4500.13' } })).toBe(
      'Labour (B): "28.755" has more precision than this field holds: rupees and paise, like 4500.13',
    );
  });
});
