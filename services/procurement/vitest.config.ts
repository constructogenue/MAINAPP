import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../vitest.workspace-aliases.mjs';

// Workspace packages resolve to source, so a direct run tests the code as it is (TOOLING-DEFECTS defect 8).
const alias = workspaceAliases('@cog/procurement');

// Two projects, because they have very different costs.
//
//   unit      — domain calculations. No database. Seconds.
//   isolation — every tenant table proved isolated against real Postgres
//               behind PgBouncer via Testcontainers. Never skipped.
export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: ['tests/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'isolation',
          include: ['tests/isolation/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 600_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
