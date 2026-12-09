import { z } from 'zod';

/**
 * Zod without `eval`, in a browser.
 *
 * Zod 4 compiles object parsers with `new Function`, and to find out whether it
 * may, it calls `Function("")` inside a try — at module evaluation, the first
 * time any `z.object()` is built. Under the apps' content security policy
 * (`script-src` with a nonce and no `'unsafe-eval'`) that probe is refused and
 * reported as a `securitypolicyviolation` on every staff page, though zod
 * catches it and carries on without. `jitless` is zod's own setting for
 * environments without eval: it skips the probe and parses without compiling.
 *
 * Browser only. On the server there is no such policy, and compiled parsers
 * are what every API request uses. This module is imported first by `index.ts`
 * so it runs before any schema is built.
 */
if ('window' in globalThis) z.config({ jitless: true });
