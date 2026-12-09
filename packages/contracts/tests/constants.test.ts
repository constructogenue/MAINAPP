import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as constants from '../src/constants.js';
import { ACTIONS, MODULES, TERM_OPTIONS } from '../src/index.js';

/**
 * `@cog/contracts/constants` is what client code imports, so it must reach no
 * zod: following its imports through the source, no module on the way names
 * `zod` (later-list item 15). A constant moved back into a module that builds
 * schemas fails here, before it puts the validation library back in the browser.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1] ?? '');
}

describe('the constants entry point', () => {
  it('reaches no zod through anything it imports', () => {
    const seen = new Set<string>();
    const stack = [join(SRC, 'constants.ts')];
    const outside: string[] = [];
    while (stack.length > 0) {
      const file = stack.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of importsOf(file)) {
        if (spec.startsWith('.')) stack.push(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
        else outside.push(`${file.slice(SRC.length)} imports ${spec}`);
      }
    }
    expect(outside).toEqual([]);
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it('offers the same values as the main entry', () => {
    expect(constants.ACTIONS).toBe(ACTIONS);
    expect(constants.MODULES).toBe(MODULES);
    expect(constants.TERM_OPTIONS).toBe(TERM_OPTIONS);
  });
});
