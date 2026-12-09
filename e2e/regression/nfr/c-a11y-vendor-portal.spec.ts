import { test } from '../support/fixtures';
import { smoke } from './_helpers-c';

/** T-NFR (5), part c: the accessibility smoke of the vendor portal's screens (T-NFR-298 to T-NFR-302). The checks and the known findings are in `_helpers-c.ts`; each row passes the IDs its plan Status lists. */

test('T-NFR-298 · a11y smoke: vendor-portal /', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'vendor-portal', '/', { bugs: ['CF-RG-91'] });
});

test('T-NFR-299 · a11y smoke: vendor-portal /bills', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'vendor-portal', '/bills', { bugs: ['CF-RG-91'] });
});

test('T-NFR-300 · a11y smoke: vendor-portal /documents', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'vendor-portal', '/documents', { bugs: ['CF-RG-91'] });
});

test('T-NFR-301 · a11y smoke: vendor-portal /payments', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await smoke(browser, testId, 'vendor-portal', '/payments', { bugs: ['CF-RG-91'] });
});

test('T-NFR-302 · a11y smoke: vendor-portal /sign-in', async ({ browser, testId }) => {
  await smoke(browser, testId, 'vendor-portal', '/sign-in', { signedOut: true });
});
