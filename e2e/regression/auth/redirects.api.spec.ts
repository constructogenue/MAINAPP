import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';

/** T-AUTH at the HTTP layer: what a signed-out request to the staff app is answered with (`apps/web/proxy.ts`). */

test('T-AUTH-006 · Signed-out Today redirects without `next`', async () => {
  const res = await fetch(`${ORIGIN.web}/`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  const location = new URL(res.headers.get('location') ?? '', ORIGIN.web);
  expect(`${location.pathname}${location.search}`).toBe('/sign-in');
});

test('T-AUTH-010 · The search route is not open while signed out', async () => {
  const res = await fetch(`${ORIGIN.web}/api/search?q=PO&scope=everything`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  const target = `/sign-in?next=${encodeURIComponent('/api/search?q=PO&scope=everything')}`;
  const location = new URL(res.headers.get('location') ?? '', ORIGIN.web);
  expect(`${location.pathname}${location.search}`).toBe(target);
  // The whole body is what Next sends with a 307: the redirect target as
  // text (read once, 2026-10-01). Not JSON, and so no search result in it.
  expect(await res.text()).toBe(target);
});
