import { describe, expect, it } from 'vitest';
import { billStateWord, placeOfSupplyWord } from '../lib/export-words';

describe('billStateWord: a bill as the Bills list words it (O-15)', () => {
  const today = '2026-11-17';
  it('is Paid once it has a paid date, whatever its state', () => {
    expect(billStateWord({ state: 'acknowledged', paidOn: '2026-11-01', dueOn: '2026-10-01' }, today)).toBe('Paid');
  });
  it('is Due or Overdue once acknowledged, by its due day against today', () => {
    expect(billStateWord({ state: 'acknowledged', paidOn: null, dueOn: '2026-11-17' }, today)).toBe('Due');
    expect(billStateWord({ state: 'acknowledged', paidOn: null, dueOn: '2026-11-18' }, today)).toBe('Due');
    expect(billStateWord({ state: 'acknowledged', paidOn: null, dueOn: '2026-11-16' }, today)).toBe('Overdue');
    expect(billStateWord({ state: 'acknowledged', paidOn: null, dueOn: null }, today)).toBe('Due');
  });
  it('is Returned for a returned bill and To acknowledge for one not yet taken', () => {
    expect(billStateWord({ state: 'returned', paidOn: null, dueOn: null }, today)).toBe('Returned');
    expect(billStateWord({ state: 'received', paidOn: null, dueOn: null }, today)).toBe('To acknowledge');
  });
});

describe('placeOfSupplyWord: a state code with the state it names', () => {
  it('names the state with its code', () => {
    expect(placeOfSupplyWord('27')).toBe('Maharashtra (27)');
    expect(placeOfSupplyWord('29')).toBe('Karnataka (29)');
  });
  it('writes a code it does not know as the code alone', () => {
    expect(placeOfSupplyWord('98')).toBe('98');
    expect(placeOfSupplyWord('')).toBe('');
  });
});
