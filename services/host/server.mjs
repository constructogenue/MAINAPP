// The entry Vercel runs, in place of `src/index.ts`.
//
// Vercel's Hono preset looks for `app`, `index` or `server` at the package root
// before it looks in `src/`, and takes the first one that mentions 'hono' and
// default-exports the app. `src/app.ts` mentions it but exports a factory, so
// this file has to be found first — the JSDoc import below is the mention, and
// the reason it is JSDoc is that nothing here needs Hono at runtime.
//
// It imports the BUILT package: `pnpm build` has run by the time Vercel bundles
// this, and plain JavaScript leaves Vercel nothing to recompile. It owns no
// port; Vercel calls the app's `fetch` per request.

import { appFromEnv } from './dist/from-env.js';

/** @type {import('hono').Hono} */
const app = appFromEnv(process.env);

export default app;
