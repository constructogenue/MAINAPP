import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Loaded } from '@cog/design-system';

const revalidatePath = vi.fn();
vi.mock('next/cache', () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

const { revalidateAfter } = await import('../lib/revalidate');

type Code = Extract<Loaded<unknown>, { kind: 'refused' }>['error']['code'];
const refusal = (code: Code): Loaded<unknown> => ({ kind: 'refused', error: { code, message: 'No.', requestId: 'r-1' } });

/**
 * An action's answer redraws its pages, except when that redraw would answer the action with a redirect to sign-in (N-12): the
 * shell's layout sends a request with no session there, and a redirect answering an action crashes the page.
 */
describe('revalidateAfter', () => {
  beforeEach(() => revalidatePath.mockClear());

  it('redraws every page named, after a write that took, and after a refusal of the write', () => {
    revalidateAfter({ kind: 'ok', data: null }, '/crm', ['/projects/[projectId]/orders/[id]', 'page']);
    expect(revalidatePath.mock.calls).toEqual([['/crm'], ['/projects/[projectId]/orders/[id]', 'page']]);
    revalidatePath.mockClear();
    revalidateAfter(refusal('CONFLICT'), '/tasks');
    expect(revalidatePath.mock.calls).toEqual([['/tasks']]);
  });

  it('redraws nothing when the request identified nobody, or the API was not reached', () => {
    for (const code of ['AUTH_REQUIRED', 'AUTH_INVALID', 'AUTH_EXPIRED', 'TENANT_NOT_RESOLVED'] as const) revalidateAfter(refusal(code), '/crm', ['/', 'layout']);
    revalidateAfter({ kind: 'unreachable' }, '/crm');
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

const APP = join(import.meta.dirname, '..', 'app');

function serverFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return serverFiles(path);
    return /\.tsx?$/.test(entry.name) && /^\s*['"]use server['"]/m.test(readFileSync(path, 'utf8')) ? [path] : [];
  });
}

/**
 * The shapes that redrew on every refusal, an ended session's included (found by review, 2026-11-24): a redraw guarded only by
 * "the API answered", or one written straight after returning on an unreachable API. Each goes through `revalidateAfter`.
 */
describe('the staff app’s server actions', () => {
  it('never redraw on a refusal except through revalidateAfter', () => {
    const offenders = serverFiles(APP).flatMap((file) => {
      const lines = readFileSync(file, 'utf8').split('\n');
      return lines.flatMap((line, i) => {
        const guardedByReached = /kind\s*!==\s*'unreachable'[^;]*revalidatePath\(/.test(line);
        const afterUnreachableReturn =
          /revalidatePath\(/.test(line) && lines.slice(i < 3 ? 0 : i - 3, i).some((before) => /kind\s*===\s*'unreachable'\)\s*return/.test(before));
        return guardedByReached || afterUnreachableReturn ? [`${relative(APP, file)}:${String(i + 1)}`] : [];
      });
    });
    expect(offenders).toEqual([]);
  });
});
