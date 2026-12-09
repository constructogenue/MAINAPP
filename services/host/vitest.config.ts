import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../vitest.workspace-aliases.mjs';

/**
 * THE SUITE TESTS SOURCE, NOT `dist/`. (TOOLING-DEFECTS defect 8.) The
 * discovery and its guard live in `vitest.workspace-aliases.ts`, shared by every
 * service's config. `@cog/api` is this package: its tests import it by relative
 * path, so it is not aliased to itself.
 */
const alias = workspaceAliases('@cog/api');

// Two projects, because they have very different costs and prove different
// things.
//
//   unit      — repo-wide invariants: the import boundary, the route audit,
//               migration ordering, no build output under src/. Seconds.
//   isolation — the real router, the real middleware, a real Postgres. Never
//               skipped: this is where "tenant A cannot read tenant B THROUGH
//               THE ROUTE" is proved, which the database-layer suite cannot say
//               anything about.
export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/*.test.ts'],
        },
        resolve: { alias },
      },
      {
        test: {
          name: 'isolation',
          include: ['tests/isolation/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 300_000,
          fileParallelism: false,
        },
        resolve: { alias },
      },
    ],
  },
});
