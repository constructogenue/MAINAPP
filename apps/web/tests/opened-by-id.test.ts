import { describe, expect, it } from 'vitest';
import type { Loaded } from '@cog/design-system';
import { openedById } from '../lib/opened-by-id';

const ID = '7b2f0c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b';
const record = { id: ID, projectId: 'p-1' };

/** A read that answers `answer`, and counts how often it was asked. */
function reader<T>(answer: Loaded<T>): { read: () => Promise<Loaded<T>>; asked: () => number } {
  let n = 0;
  return {
    read: () => {
      n += 1;
      return Promise.resolve(answer);
    },
    asked: () => n,
  };
}

describe('the record an address names, read by its id (CF-MNY-08)', () => {
  it('is the record the API answers', async () => {
    const r = reader({ kind: 'ok', data: record });
    expect(await openedById(ID, r.read)).toEqual({ kind: 'ok', data: record });
    expect(r.asked()).toBe(1);
  });

  it('is none for an id that cannot be one, and nothing is sent', async () => {
    const r = reader({ kind: 'ok', data: record });
    for (const id of ['', 'not-a-uuid', `${ID}x`, ID.slice(1)]) expect(await openedById(id, r.read), id).toEqual({ kind: 'ok', data: null });
    expect(r.asked()).toBe(0);
  });

  it('takes an id in capitals, as the API does', async () => {
    const r = reader({ kind: 'ok', data: record });
    expect(await openedById(ID.toUpperCase(), r.read)).toEqual({ kind: 'ok', data: record });
  });

  it('is none when the API answers not found: another tenant’s, or outside the caller’s projects', async () => {
    const r = reader<typeof record>({ kind: 'refused', error: { code: 'NOT_FOUND', message: 'Not here.', requestId: 'r-1' } });
    expect(await openedById(ID, r.read)).toEqual({ kind: 'ok', data: null });
  });

  it('passes on any other refusal, and an API that did not answer, for the page to say', async () => {
    const limited = { kind: 'refused', error: { code: 'RATE_LIMITED', message: 'Too many requests.', requestId: 'r-2' } } as const;
    expect(await openedById(ID, reader<typeof record>(limited).read)).toEqual(limited);
    const forbidden = { kind: 'refused', error: { code: 'FORBIDDEN', message: 'You cannot see payments.', requestId: 'r-3' } } as const;
    expect(await openedById(ID, reader<typeof record>(forbidden).read)).toEqual(forbidden);
    expect(await openedById(ID, reader<typeof record>({ kind: 'unreachable' }).read)).toEqual({ kind: 'unreachable' });
  });

  it('is none when the page will not keep it: inside a project, another project’s record', async () => {
    const r = reader({ kind: 'ok', data: record });
    expect(await openedById(ID, r.read, (x) => x.projectId === 'p-2')).toEqual({ kind: 'ok', data: null });
    expect(await openedById(ID, r.read, (x) => x.projectId === 'p-1')).toEqual({ kind: 'ok', data: record });
  });
});
