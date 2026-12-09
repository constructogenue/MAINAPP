import { test } from '../support/fixtures';
import { smoke } from './_helpers-c';

/** T-NFR (5), part c: the accessibility smoke of the platform administration app's screens (T-NFR-290 to T-NFR-291). The checks and the known findings are in `_helpers-c.ts`; each row passes the IDs its plan Status lists. */

test('T-NFR-290 · a11y smoke: admin /', async ({ browser, testId }) => {
  await smoke(browser, testId, 'admin', '/');
});

test('T-NFR-291 · a11y smoke: admin /sign-in', async ({ browser, testId }) => {
  await smoke(browser, testId, 'admin', '/sign-in', { signedOut: true });
});
