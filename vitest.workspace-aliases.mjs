import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every workspace package, aliased to its SOURCE. (TOOLING-DEFECTS defect 8.)
 *
 * Plain `.mjs`, so Node loads it natively when a `vitest.config.ts` imports it (a `.ts` here was loaded as CommonJS
 * first and warned before vite bundled it), and so `typecheck:scripts` checks it.
 *
 * Every workspace package declares `"main": "./dist/index.js"`, so an import
 * by package name — `@cog/contracts` from inside `services/identity`, say —
 * resolves to the BUILT copy. A source edit therefore changes nothing a suite
 * run directly tests. `pnpm verify` builds before it tests, so the gate is
 * honest; the iteration loop is not. It gave one session a false pass on a value
 * deliberately broken to check a test could fail (2026-09-04, host), and another
 * a mutation check that missed two of three cases because identity's isolation
 * suite read a contracts build from before the change under test (2026-11-04).
 *
 * The aliases are DISCOVERED, not listed: naming each package would reproduce
 * defect 6, where a literal list silently stopped covering new entries.
 *
 * `self` is the package the suite belongs to. Its tests import it by relative
 * path, and aliasing it to its own source as well would load it twice.
 *
 * Each alias matches the bare package name EXACTLY. Vite's string-key alias also
 * rewrites `name/…`, which would send a subpath export such as
 * `@cog/contracts/constants` to `…/src/index.ts/constants`; an exact match lets a
 * subpath resolve through the package's own `exports` instead.
 */
/**
 * @param {string} self the package the suite belongs to
 * @returns {Array<{ find: RegExp; replacement: string }>}
 */
export function workspaceAliases(self) {
  const root = import.meta.dirname;
  /** @type {Array<{ find: RegExp; replacement: string }>} */
  const alias = [];
  for (const group of ['services', 'packages']) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = join(dir, entry.name, 'package.json');
      const source = join(dir, entry.name, 'src', 'index.ts');
      if (!existsSync(manifest) || !existsSync(source)) continue;
      const name = /** @type {{ name?: string }} */ (JSON.parse(readFileSync(manifest, 'utf8'))).name;
      if (name === undefined || name === self) continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      alias.push({ find: new RegExp(`^${escaped}$`), replacement: source });
    }
  }
  // A guard on the guard: if discovery silently found nothing (a moved
  // directory, a renamed `src/index.ts`), every import would fall back to
  // `dist/` and the config would go on looking like it worked.
  if (alias.length < 10) {
    throw new Error(
      `workspace alias discovery found only ${String(alias.length)} packages; ` +
        'the suite would silently fall back to testing dist/. Check services/ and packages/.',
    );
  }
  return alias;
}
