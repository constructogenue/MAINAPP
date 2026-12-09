import { test } from '../support/fixtures';
import { smoke } from './_helpers-c';

/** T-NFR (5), part c: the accessibility smoke of the client portal's screens (T-NFR-292 to T-NFR-297). The checks and the known findings are in `_helpers-c.ts`; each row passes the IDs its plan Status lists. */

test('T-NFR-292 · a11y smoke: client-portal /', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/', { bugs: ['CF-RG-91'] });
});

test('T-NFR-293 · a11y smoke: client-portal /projects/[projectId]', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/projects/[projectId]', { bugs: ['CF-RG-91'] });
});

test('T-NFR-294 · a11y smoke: client-portal /projects/[projectId]/billing', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/projects/[projectId]/billing', { bugs: ['CF-RG-91'] });
});

test('T-NFR-295 · a11y smoke: client-portal /projects/[projectId]/documents', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/projects/[projectId]/documents', { bugs: ['CF-RG-91'] });
});

test('T-NFR-296 · a11y smoke: client-portal /projects/[projectId]/variations', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/projects/[projectId]/variations', { bugs: ['CF-RG-91'] });
});

test('T-NFR-297 · a11y smoke: client-portal /sign-in', async ({ browser, testId }) => {
  await smoke(browser, testId, 'client-portal', '/sign-in', { signedOut: true });
});
