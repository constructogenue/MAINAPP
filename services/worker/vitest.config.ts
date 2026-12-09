import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../vitest.workspace-aliases.mjs';

// Workspace packages resolve to source, so a direct run tests the code as it is (TOOLING-DEFECTS defect 8):
// `src/domain/purchase-order.ts` formats with `@cog/money` and `typst-render.ts` reads `@cog/contracts` at run time.
const alias = workspaceAliases('@cog/worker');

// One project: the worker's unit suites. It had no config of its own and ran on vitest's defaults, which find the
// same three files under tests/.
export default defineConfig({
  resolve: { alias },
  test: {
    include: ['tests/*.test.ts'],
  },
});
