// Stopping the API (RPT-D-9).
//
// It ran as PID 1 with no handler: SIGTERM did nothing, the process kept serving, and the platform killed it at the end of
// its grace period with whatever requests were in flight. Now a stop is asked for and done: no new connections, the
// requests in flight are answered, and the process exits; at the deadline what is left is closed and it exits non-zero.
// A crash is said through the logger before the process goes, and the container's restart policy brings it back
// (`docker-compose.yml`, `restart: unless-stopped`; `init: true` puts an init in front of it to pass the signal on).

import type { IncomingMessage, ServerResponse } from 'node:http';

/** What `serve` returns, as far as stopping it goes: Node's HTTP server. */
export interface Stoppable {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
  on(event: 'request', listener: (req: IncomingMessage, res: ServerResponse) => void): unknown;
}

/** One log line: its fields, then its message (pino's order). */
type LogLine = (fields: Record<string, unknown>, message: string) => void;

export interface StopOptions {
  readonly logger: { readonly info: LogLine; readonly error: LogLine; readonly fatal: LogLine };
  /** How long the requests in flight get once a stop is asked for. Docker's grace before SIGKILL is 10 s by default. */
  readonly graceMs?: number;
  /** Awaited before a clean exit: the spans of the requests just answered, sent (`Tracing.shutdown`). */
  readonly flush?: () => Promise<void>;
  /** For tests: what exits, and what listens. The process's own by default. */
  readonly exit?: (code: number) => void;
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export const STOP_GRACE_MS = 8_000;

/** How often, while stopping, the connections that have gone idle are closed. */
const IDLE_SWEEP_MS = 100;

/**
 * Stop on SIGTERM or SIGINT, once, gracefully.
 *
 * Node's `close` stops listening and closes the connections idle at that moment, but a keep-alive connection busy then
 * stays open after its answer and is served again: the API's callers (the apps' servers) keep their connections alive,
 * so under traffic the drain would never empty and the deadline would cut it. So from the stop on, every answer carries
 * `Connection: close` (the connection ends with it), and what has gone idle is closed as it does.
 */
export function stopGracefully(server: Stoppable, options: StopOptions): void {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const on = options.on ?? ((event: string, listener: (...args: unknown[]) => void) => void process.on(event, listener));
  const grace = options.graceMs ?? STOP_GRACE_MS;
  let stopping = false;

  // every answer not yet begun, so that one in flight when the stop comes can still be told to close its connection
  const unanswered = new Set<ServerResponse>();
  server.on('request', (_req, res) => {
    if (stopping) {
      // a response answered at once (inside the server's own listener, before this one) has its headers sent already
      if (!res.headersSent) res.setHeader('Connection', 'close');
      return;
    }
    unanswered.add(res);
    res.once('finish', () => {
      unanswered.delete(res);
      // one whose headers had gone before the stop (a long download) could not be told to close: end its connection
      // with its answer, so it is not served again
      if (stopping) res.socket?.end();
    });
    res.once('close', () => void unanswered.delete(res));
  });

  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    options.logger.info({ signal, graceMs: grace }, 'api stopping: no new connections, finishing the requests in flight');
    for (const res of unanswered) if (!res.headersSent) res.setHeader('Connection', 'close');
    const sweep = setInterval(() => server.closeIdleConnections?.(), IDLE_SWEEP_MS);
    // One exit, whichever comes first, and the deadline bounds the whole stop: the drain, then the flush (a collector
    // that does not answer must not hold the process past the platform's grace). Closing what is left at the deadline
    // also ends `close`, which must not exit again.
    let exited = false;
    let flushing = false;
    const exitOnce = (code: number): void => {
      if (exited) return;
      exited = true;
      clearTimeout(deadline);
      clearInterval(sweep);
      exit(code);
    };
    const deadline = setTimeout(() => {
      if (flushing) {
        options.logger.error({ graceMs: grace }, 'api stopping: the spans were not sent by the deadline');
      } else {
        options.logger.error({ graceMs: grace }, 'api stopping: requests still in flight at the deadline were closed');
        server.closeAllConnections?.();
      }
      exitOnce(1);
    }, grace);
    server.close((err) => {
      clearInterval(sweep);
      if (exited) return;
      if (err !== undefined) {
        options.logger.error({ err }, 'api stopping: the server would not close');
        exitOnce(1);
        return;
      }
      flushing = true;
      void (options.flush ?? (() => Promise.resolve()))()
        .catch((flushErr: unknown) =>
          options.logger.error({ err: flushErr }, 'api stopping: spans not sent'),
        )
        .then(() => {
          if (exited) return;
          options.logger.info({ signal }, 'api stopped');
          exitOnce(0);
        });
    });
  };

  for (const signal of ['SIGTERM', 'SIGINT']) on(signal, () => stop(signal));
  // Node's default for either is to print to stderr and exit 1; this says it in the API's log, with its fields, first.
  on('uncaughtException', (err: unknown) => {
    options.logger.fatal({ err }, 'api crashed: an uncaught exception');
    exit(1);
  });
  on('unhandledRejection', (reason: unknown) => {
    options.logger.fatal({ err: reason }, 'api crashed: an unhandled rejection');
    exit(1);
  });
}
