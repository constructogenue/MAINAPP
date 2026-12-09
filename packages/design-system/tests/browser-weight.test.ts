import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/**
 * What a module takes at run time, read by the compiler. Only `import type` is gone at build: under `verbatimModuleSyntax`
 * `import { type A } from 'x'` still loads `x`.
 */
function runtimeImports(text: string): string[] {
  const source = ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly !== true) out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) out.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [first] = node.arguments;
      if (first !== undefined && ts.isStringLiteralLike(first)) out.push(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Every module `start` reaches at run time, through relative imports, with what each takes: each read and parsed once. */
function reached(start: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(start)) return seen;
  const imports = runtimeImports(readFileSync(start, 'utf8'));
  seen.set(start, imports);
  for (const specifier of imports) {
    if (!specifier.startsWith('.')) continue;
    const target = resolve(dirname(start), specifier.replace(/\.jsx?$/, ''));
    const file = [`${target}.ts`, `${target}.tsx`, join(target, 'index.ts')].find((f) => existsSync(f));
    if (file !== undefined) reached(file, seen);
  }
  return seen;
}

/**
 * The walk below reads and parses every module `src/index.ts` reaches (38 files, 260 KB, 2026-11-26) in one synchronous
 * loop: 38 local reads and the compiler's parser, no timer, no event, no process. Parsing each file twice, it took 150 ms
 * alone and ran past its 5 s in the gate's `test` step, beside every other package's suites at once (gate on a3d78950, the
 * file 6.4 s). Parsing each once, about 120 ms alone and 990 ms in that step run on its own (`pnpm -r run test`,
 * 2026-11-26). The worst slowdown that step has shown is a hundredfold (`RENDER_ALL_MS`'s tests, 95 ms to 9.7 s), which
 * puts this walk near 12 s: past 5 s, inside 30. Which the load starves, the CPU or the disk the suites share, was not
 * separated; a loop of local reads and parses cannot hang (TOOLING-DEFECTS 33). So its limit is the gate's.
 */
const WALK_MS = 30_000;

describe('what a browser downloads with the design system', () => {
  it('sees every way of taking the contracts at run time, and none that is gone at build', () => {
    for (const planted of [
      `import { x } from '@cog/contracts';`,
      `import { x } from "@cog/contracts";`,
      `import { type A, x } from '@cog/contracts';`,
      `import { type A } from '@cog/contracts';`,
      `export { x } from '@cog/contracts';`,
      `import '@cog/contracts';`,
      `const m = () => import('@cog/contracts');`,
      `import {\n  // it's a comment\n  x,\n} from '@cog/contracts';`,
    ]) {
      expect(runtimeImports(planted), planted).toEqual(['@cog/contracts']);
    }
    expect(runtimeImports(`import type { A } from '@cog/contracts';`)).toEqual([]);
    expect(runtimeImports(`export type { A } from '@cog/contracts';`)).toEqual([]);
  });

  it('never takes the root of the contracts: its schemas pull in the whole of zod (`contracts/src/constants.ts`)', () => {
    const modules = [...reached(join(SRC, 'index.ts'))];
    const files = modules.map(([file]) => file);
    // the walk reaches what the entry exports (its depth, through a re-export and a module two down, is the next test's)
    expect(files).toEqual(expect.arrayContaining([join(SRC, 'index.ts'), join(SRC, 'picker.tsx'), join(SRC, 'tabs.tsx')]));
    expect(modules.filter(([, imports]) => imports.includes('@cog/contracts')).map(([file]) => file)).toEqual([]);
  }, WALK_MS);

  it('finds the contracts taken two modules down, through a re-export', () => {
    // four files of its own, outside the repo, three of them walked: the entry re-exports a module that imports one
    // that imports the contracts
    const dir = mkdtempSync(join(tmpdir(), 'browser-weight-'));
    try {
      writeFileSync(join(dir, 'index.ts'), `export { a } from './a.js';\nimport type { T } from './t.js';\n`);
      writeFileSync(join(dir, 'a.ts'), `import { b } from './b.js';\nexport const a = b;\n`);
      writeFileSync(join(dir, 'b.ts'), `import { x } from '@cog/contracts';\nexport const b = x;\n`);
      writeFileSync(join(dir, 't.ts'), `import { y } from '@cog/contracts';\nexport type T = typeof y;\n`);
      const modules = [...reached(join(dir, 'index.ts'))];
      // `t.ts` is taken by `import type` only, so it is gone at build and not walked
      expect(modules.map(([file]) => file)).toEqual([join(dir, 'index.ts'), join(dir, 'a.ts'), join(dir, 'b.ts')]);
      expect(modules.filter(([, imports]) => imports.includes('@cog/contracts')).map(([file]) => file)).toEqual([join(dir, 'b.ts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves redeeming an invitation to its own server entry', () => {
    expect(runtimeImports(readFileSync(join(SRC, 'index.ts'), 'utf8')).filter((s) => s.includes('invitation'))).toEqual([]);
  });
});
