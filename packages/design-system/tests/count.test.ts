import { describe, expect, it } from 'vitest';
import { unitFor } from '../src/count.js';

describe('unitFor (CF-RG-31)', () => {
  it('gives one its singular and every other count the plural', () => {
    expect(unitFor(1, 'projects')).toBe('project');
    expect(unitFor(1, 'leads')).toBe('lead');
    expect(unitFor(1, 'surveys')).toBe('survey');
    expect(unitFor(1, 'entries')).toBe('entry');
    expect(unitFor(1, 'batches')).toBe('batch');
    expect(unitFor(0, 'projects')).toBe('projects');
    expect(unitFor(2, 'projects')).toBe('projects');
  });

  it('reads an irregular plural: people are a person when there is one', () => {
    expect(unitFor(1, 'people')).toBe('person');
    expect(unitFor(1, 'People')).toBe('Person');
    expect(unitFor(0, 'people')).toBe('people');
    expect(unitFor(3, 'people')).toBe('people');
  });

  it('leaves a word that is not a plural alone', () => {
    expect(unitFor(1, 'status')).toBe('status');
    expect(unitFor(1, 'address')).toBe('address');
  });
});
