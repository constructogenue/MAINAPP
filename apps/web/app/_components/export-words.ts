/**
 * The cookie the export route leaves the server's own sentence in, for the page it sends the person back to (CF-MNY-12).
 * `__Host-`, as the session cookies are (`SESSION_COOKIE`): the browser takes it only when it is Secure, on the path `/` and
 * for no domain, so a sibling host can neither set it nor shadow it with words of its own. Chromium counts
 * http://localhost as secure, so dev and review mode keep it too.
 */
export const EXPORT_WHY_COOKIE = '__Host-cog_export_why';

/**
 * Its attributes, the same when it is set and when it is cleared: a browser refuses a write of a `__Host-` cookie that
 * lacks `Secure` or `Path=/`, so a clear without them would leave the old sentence to be drawn under the next refusal.
 */
export const EXPORT_WHY_ATTRIBUTES = 'Path=/; SameSite=Strict; Secure';
