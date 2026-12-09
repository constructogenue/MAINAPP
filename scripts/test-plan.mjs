// Builds the regression suite's test plan from its parts, and checks it.
//
//   pnpm test:regression:plan
//
// The plan is edited in `docs/audit/testing/plan/`: the conventions
// (`00-conventions.md`), the suspects, the catalog of everything the plan must
// cover, and seven section files of test rows (`[1-7]0-*.md`). This script
//   1. checks the rows against the catalog and writes `plan/coverage.md`:
//      every catalog ID covered by a test or listed as not testable, every
//      logged issue guarded by a `bug:<ID>` row, no duplicate or malformed ID,
//      no status other than `pass`, `bug:<IDs>` or `suspect:<S-nn>`;
//   2. assembles `docs/audit/testing/test-plan.md` from all of it.
// It exits 1 when the check finds a gap; both files are written either way.
//
// `TEST_PLAN_DIR` points it at another copy of `docs/audit/testing/` (used to
// build the files from a staged state rather than the working tree).
//
// Whether the SUITE implements the plan is a different question:
// `pnpm test:regression:coverage` (`scripts/regression-coverage.mjs`).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const T = process.env['TEST_PLAN_DIR'] ?? join(process.cwd(), 'docs', 'audit', 'testing');
const P = join(T, 'plan');

const SECTIONS = /** @type {const} */ ([
  ['10-auth-shell-tasks-settings.md', 'Auth, shell, tasks, settings'],
  ['20-crm-projects-journeys.md', 'CRM, projects, end-to-end journeys'],
  ['30-boq-variations-design-build.md', 'BOQ, variations, design-build'],
  ['40-orders-vendors-stock-site.md', 'Orders, vendors, stock, site'],
  ['50-money-documents-reports.md', 'Money, documents, reports and outputs'],
  ['60-portals-admin.md', 'Vendor portal, client portal, admin'],
  ['70-security-nfr.md', 'API security and cross-cutting (devices, browser, network, data entry)'],
]);

/** Table cells, where a cell may hold an escaped pipe (`\|`). @param {string} line */
const cellsOf = (line) =>
  line
    .trim()
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((c) => c.trim());

/** @param {string} name */
const read = (name) => readFileSync(join(P, name), 'utf8').replace(/\r\n/g, '\n');

/**
 * A counter that remembers first-seen order, so ties keep it (as the
 * committed output always has).
 * @template {string} K
 */
