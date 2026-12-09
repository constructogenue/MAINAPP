import { expect, type Page } from '@playwright/test';
import { db } from './db';

/**
 * The sign-in throttle, named when it is the reason a test failed.
 *
 * The API counts failed sign-ins per client address, 50 per 900-second window
 * aligned to the epoch (`RATE_LIMIT_SIGN_IN_PER_ADDRESS`, default in
 * `services/host/src/rate-limit.ts:49`), and peeks that bucket on EVERY
 * credentialed request (`services/host/src/principal-resolver.ts`). The portals
 * reach the API from their own container, so once one app's bucket is spent —
 * usually by a `stack-last` lockout test such as T-AUTH-083 — every sign-in and
 * every page of that app is refused until the window ends, and the refusal
 * reads like a wrong credential ("That credential does not open this portal.")
 * or a page drawing "Too many requests for sign-in…".
 *
 * `expectNotThrottled(page)` turns that into a failure that says so. Call it
 * where a test would otherwise read a throttle as something else: when a
 * credential that should work is refused, and before a test reads a refusal as
 * its expected outcome. It reads `identity.rate_windows` read-only; the bucket
 * names are hashes, so it cannot say WHICH app's address is spent — only that
 * one is, and when that window ends.
 *
 * It is deliberately coarse. A `stack-last` run spends more than the portal's
 * bucket: T-AUTH-081 spends one for a forwarded address it invents. So for the
 * rest of that window, this fails on ANY app, including one that is not locked.
 * Inside that window no result on the stack is trustworthy anyway: `stack-last`
 * runs last in the full cycle, and only the lead runs it by hand. So a false
 * alarm costs a rerun after the window, while a missed throttle would read as
 * a fix (plan Part 1 §10).
 */

/** The per-address limit and window the stack runs with (the default; compose sets no override). */
export const SIGN_IN_PER_ADDRESS = { limit: 50, windowSeconds: 900 } as const;

/** What a page draws when the API refused it as rate limited (`rateLimited` in `services/host/src/rate-limit.ts`). */
export const THROTTLED_TEXT = 'Too many requests for sign-in';

export interface SpentBucket {
  readonly bucket: string;
  readonly hits: number;
  /** ISO timestamp: when the window, and so the refusal, ends. */
  readonly windowEnds: string;
}

/** Every `sign-in:address:` bucket at or over its limit in the current window. */
export async function spentSignInBuckets(): Promise<SpentBucket[]> {
  const { limit, windowSeconds } = SIGN_IN_PER_ADDRESS;
  const rows = await db.many(
    `SELECT bucket, sum(hits)::int AS hits, to_char((window_start + make_interval(secs => $1)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS window_ends
       FROM identity.rate_windows
      WHERE bucket LIKE 'sign-in:address:%'
        AND window_start = to_timestamp(floor(extract(epoch FROM clock_timestamp()) / $1) * $1)
      GROUP BY bucket, window_start
     HAVING sum(hits) >= $2`,
    [windowSeconds, limit],
  );
  return rows.map((r) => ({ bucket: String(r['bucket']), hits: Number(r['hits']), windowEnds: String(r['window_ends']) }));
}

/**
 * Fail, naming the throttle, if the page shows the rate-limit refusal or any
 * sign-in address bucket is spent this window.
 */
export async function expectNotThrottled(page: Page): Promise<void> {
  const onPage = await page.getByText(THROTTLED_TEXT).count();
  const spent = await spentSignInBuckets();
  const until = spent.map((b) => b.windowEnds).sort().at(-1);
  const message =
    `a sign-in address bucket is spent this window (usually a stack-last lockout, e.g. T-AUTH-083); ` +
    `rerun after ${until ?? 'the window ends'}. ` +
    `Page shows "${THROTTLED_TEXT}": ${onPage > 0 ? 'yes' : 'no'}; spent buckets: ${spent.map((b) => `${b.bucket.slice(0, 28)}…=${String(b.hits)}`).join(', ') || 'none'}`;
  expect(onPage, message).toBe(0);
  expect(spent, message).toEqual([]);
}
