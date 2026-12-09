/**
 * Every logged defect still open, by ID.
 *
 * Generated from the test plan's `bug:` statuses (`docs/audit/testing/test-plan.md`)
 * on 2026-09-29, then kept by hand. When a fix lands, delete its ID here: every
 * test that names it switches from asserting the symptom to asserting the fix
 * (`known-bugs.ts`). A symptom that stops reproducing while its ID is still
 * listed fails, naming the ID.
 *
 * IDs are the logs' own: `CF-…`, `J-nn`, `O-nn`, `N-nn`, `D-nn` from
 * `click-flow-issues.md`, and `RPT-<row>` for `enterprise-readiness-report.md` rows.
 */
export const OPEN_BUGS: ReadonlySet<string> = new Set([
  // found by the regression suite (click-flow-issues.md, "Found by the regression suite")
  'CF-RG-106',
  'O-01',
  'RPT-A-1',
  'RPT-A-6',
  'RPT-C-10',
  'RPT-D-7',
  'RPT-D-18',
  'RPT-D-19',
  'RPT-E-2',
]);
