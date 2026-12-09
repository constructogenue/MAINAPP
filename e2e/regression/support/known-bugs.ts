import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '@playwright/test';
import { OPEN_BUGS } from './open-bugs';

/**
 * The known-bug mechanism (test plan, Part 1 §5).
 *
 * A test for a logged defect is written ONCE with both outcomes:
 *
 *   await bug('CF-CRM-01', {
 *     symptom: async () => { … what the log's **Actual** says happens today … },
 *     fixed:   async () => { … the correct behaviour … },
 *   });
 *
 * While the ID is in `OPEN_BUGS`, `bug()` asserts the symptom. A symptom that
 * stops reproducing FAILS, naming the ID — so a green run means every open bug
 * still reproduces exactly as logged, not merely that "something failed".
 * Once the ID is removed from `OPEN_BUGS` (the fix has landed), `bug()` asserts
 * `fixed`, and the test guards against the bug coming back.
 *
 * An ID must be LOGGED: in `docs/audit/testing/click-flow-issues.md` (`CF-…`,
 * `J-`, `O-`, `N-`, `D-`, `CF-RG-…`) or a row of
 * `docs/audit/enterprise-readiness-report.md` (`RPT-<row>`). An ID in neither is
 * a typo, and `bug()` throws naming it — otherwise a typo would read as a closed
 * bug and the test would fail as if the bug had come back.
 *
 * `test.fail()` is deliberately not used anywhere: it would count a broken
 * selector, a missing fixture or a timeout as the expected failure.
 */

export type BugId = string;

export interface BugOutcomes {
  /** The defect as logged: must hold while the ID is open. */
  readonly symptom: () => Promise<void>;
  /** The correct behaviour: asserted once the ID is closed. */
  readonly fixed: () => Promise<void>;
}

function repoRoot(): string {
  let dir = process.cwd();
  for (let up = 0; up < 5; up += 1) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    dir = join(dir, '..');
  }
  throw new Error(`could not find the repo root from ${process.cwd()}`);
}

let logged: ReadonlySet<string> | null = null;

/** Every ID the two logs define, open or closed. Read once per worker. */
export function loggedIds(): ReadonlySet<string> {
  if (logged === null) {
    const root = repoRoot();
    const ids = new Set<string>();
    const log = readFileSync(join(root, 'docs', 'audit', 'testing', 'click-flow-issues.md'), 'utf8');
    // an ID split from another carries a suffix after its number (`J-15-NO`, `CF-PRJ-09-VO`)
    for (const m of log.matchAll(/^\| \[([A-Z]+(?:-[A-Z]+)?-\d+(?:-[A-Z]+)?)\]\(#/gm)) ids.add(m[1] ?? '');
    const report = readFileSync(join(root, 'docs', 'audit', 'enterprise-readiness-report.md'), 'utf8');
    for (const m of report.matchAll(/^\| ([A-F]-\d+) \|/gm)) ids.add(`RPT-${m[1] ?? ''}`);
    const docRows = report.split('## F-DOC', 2)[1]?.split('\n## ', 1)[0] ?? '';
    let n = 0;
    for (const line of docRows.split(/\r?\n/)) if (/^\| (`|\*\*This report)/.test(line)) ids.add(`RPT-DOC-${String((n += 1)).padStart(2, '0')}`);
    logged = ids;
  }
  return logged;
}

export function isOpen(id: BugId): boolean {
  return OPEN_BUGS.has(id);
}

/**
 * `bug()` against a given registry — the mechanism itself, so it can be tested
 * with synthetic IDs (`smoke/foundation.spec.ts`) without depending on which
 * real bugs happen to be open.
 */
export async function bugWith(
  registry: { readonly open: ReadonlySet<string>; readonly known: ReadonlySet<string> },
  ids: BugId | readonly BugId[],
  outcomes: BugOutcomes,
): Promise<'symptom' | 'fixed'> {
  const list = typeof ids === 'string' ? [ids] : ids;
  const unknown = list.filter((id) => !registry.known.has(id) && !registry.open.has(id));
  if (unknown.length > 0) {
    throw new Error(`bug(): ${unknown.join(', ')} is not a logged ID (click-flow-issues.md or the report) — a typo?`);
  }
  const open = list.filter((id) => registry.open.has(id));
  if (open.length === 0) {
    await outcomes.fixed();
    return 'fixed';
  }
  try {
    await outcomes.symptom();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${open.join(', ')} no longer reproduces as logged: the symptom assertion failed.\n` +
        `If the fix has landed, confirm it and remove ${open.join(', ')} from e2e/regression/support/open-bugs.ts.\n` +
        `If not, the test or its fixture is wrong.\n\n${reason}`,
    );
  }
  return 'symptom';
}

/**
 * Assert the right outcome for one or more defect IDs.
 *
 * With several IDs (a test whose status is `bug:A,B`), the symptom is asserted
 * while ANY of them is open, and `fixed` only once all are closed.
 */
export async function bug(ids: BugId | readonly BugId[], outcomes: BugOutcomes): Promise<void> {
  const list = typeof ids === 'string' ? [ids] : ids;
  const outcome = await bugWith({ open: OPEN_BUGS, known: loggedIds() }, list, outcomes);
  test.info().annotations.push({ type: 'bug', description: `${list.join(',')} (${outcome === 'symptom' ? 'open' : 'closed'})` });
}

/**
 * A suspected defect (plan Part 2, `suspect:S-nn`): not yet logged.
 *
 * The test asserts the correct behaviour and is expected to fail on the first
 * run; that run decides whether S-nn is logged (and the test becomes a `bug()`)
 * or refuted (and the annotation is dropped). The annotation makes every
 * suspect easy to find in the report.
 */
export function suspect(sid: string, what: string): void {
  if (!/^S-\d{2}$/.test(sid)) throw new Error(`suspect(): "${sid}" is not an S-nn ID from plan/suspects.md`);
  test.info().annotations.push({ type: 'suspect', description: `${sid}: ${what}` });
}
