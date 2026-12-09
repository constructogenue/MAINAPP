// Server entry point.
//
// The app itself is built in `app.ts`, separately from being started, so a test
// can drive the real router with the real middleware rather than a
// hand-assembled imitation of it. `tests/route-audit.test.ts` is that test.
// `from-env.ts` configures it; this file only gives it a port. On Vercel,
// `server.mjs` takes this file's place.

import { listenHost } from './verify.js';
import { serve } from '@hono/node-server';
import { createLogger, tracingFromEnv } from '@cog/service-kit';
import { appFromEnv } from './from-env.js';
import { stopGracefully } from './shutdown.js';

const logger = createLogger();

const tracing = tracingFromEnv('cog-api', process.env);
const app = appFromEnv(process.env, logger, tracing);

const port = Number(process.env['PORT'] ?? 4000);
const hostname = listenHost(process.env);

const server = serve({ fetch: app.fetch, port, ...(hostname === undefined ? {} : { hostname }) }, (info) => {
  logger.info({ port: info.port }, 'api listening');
});
// SIGTERM finishes the requests in flight and exits (RPT-D-9)
stopGracefully(server, { logger, flush: () => tracing.shutdown() });

export { app };
