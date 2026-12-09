import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../vitest.workspace-aliases.mjs';

// Workspace packages resolve to source, so a direct run tests the code as it is (TOOLING-DEFECTS defect 8).
const alias = workspaceAliases('@cog/workflow');

// Two projects, because they have very different costs and one of them is the
// artifact handed to a security reviewer.
//
//   unit      — static audit of the migration SQL. No database. Seconds.
//   isolation — real Postgres behind PgBouncer via Testcontainers. Never skipped.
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
          hookTimeout: 300_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
