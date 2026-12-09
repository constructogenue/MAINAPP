import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A `'use server'` file exports async functions and types, nothing else.
 *
 * Next refuses a server-action module that exports anything else — but at
 * run time, on the first action posted from a page that imports it, not at
 * build. `purchase-orders/actions.ts` exported one constant
 * (`APPROVAL_IDLE`), every build and type check passed, and every action on
 * the Orders screens crashed with "A "use server" file can only export async
 * functions, found object." (CF-NEW-02). So this reads the source the way the
 * runtime will.
 *
 * It walks all four apps: the rule is Next's, and the other three have
 * server-action files of their own. Nothing is imported across apps; the
 * files are only read.
 */

const APPS = join(import.meta.dirname, '..', '..');
const REPO = join(APPS, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', '.next', 'dist'].includes(entry.name)) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** The source with its leading comments and blank lines removed: a directive may follow a comment. */
function afterLeadingComments(source: string): string {
  let rest = source;
  for (;;) {
    const trimmed = rest.replace(/^\s+/, '');
    if (trimmed.startsWith('//')) rest = trimmed.slice(trimmed.indexOf('\n') === -1 ? trimmed.length : trimmed.indexOf('\n'));
    else if (trimmed.startsWith('/*')) rest = trimmed.slice(trimmed.indexOf('*/') + 2);
    else return trimmed;
  }
}

const isServerModule = (source: string): boolean => /^['"]use server['"]/.test(afterLeadingComments(source));

const toKey = (file: string): string => relative(REPO, file).split('\\').join('/');

const serverFiles = readdirSync(APPS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) =>
    ['app', 'lib'].flatMap((sub) => {
      try {
        return walk(join(APPS, d.name, sub));
      } catch {
        return [];
      }
    }),
  )
  .filter((file) => isServerModule(readFileSync(file, 'utf8')));

/** Every `export …` statement that is not an async function or a type-only export. */
function offending(source: string): string[] {
  return source
    .split('\n')
    .filter((line) => /^\s*export\s/.test(line))
    .map((line) => line.trim())
    .filter((line) => !/^export\s+async\s+function\s/.test(line))
    .filter((line) => !/^export\s+(type|interface)\s/.test(line))
    .filter((line) => !/^export\s+type\s*\{/.test(line));
}

describe("'use server' files", () => {
  it('are the same set git finds by its own search, so the walk misses none', () => {
    // An independent count: every file under an app's app/ or lib/ with the
    // directive at the start of a line. The walk above must find exactly
    // these, or a file has slipped past the check below. `--untracked` so a
    // new file not yet added is held to the rule too.
    const fromGit = execFileSync('git', ['grep', '--untracked', '-l', '-E', "^['\"]use server['\"]", '--', 'apps'], {
      cwd: REPO,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((l) => /^apps\/[^/]+\/(app|lib)\/.*\.tsx?$/.test(l))
      .sort();
    expect(fromGit.length).toBeGreaterThan(0);
    expect(serverFiles.map(toKey).sort()).toEqual(fromGit);
  });

  it.each(serverFiles.map((f) => [toKey(f), f]))('%s exports only async functions and types', (_name, file) => {
    expect(offending(readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('catches every export form Next refuses, and passes the ones it allows', () => {
    const source = [
      "'use server';",
      'export const APPROVAL_IDLE = { ok: null };',
      'export { helper };',
      'export default {};',
      'export enum Kind { A }',
      '  export let indented = 1;',
      'export async function allowed() {}',
      'export type Allowed = string;',
      'export interface AlsoAllowed { a: string }',
      'export type { Imported } from "./x";',
    ].join('\n');
    expect(offending(source)).toEqual([
      'export const APPROVAL_IDLE = { ok: null };',
      'export { helper };',
      'export default {};',
      'export enum Kind { A }',
      'export let indented = 1;',
    ]);
  });

  it('sees a directive that follows a leading comment', () => {
    expect(isServerModule("// server actions for the list\n/* more */\n'use server';\nexport async function a() {}")).toBe(true);
    expect(isServerModule("'use client';\nexport function A() {}")).toBe(false);
  });
});
