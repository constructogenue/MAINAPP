// Does the regression suite implement the test plan — every row, once, for real?
//
//   pnpm test:regression:coverage                          every module
//   pnpm test:regression:coverage -- --prefix T-TASK       one module
//
// Reads the plan's test rows (docs/audit/testing/plan/[1-7]0-*.md: a table row
// whose first cell is `T-XXX-nnn` and which has the full eleven cells) and the
// suite's tests (`test('T-XXX-nnn · …'` in e2e/regression/**/*.spec.ts), and
// fails on:
// - a planned ID with no test;
// - an ID implemented twice, or planned twice;
// - a test whose ID the plan doesn't have;
// - a test that is skipped, fixme'd, only'd or marked to fail — as declared,
//   from inside its body (`test.skip(cond)`, `testInfo.skip()`,
//   `test.info().skip()`), through its describe block
//   (`test.describe[.serial|.parallel].skip|only|fixme`), or from a helper
//   file the specs share (a planned test that doesn't run is not implemented);
// - a plan row that starts with one test ID but lacks cells (a broken row
//   would otherwise vanish from the count).
// A plan row and its test are one-to-one: the plan says every test is
// implemented, never merged or skipped.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
// overridable only so the foundation smoke can run this over a planted tree
const PLAN_DIR = process.env['E2E_COVERAGE_PLAN_DIR'] ?? join(ROOT, 'docs', 'audit', 'testing', 'plan');
const SUITE_DIR = process.env['E2E_COVERAGE_SUITE_DIR'] ?? join(ROOT, 'e2e', 'regression');
const args = process.argv.slice(2).filter((a) => a !== '--');
const prefixAt = args.indexOf('--prefix');
const prefix = prefixAt >= 0 ? args[prefixAt + 1] : undefined;
if (prefixAt >= 0 && (prefix === undefined || !/^T-[A-Z]+$/.test(prefix))) {
  process.stderr.write('  --prefix needs a module prefix such as T-TASK\n');
  process.exit(2);
}

/** @type {string[]} */
const problems = [];

/** @type {Map<string, string>} plan ID → status */
const planned = new Map();
for (const f of readdirSync(PLAN_DIR).filter((n) => /^[1-7]0-.*\.md$/.test(n)).sort()) {
  const lines = readFileSync(join(PLAN_DIR, f), 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.startsWith('| T-')) return;
    // cells may contain escaped pipes (`\|`)
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    const id = cells[0] ?? '';
    if (!/^T-[A-Z]+-\d{3}$/.test(id)) return; // a note table keyed by several ids
    if (cells.length < 11) {
      // a two-cell note table (`| T-VEN-016 | what the source shows |`) is not a test row
      if (cells.length > 2) problems.push(`plan row ${id} has ${String(cells.length)} cells, not 11 (${f}:${String(i + 1)})`);
      return;
    }
    if (planned.has(id)) problems.push(`planned twice: ${id} (${f}:${String(i + 1)})`);
    planned.set(id, cells[cells.length - 1] ?? '');
  });
}

/** Every TypeScript file of the suite: specs, and the helpers they share. @param {string} dir @returns {string[]} */
function suiteFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!['report', 'results', 'node_modules'].includes(name)) out.push(...suiteFiles(p));
    } else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** A call that stops a declared test from running, whoever it is called on. */
