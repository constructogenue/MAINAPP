import { describe, expect, it } from 'vitest';
import { lookupPages } from '../lib/lookup-pages';

describe('payment lookup pages', () => {
  it('includes records beyond the first 200', async () => {
    const result = await lookupPages(async (query) => ({
      kind: 'ok',
      data: query['cursor'] === 'next'
        ? { items: [201], nextCursor: null }
        : { items: Array.from({ length: 200 }, (_, i) => i + 1), nextCursor: 'next' },
    }));
    expect(result.kind === 'ok' && result.data.items[200]).toBe(201);
  });
  it('does not show partial results on failure', async () => {
    const result = await lookupPages(async (query) => query['cursor']
      ? { kind: 'unreachable' }
      : { kind: 'ok', data: { items: [1], nextCursor: 'next' } });
    expect(result.kind).toBe('unreachable');
  });
  it('stops if a cursor repeats', async () => {
    const result = await lookupPages(async () => ({
      kind: 'ok', data: { items: [1], nextCursor: 'same' },
    }));
    expect(result.kind).toBe('unreachable');
  });
});
