import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `docs/audit/testing/fix-plan.md` accounts for every open defect, and stays true as they close.
 *
 * - Every ID in `OPEN_BUGS` (`e2e/regression/support/open-bugs.ts`) appears in the plan exactly once, as `fix` or
 *   `held`; a `fix` or `held` row for an ID no longer in `OPEN_BUGS` fails, so a fix that removed the ID and forgot
 *   the plan is caught (phase C step b: remove the ID, mark it fixed in the plan).
 * - A held ID names one of the five held items (OVERNIGHT-FIXES phase B: "held is a closed list").
 * - A `fixed` row names a commit that exists.
 * - Severity is one of the four; a Critical or High is phase C.
 * - The counts line agrees with the rows.
 * - The held table (`| Held item | IDs in OPEN_BUGS |`) names each held item once, with how many open IDs wait on it.
 *
 * The section "Open with no regression test" holds open rows that never entered `OPEN_BUGS`; its IDs are exempt from
 * the registry checks and must not be in `OPEN_BUGS` either.
 */
const ROOT = join(import.meta.dirname, '../../..');
const HELD_ITEMS = [
  'Real sign-in (WorkOS)',
  'Hosting, backups, restore',
  'A statutory figure, rate or rule',
  'Retention periods and purge',
  'Tally',
];
const ID = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;
const NO_TEST_SECTION = 'Open with no regression test';