class Counter {
  /** @type {Map<K, number>} */
  counts = new Map();
  /** @param {K} key */
  add(key, by = 1) {
    this.counts.set(key, (this.counts.get(key) ?? 0) + by);
  }
  /** Most common first; ties in first-seen order. */
  mostCommon() {
    return [...this.counts.entries()].sort((a, b) => b[1] - a[1]);
  }
  /** By key. */
  sorted() {
    return [...this.counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  total() {
    let n = 0;
    for (const v of this.counts.values()) n += v;
    return n;
  }
}

// ── 1. the check ────────────────────────────────────────────────────────────

const catalogText = read('catalog.md');
/** @type {Map<string, string>} catalog ID → its kind */
const catalog = new Map();
for (const m of catalogText.matchAll(/^\| ((?:SCR|CTL|OUT)-\d+|RPT-[A-Z]+-\d+|RPT-[A-F]-\d+|CF-[A-Z]+-\d+|[JODN]-\d+) \|(?![^\n]*EXCLUDED)/gm)) {
  const id = m[1] ?? '';
  catalog.set(id, id.startsWith('CF') ? 'CF' : (id.split('-')[0] ?? ''));
}
const issueIds = [...catalog.keys()].filter((k) => /^(CF-[A-Z]+|[JODN])-\d+$/.test(k));

const sectionFiles = readdirSync(P)
  .filter((n) => /^[1-9]0-.*\.md$/.test(n))
  .sort();
/** @type {Array<{ id: string, kind: string, covers: string, status: string }>} */
const tests = [];
/** @type {Set<string>} */
const notTestable = new Set();
const NT_TOKEN = /RPT-(?:DOC-\d{2}|[A-F]-\d+)|(?:SCR|CTL|OUT)-\d{3}|CF-[A-Z]+-\d{2,3}|(?<![A-Z-])[JODN]-\d{2}/g;
for (const f of sectionFiles) {
  const text = read(f);
  for (const line of text.split('\n')) {
    if (!line.startsWith('| T-')) continue;
    const cells = cellsOf(line);
    if (cells.length < 11) continue; // a note table keyed by test id, not a test row
    tests.push({ id: cells[0] ?? '', kind: cells[2] ?? '', covers: cells[9] ?? '', status: cells[cells.length - 1] ?? '' });
  }
  // the not-testable list: its first cell (or bold lead) holds one or more catalog ids
  const tail = text.split('Not testable by Playwright').slice(1).join('Not testable by Playwright');
  for (const line of tail.split('\n')) {
    /** @type {string | undefined} */
    let first;
    if (line.startsWith('| ')) first = line.split(/(?<!\\)\|/)[1];
    else if (line.startsWith('- **')) first = line.slice(4).split('**')[0];
    if (first !== undefined) for (const m of first.matchAll(NT_TOKEN)) notTestable.add(m[0]);
  }
}

const TOKEN = /\b(?:SCR|CTL|OUT)-\d{3}\b|\bRPT-(?:DOC-\d{2}|[A-F]-\d+)\b|\bCF-[A-Z]+-\d{2,3}\b|(?<![A-Z-])[JODN]-\d{2}\b/g;
/** @type {Set<string>} */
const covered = new Set();
/** @type {Set<string>} */
const bugCovered = new Set();
/** @type {Counter<string>} */
const unknownRefs = new Counter();
for (const t of tests) {
  for (const m of t.covers.matchAll(TOKEN)) {
    covered.add(m[0]);
    if (!catalog.has(m[0])) unknownRefs.add(m[0]);
  }
  for (const m of t.status.matchAll(TOKEN)) {
    bugCovered.add(m[0]);
    covered.add(m[0]);
    if (!catalog.has(m[0])) unknownRefs.add(m[0]);
  }
}

/** @type {Counter<string>} */
const ids = new Counter();
for (const t of tests) ids.add(t.id);
const dups = ids.mostCommon().filter(([, n]) => n > 1).map(([id]) => id);
const badIds = tests.filter((t) => !/^T-[A-Z]+-\d{3}$/.test(t.id)).map((t) => t.id);
const missing = [...catalog.keys()].filter((k) => !covered.has(k) && !notTestable.has(k));
// CF-PRJ-15 was NOT REPRODUCED live (resolving a site issue updates at once), so it is guarded by a pass test instead
const NOT_REPRODUCED = new Set(['CF-PRJ-15']);
const issuesWithoutBugTest = issueIds.filter(
  (i) => !bugCovered.has(i) && !notTestable.has(i) && !(NOT_REPRODUCED.has(i) && covered.has(i)),
);
/** @type {Counter<string>} */
const byPrefix = new Counter();
/** @type {Counter<string>} */
const byStatus = new Counter();
/** @type {Counter<string>} */
const byKind = new Counter();
for (const t of tests) {
  byPrefix.add(t.id.replace(/-\d+$/, ''));
  byStatus.add(t.status.startsWith('bug') ? 'bug' : t.status.startsWith('suspect:') ? 'suspect' : t.status || '(empty)');
  byKind.add(t.kind);
}
const suspectsText = read('suspects.md');
const suspectIds = new Set([...suspectsText.matchAll(/^\| (S-\d{2}) \|/gm)].map((m) => m[1] ?? ''));
// a suspect needs no test of its own when it is not testable, or settled: the
// first run confirmed it (its tests moved to the logged ID, or to the report row
// it turned out to be an instance of) or refuted it
const suspectsNotTestable = new Set(
  [...suspectsText.matchAll(/^\| (S-\d{2}) \|[^\n]*(?:not testable|\*\*Confirmed [^*\n]*now (?:CF-[A-Z]+-\d{2,3}|RPT-[A-Z]-\d+)\*\*|\*\*Refuted)/gm)].map((m) => m[1] ?? ''),
);
const badStatus = tests
  .filter((t) => !(t.status === 'pass' || t.status.startsWith('bug:') || (t.status.startsWith('suspect:') && suspectIds.has(t.status.slice(8)))))
  .map((t) => `${t.id}:${t.status}`);
const usedSuspects = new Set(tests.filter((t) => t.status.startsWith('suspect:')).map((t) => t.status.slice(8)));
const unusedSuspects = [...suspectIds].filter((s) => !suspectsNotTestable.has(s) && !usedSuspects.has(s)).sort();

/** @param {readonly string[]} list */
const listOr = (list) => (list.length > 0 ? list.join(', ') : 'none');
const table = (/** @type {string} */ head, /** @type {Array<[string, number]>} */ rows) => [
  `| ${head} | Tests |`,
  '|---|---|',
  ...rows.map(([k, v]) => `| ${k} | ${String(v)} |`),
];

const coverage = [
  '# Test-plan coverage check',
  '',
  `Sections: ${sectionFiles.join(', ')}`,
  '',
  `**${String(tests.length)} tests**, ${String(ids.counts.size)} unique IDs. Duplicate IDs: ${listOr(dups)}. Malformed IDs: ${listOr(badIds)}.`,
  '',
  ...table('Prefix', byPrefix.sorted()),
  '',
  ...table('Status', byStatus.mostCommon()),
  '',
  ...table('Kind', byKind.mostCommon()),
  '',
  '## Catalog coverage',
  '',
  `${String(catalog.size - missing.length)} of ${String(catalog.size)} catalog IDs covered by a test or listed as not testable (${String(notTestable.size)} not testable).`,
  '',
];
for (const kind of ['SCR', 'CTL', 'OUT', 'CF', 'J', 'O', 'D', 'N', 'RPT']) {
  const ks = [...catalog.keys()].filter((k) => k.startsWith(`${kind}-`));
  const miss = ks.filter((k) => missing.includes(k));
  coverage.push(`- **${kind}**: ${String(ks.length - miss.length)}/${String(ks.length)} covered${miss.length > 0 ? ` — missing: ${miss.join(', ')}` : ''}`);
}
coverage.push(
  '',
  '## Every logged bug has a test that would catch its regression',
  '',
  `${String(issueIds.length - issuesWithoutBugTest.length)} of ${String(issueIds.length)} logged issues have ≥1 test with \`bug:<ID>\` status.` +
    (issuesWithoutBugTest.length > 0 ? ` Missing: ${issuesWithoutBugTest.join(', ')}` : ''),
  '',
  `References to IDs not in the catalog: ${listOr(unknownRefs.mostCommon().map(([k, v]) => `${k} (${String(v)})`))}`,
  '',
  `Invalid statuses: ${listOr(badStatus)}. Suspects with no test: ${listOr(unusedSuspects)}.`,
);
writeFileSync(join(P, 'coverage.md'), `${coverage.join('\n')}\n`);

// ── 2. the assembled plan ───────────────────────────────────────────────────

/** Push every heading down `by` levels (to at most h6). @param {string} text @param {number} by */
const demote = (text, by) => text.replace(/^(#{1,5}) /gm, (_, hashes) => `${'#'.repeat(Math.min(6, String(hashes).length + by))} `);
/** @param {string} text */
const rowsOf = (text) =>
  text
    .split('\n')
    .filter((l) => l.startsWith('| T-'))
    .map(cellsOf)
    .filter((c) => c.length >= 11);

const parts = SECTIONS.map(([file, title]) => {
  const text = read(file);
  /** @type {Counter<string>} */
  const modules = new Counter();
  for (const r of rowsOf(text)) modules.add((r[0] ?? '').replace(/-\d+$/, ''));
  return { file, title, modules, text };
});
const total = parts.reduce((n, p) => n + p.modules.total(), 0);

const out = [
  '# Playwright regression suite — test plan',
  '',
  '**Planned:** 2026-09-29, against `main` at `947cb9e`. **Approved** the same day. It is being implemented in `e2e/regression/`: `pnpm test:regression:coverage` says how far.',
  '',
  '**Generated** by `pnpm test:regression:plan` (`scripts/test-plan.mjs`) from `docs/audit/testing/plan/`. Edit the parts there, then regenerate; an edit made here is lost.',
  '',
  `This plan lists **${String(total)} tests**, each with an ID, what it covers, and how it is judged.`,
  '',
  'It enumerates:',
  '- every page;',
  '- every interactive element;',
  '- every end-to-end flow;',
  '- every edge case: the standard sets E1–E8 per form and L1–L7 per list, with permission, network-failure and concurrent-edit cases;',
  '- every defect already found.',
  '',
  'It is cross-referenced against `docs/audit/enterprise-readiness-report.md` and `docs/audit/testing/click-flow-issues.md`, so that every logged bug has at least one test that catches its regression.',
  '',
  '## How to read it',
  '',
  '- **Conventions:** part 1 fixes the rules: the stack, isolation, the known-bug mechanism, the edge sets, the projects and the schema.',
  '- **One row per test:** parts 3–9 are the tests, one table row each, by module.',
  "- **Coverage:** every row's **Covers** column cites the catalog (appendix): screens `SCR`, controls `CTL`, outputs `OUT`, logged issues (`CF-…`, `J-`, `O-`, `N-`, `D-`) and report rows (`RPT-…`).",
  '- **Status** is one of:',
  '  - `pass`: correct behaviour holds today;',
  '  - `bug:<ID>`: a logged defect, asserted through the known-bug registry, so the test reproduces the bug today and guards the fix afterwards;',
  '  - `suspect:S-nn`: a defect seen while planning but not yet logged (part 2).',
  '- **The coverage check** (part 10) is the first half of the script that builds this file. It shows every catalog item covered by a test or explicitly listed as not testable, with the reason.',
  '',
  '## Summary',
  '',
  '| Part | Section | Tests | Modules |',
  '|---|---|---|---|',
  ...parts.map(
    (p, i) =>
      `| ${String(i + 3)} | ${p.title} | ${String(p.modules.total())} | ${p.modules
        .sorted()
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', ')} |`,
  ),
  '',
  `**Total: ${String(total)} tests.**`,
  '',
  ...table('Status', byStatus.mostCommon()).map((l, i) => (i >= 2 ? l.replace(/^\| ([^|]+) \|/, '| `$1` |') : l)),
  '',
  ...table('Kind', byKind.mostCommon()),
  '',
  '---',
  '',
  demote(read('00-conventions.md').replace('# Playwright regression suite — test plan: conventions', '# Part 1 — Conventions'), 1),
  '',
  '---',
  '',
  suspectsText.replace(
    '## Suspected defects — found while planning, not yet in the issue log',
    '## Part 2 — Suspected defects found while planning (not yet in the issue log)',
  ),
  '',
  '---',
  '',
];
parts.forEach((p, i) => {
  out.push(`## Part ${String(i + 3)} — ${p.title}`, '', `_Source: \`plan/${p.file}\`, ${String(p.modules.total())} tests._`, '', demote(p.text, 2), '', '---', '');
});
out.push('## Part 10 — Coverage check (script output)', '', demote(coverage.slice(1).join('\n'), 1), '', '---', '');
const catalogLines = catalogText.replace('# Test-plan catalog — what the plan must cover', '## Appendix — Catalog: what the plan must cover');
const firstBreak = catalogLines.indexOf('\n');
out.push(catalogLines.slice(0, firstBreak), demote(catalogLines.slice(firstBreak + 1), 1));
writeFileSync(join(T, 'test-plan.md'), `${out.join('\n')}\n`);

const gaps = missing.length + issuesWithoutBugTest.length + dups.length + badIds.length + badStatus.length + unusedSuspects.length;
process.stdout.write(
  `  ${String(total)} tests planned; catalog: ${String(missing.length)} uncovered; logged issues without a bug test: ${String(issuesWithoutBugTest.length)}` +
    (issuesWithoutBugTest.length > 0 ? ` (${issuesWithoutBugTest.join(' ')})` : '') +
    `; duplicate IDs ${String(dups.length)}; bad statuses ${String(badStatus.length)}; unused suspects ${String(unusedSuspects.length)}\n` +
    '  wrote docs/audit/testing/plan/coverage.md and docs/audit/testing/test-plan.md\n',
);
process.exit(gaps > 0 ? 1 : 0);
