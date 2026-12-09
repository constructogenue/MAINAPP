import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';

/** T-SET, API layer: what the staff app answers with no session at all. */

test('T-SET-043 · Settings, signed out', async () => {
  const res = await fetch(`${ORIGIN.web}/settings/roles`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  const location = res.headers.get('location') ?? '';
  const target = new URL(location, ORIGIN.web);
  expect(`${target.pathname}${target.search}`).toBe('/sign-in?next=%2Fsettings%2Froles');
});