/** Every string in the `OPEN_BUGS` set literal, whatever its quotes, spacing or line, so none is skipped silently. */
function openBugs(): string[] {
  const source = readFileSync(join(ROOT, 'e2e/regression/support/open-bugs.ts'), 'utf8');
  const body = /OPEN_BUGS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1];
  if (body === undefined) throw new Error('OPEN_BUGS set literal not found');
  const withoutComments = body.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...withoutComments.matchAll(/(['"`])([^'"`]*)\1/g)].map((m) => m[2] ?? '');
}

interface Row {
  readonly id: string;
  readonly section: string;
  readonly cells: readonly string[];
}

function plan(): { text: string; rows: Row[] } {
  const text = readFileSync(join(ROOT, 'docs/audit/testing/fix-plan.md'), 'utf8');
  const rows: Row[] = [];
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const heading = /^## (.+)$/.exec(line);
    if (heading !== null) section = (heading[1] ?? '').trim();
    const m = /^\|\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\s*\|/.exec(line);
    if (m === null) continue;
    const cells = line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((c) => c.trim());
    rows.push({ id: m[1] ?? '', section, cells });
  }
  return { text, rows };
}

const decisionOf = (r: Row): string => r.cells.find((c) => c === 'fix' || c === 'held' || c === 'fixed') ?? '';

describe('the fix plan', () => {
  const open = openBugs();
  const { text, rows } = plan();
  const registered = rows.filter((r) => r.section !== NO_TEST_SECTION);
  const noTest = rows.filter((r) => r.section === NO_TEST_SECTION);

  it('reads every entry of the registry as an ID, and the plan', () => {
    expect(open.filter((id) => !ID.test(id)), 'registry entries that are not IDs').toEqual([]);
    expect(new Set(open).size, 'the registry lists an ID twice').toBe(open.length);
    expect(open.length).toBeGreaterThan(0);
    expect(registered.length).toBeGreaterThan(0);
  });

  it('lists every open ID exactly once, as fix or held', () => {
    const counted = new Map<string, number>();
    for (const r of rows) counted.set(r.id, (counted.get(r.id) ?? 0) + 1);
    expect(open.filter((id) => !counted.has(id)), 'open IDs missing from the plan').toEqual([]);
    expect([...counted].filter(([, n]) => n > 1).map(([id]) => id), 'IDs listed twice').toEqual([]);
    for (const id of open) expect(['fix', 'held'], id).toContain(decisionOf(registered.find((r) => r.id === id) as Row));
  });

  it('marks fix or held only an ID that is still open, and fixed only one that is not', () => {
    const stale = registered.filter((r) => decisionOf(r) !== 'fixed' && !open.includes(r.id)).map((r) => r.id);
    expect(stale, 'fix or held rows for IDs no longer in OPEN_BUGS: mark them fixed with the commit').toEqual([]);
    for (const r of registered.filter((x) => decisionOf(x) === 'fixed')) {
      expect(open, `${r.id} is marked fixed but is still in OPEN_BUGS`).not.toContain(r.id);
    }
    expect(noTest.filter((r) => open.includes(r.id)).map((r) => r.id), 'in OPEN_BUGS but filed as having no test').toEqual([]);
  });

  it('holds an ID only for one of the five held items', () => {
    for (const r of registered.filter((x) => decisionOf(x) === 'held')) {
      expect(HELD_ITEMS, `${r.id} is held for a reason outside the closed list`).toContain(r.cells[4]);
    }
    for (const r of noTest.filter((x) => decisionOf(x) === 'held')) {
      expect(HELD_ITEMS, `${r.id} is held for a reason outside the closed list`).toContain(r.cells[6]);
    }
  });

  it('names an existing commit for every fixed row', () => {
    const fixed = rows.filter((x) => decisionOf(x) === 'fixed').map((r) => ({ id: r.id, commit: r.cells[r.cells.length - 1] ?? '' }));
    for (const { id, commit } of fixed) expect(commit, `${id} names no commit`).toMatch(/^[0-9a-f]{7,40}$/);
    // One process for all of them. One each passed this test's limit under the gate's load once enough IDs were closed, and
    // there are hundreds to come.
    const answers = execFileSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
      cwd: ROOT,
      input: fixed.map((f) => `${f.commit}^{commit}`).join('\n') + '\n',
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    expect(answers).toHaveLength(fixed.length);
    fixed.forEach(({ id, commit }, i) => expect(answers[i], `${id}: ${commit} is not a commit here`).toBe('commit'));
  });

  it('gives every row a severity, and a Critical or High phase C', () => {
    for (const r of rows) {
      const severity = r.cells[1] ?? '';
      expect(['Critical', 'High', 'Medium', 'Low'], `${r.id} severity`).toContain(severity);
      if (r.cells.length >= 6 && /^[CDE]$/.test(r.cells[2] ?? '') && (severity === 'Critical' || severity === 'High')) {
        expect(r.cells[2], `${r.id} is ${severity} and must be phase C`).toBe('C');
      }
    }
  });

  it('keeps the counts line true', () => {
    const line = /In `OPEN_BUGS` now: \*\*(\d+)\*\*\. \*\*Fix (\d+), held (\d+)\.\*\*/.exec(text);
    expect(line, 'the counts line').not.toBeNull();
    const fix = registered.filter((r) => decisionOf(r) === 'fix').length;
    const held = registered.filter((r) => decisionOf(r) === 'held').length;
    expect([Number(line?.[1]), Number(line?.[2]), Number(line?.[3])]).toEqual([open.length, fix, held]);
    const other = /Open with no regression test now: \*\*(\d+)\*\*\. \*\*Fix (\d+), held (\d+)\.\*\*/.exec(text);
    const ntFix = noTest.filter((r) => decisionOf(r) === 'fix').length;
    const ntHeld = noTest.filter((r) => decisionOf(r) === 'held').length;
    expect([Number(other?.[1]), Number(other?.[2]), Number(other?.[3])]).toEqual([ntFix + ntHeld, ntFix, ntHeld]);
  });

  it('keeps the held table true: each held item, and how many open IDs wait on it', () => {
    // The table under the counts lines, `| Held item | IDs in OPEN_BUGS |`. It once kept the 2026-11-04 figures (7 IDs over
    // three items) while nine were held over four, as nothing read it.
    const held: Record<string, number> = {};
    for (const r of registered.filter((x) => decisionOf(x) === 'held')) held[r.cells[4] ?? ''] = (held[r.cells[4] ?? ''] ?? 0) + 1;
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((l) => /^\|\s*Held item\s*\|\s*IDs in `OPEN_BUGS`\s*\|\s*$/.test(l));
    // with nothing held, the table may go; while anything is, it is there
    if (start < 0) {
      expect(held, 'IDs are held, and the held table is gone or its header reworded').toEqual({});
      return;
    }
    expect(lines[start + 1], 'the held table: its separator').toMatch(/^\|(\s*:?-+:?\s*\|){2}\s*$/);
    const table: Record<string, number> = {};
    for (const line of lines.slice(start + 2)) {
      if (!line.startsWith('|')) break;
      const cells = line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((c) => c.trim());
      expect(cells, `${line}: an item and a count`).toHaveLength(2);
      const [item = '', n = ''] = cells;
      expect(n, `${item}: a count`).toMatch(/^\d+$/);
      // an item listed twice: a row added beside a stale one, rather than the stale one corrected
      expect(Object.hasOwn(table, item), `${item} is listed twice`).toBe(false);
      table[item] = Number(n);
    }
    expect(table).toEqual(held);
  });
});
