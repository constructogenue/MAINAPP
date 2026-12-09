// The regression suite's database: which names it may use, in one place.
//
// The runner (scripts/e2e-regression.mjs) DROPs and re-creates this database,
// and the suite (e2e/regression/support) writes to it through the API and a
// fixture pool. Both refuse anything that is not a throwaway regression
// database — the demo data `cog` and the gate's `cog_e2e` above all, but also a
// colleague's `cog_demo2` or a restored copy, which a looser `cog_*` rule would
// have let the runner drop.

/** `cog_regress`, or `cog_regress_<suffix>` for a second throwaway. */
export const REGRESS_DB_PATTERN = /^cog_regress(?:_[a-z0-9]+)*$/;

export const DEFAULT_REGRESS_DB = 'cog_regress';

/**
 * The regression database's name, or a thrown refusal.
 *
 * @param {string | undefined} name  usually `process.env.E2E_REGRESS_DB`
 * @returns {string}
 */
export function regressDb(name) {
  const db = name === undefined || name === '' ? DEFAULT_REGRESS_DB : name;
  if (!REGRESS_DB_PATTERN.test(db)) {
    throw new Error(
      `refusing to use "${db}" for the regression suite: it writes to and drops its database; ` +
        'name a throwaway matching cog_regress or cog_regress_<suffix>',
    );
  }
  return db;
}