const STOPS = /\b(?:test(?:\.info\(\))?|testInfo|info)\.(describe\.(?:(?:serial|parallel)\.)?)?(skip|fixme|only|fail)\s*\((?!\s*['"`]T-[A-Z]+-\d{3} ·)/g;

/** @type {Map<string, string[]>} implemented ID → files */
const implemented = new Map();
/** Problems that reach every test of a module, whatever the prefix. */
const always = new Set();
for (const file of suiteFiles(SUITE_DIR)) {
  const rel = file.startsWith(ROOT) ? file.slice(ROOT.length + 1) : file;
  const isSpec = file.endsWith('.spec.ts');
  // commented-out lines are not tests; blanked rather than dropped, so line numbers hold
  const text = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l))
    .join('\n');
  const lineOf = (/** @type {number} */ at) => text.slice(0, at).split('\n').length;
  /** @type {Array<{ id: string, at: number }>} */
  const declared = [];
  for (const m of text.matchAll(/\btest(\.(?:skip|fixme|only|fail))?\(\s*['"`](T-[A-Z]+-\d{3}) ·/g)) {
    const id = m[2] ?? '';
    declared.push({ id, at: m.index });
    if (m[1] !== undefined) {
      problems.push(`${id} is declared with test${m[1]} in ${rel}: a planned test must run`);
      continue;
    }
    implemented.set(id, [...(implemented.get(id) ?? []), rel]);
  }
  // the same, called inside a test body (`test.skip(cond, why)`) or on a whole
  // describe block: the test is declared, but does not run
  for (const m of text.matchAll(STOPS)) {
    const call = `${m[0].replace(/\s*\($/, '')}(`;
    const where = `${rel}:${String(lineOf(m.index))}`;
    if (!isSpec) {
      // a helper can stop any test that calls it
      const line = `${call} at ${where}, in a helper the specs share, can stop any test that calls it: a planned test must run`;
      problems.push(line);
      always.add(line);
      continue;
    }
    const enclosing = declared.filter((d) => d.at < m.index).pop();
    // a describe-level or file-level call reaches every test after it
    const hit = m[1] === undefined && enclosing !== undefined ? [enclosing.id] : declared.filter((d) => d.at > m.index).map((d) => d.id);
    problems.push(`${call} at ${where} stops ${hit.length > 0 ? hit.join(' ') : 'a test'} from running: a planned test must run`);
  }
}

const inScope = (/** @type {string} */ id) => prefix === undefined || id.startsWith(`${prefix}-`);
const plannedIds = [...planned.keys()].filter(inScope).sort();
const missing = plannedIds.filter((id) => !implemented.has(id));
const duplicated = [...implemented.entries()].filter(([id, files]) => inScope(id) && files.length > 1);
const extra = [...implemented.keys()].filter((id) => inScope(id) && !planned.has(id)).sort();

/** @type {Map<string, { planned: number, implemented: number }>} */
const byPrefix = new Map();
for (const id of plannedIds) {
  const p = id.replace(/-\d{3}$/, '');
  const row = byPrefix.get(p) ?? { planned: 0, implemented: 0 };
  row.planned += 1;
  if (implemented.has(id)) row.implemented += 1;
  byPrefix.set(p, row);
}
for (const [p, r] of [...byPrefix.entries()].sort()) {
  process.stdout.write(`  ${p.padEnd(8)} ${String(r.implemented).padStart(4)} / ${String(r.planned).padStart(4)}\n`);
}
const total = plannedIds.filter((id) => implemented.has(id)).length;
process.stdout.write(`\n  implemented ${String(total)} of ${String(plannedIds.length)} planned tests${prefix === undefined ? '' : ` (${prefix})`}\n`);
if (missing.length > 0) {
  const shown = missing.slice(0, 40).join(' ');
  process.stdout.write(`  missing (${String(missing.length)}): ${shown}${missing.length > 40 ? ' …' : ''}\n`);
}
for (const [id, files] of duplicated) process.stdout.write(`  implemented twice: ${id} in ${files.join(', ')}\n`);
if (extra.length > 0) process.stdout.write(`  not in the plan: ${extra.join(' ')}\n`);
const shown = problems.filter((line) => prefix === undefined || always.has(line) || line.includes(`${prefix}-`));
for (const p of shown) process.stdout.write(`  ${p}\n`);
const failed = missing.length > 0 || duplicated.length > 0 || extra.length > 0 || shown.length > 0;
process.exit(failed ? 1 : 0);
