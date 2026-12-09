// Stopping the API (RPT-D-9): SIGTERM answers the requests in flight and exits, promptly even for a caller that keeps
// its connections alive; the deadline closes what is left; a crash is said before the process goes; and the containers
// run behind an init and come back after a crash.

import { readFileSync } from 'node:fs';
import { Agent, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { stopGracefully } from '../src/shutdown.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');

interface Answer {
  readonly status: number;
  readonly connection: string | undefined;
  readonly body: string;
}

/** A GET through `agent`, which keeps its connection alive (as the apps' servers do), resolved with what came back. */
function get(agent: Agent, port: number, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function harness(slowMs: number, graceMs: number, flush?: () => Promise<void>) {
  let entered: () => void = () => undefined;
  const inside = new Promise<void>((resolve) => (entered = resolve));
  const app = new Hono();
  app.get('/quick', (c) => c.text('quick'));
  app.get('/slow', async (c) => {
    entered();
    await new Promise((resolve) => setTimeout(resolve, slowMs));
    return c.text('answered');
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', () => resolve())));
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const logged: Array<{ level: string; msg: string }> = [];
  const log = (level: string) => (_fields: Record<string, unknown>, msg: string) => void logged.push({ level, msg });
  const exits: number[] = [];
  let firstExit: (code: number) => void = () => undefined;
  const exit = new Promise<number>((resolve) => (firstExit = resolve));
  stopGracefully(server, {
    logger: { info: log('info'), error: log('error'), fatal: log('fatal') },
    graceMs,
    ...(flush === undefined ? {} : { flush }),
    exit: (code) => {
      exits.push(code);
      firstExit(code);
    },
    on: (event, listener) => void listeners.set(event, listener),
  });
  const port = (server.address() as AddressInfo).port;
  return { server, inside, listeners, logged, exit, exits, port };
}

describe('stopping the API (RPT-D-9)', () => {
  it('on SIGTERM answers the request in flight, closes its kept-alive connection, takes no new one, and exits 0 promptly', async () => {
    const order: string[] = [];
    // a flush that takes a moment: "flushed" is written when it is done, so the order shows it was waited for
    const h = await harness(300, 5_000, () => new Promise<void>((resolve) => setTimeout(() => (order.push('flushed'), resolve()), 50)));
    // the caller keeps its connection alive far past the grace, as an app's server does
    const agent = new Agent({ keepAlive: true, keepAliveMsecs: 60_000 });
    // the connection is open and idle-kept before the stop: a quick request first, on the same agent
    expect((await get(agent, h.port, '/quick')).connection).toBe('keep-alive');
    const inFlight = get(agent, h.port, '/slow');
    await h.inside;
    const stoppedAt = Date.now();
    h.listeners.get('SIGTERM')?.();
    // a second signal is the same stop, not another
    h.listeners.get('SIGINT')?.();
    // its answer comes, and ends its connection
    expect(await inFlight).toEqual({ status: 200, connection: 'close', body: 'answered' });
    expect(await h.exit).toBe(0);
    // promptly: on the answer, not on the caller's keep-alive or the grace
    expect(Date.now() - stoppedAt).toBeLessThan(1_500);
    order.push('exited');
    expect(order).toEqual(['flushed', 'exited']);
    // nothing listens any more
    await expect(get(new Agent(), h.port, '/quick')).rejects.toThrow();
    expect(h.exits).toEqual([0]);
    expect(h.logged.map((l) => l.msg)).toEqual(['api stopping: no new connections, finishing the requests in flight', 'api stopped']);
    agent.destroy();
  });

  it('at the deadline closes what is still in flight and exits 1, once', async () => {
    const h = await harness(10_000, 200);
    const inFlight = get(new Agent({ keepAlive: true }), h.port, '/slow').then(
      () => 'answered',
      () => 'closed',
    );
    await h.inside;
    h.listeners.get('SIGTERM')?.();
    expect(await h.exit).toBe(1);
    expect(await inFlight).toBe('closed');
    // a fixed wait, on purpose: nothing signals an exit that did not happen, so the test gives one the time to
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.exits).toEqual([1]);
    expect(h.logged.map((l) => l.level)).toEqual(['info', 'error']);
  });

  it('bounds the flush by the deadline: spans that never go do not hold the process past it', async () => {
    const h = await harness(0, 300, () => new Promise<void>(() => undefined));
    h.listeners.get('SIGTERM')?.();
    expect(await h.exit).toBe(1);
    // the same fixed wait, for the exit that must not follow
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.exits).toEqual([1]);
    expect(h.logged.map((l) => l.msg)).toEqual(['api stopping: no new connections, finishing the requests in flight', 'api stopping: the spans were not sent by the deadline']);
  });

  it("tells no answer whose headers have gone to close: it would throw (an answer given at once, inside the server's own listener)", () => {
    let onRequest: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
    const listeners = new Map<string, (...args: unknown[]) => void>();
    stopGracefully(
      { close: () => undefined, on: (_event, listener) => void (onRequest = listener) },
      { logger: { info: () => undefined, error: () => undefined, fatal: () => undefined }, exit: () => undefined, on: (e, l) => void listeners.set(e, l) },
    );
    listeners.get('SIGTERM')?.();
    // Fakes of the request and the response, holding only what the listener touches: a real ServerResponse whose headers
    // have gone needs a socket and a written answer, which is the case this stands for.
    const req = {} as IncomingMessage;
    const sent = { headersSent: true, setHeader: () => { throw new Error('ERR_HTTP_HEADERS_SENT'); }, once: () => undefined } as unknown as ServerResponse;
    expect(() => onRequest?.(req, sent)).not.toThrow();
    const headers: Record<string, string> = {};
    const unsent = { headersSent: false, setHeader: (k: string, v: string) => void (headers[k] = v), once: () => undefined } as unknown as ServerResponse;
    onRequest?.(req, unsent);
    expect(headers).toEqual({ Connection: 'close' });
  });

  it('says a crash through the logger, and exits 1 for each', async () => {
    const h = await harness(0, 1_000);
    h.listeners.get('uncaughtException')?.(new Error('boom'));
    h.listeners.get('unhandledRejection')?.(new Error('lost'));
    expect(h.exits).toEqual([1, 1]);
    expect(h.logged).toEqual([
      { level: 'fatal', msg: 'api crashed: an uncaught exception' },
      { level: 'fatal', msg: 'api crashed: an unhandled rejection' },
    ]);
    h.server.close();
  });

  it('runs every long-running service behind a restart policy, and the API and the worker behind an init (docker-compose.yml)', () => {
    const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
    const block = (service: string): string => {
      const start = compose.indexOf(`\n  ${service}:\n`);
      expect(start, service).toBeGreaterThan(0);
      const rest = compose.slice(start + 1);
      const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
      return next < 0 ? rest : rest.slice(0, next + 1);
    };
    for (const service of ['api', 'worker']) expect(block(service), service).toMatch(/\n {4}init: true\n/);
    // all of them, so a restart of Docker brings back the stack whole, not an API with no database under it
    for (const service of ['postgres', 'pgbouncer', 'minio', 'api', 'worker', 'renderer', 'web', 'admin', 'vendor-portal', 'client-portal']) {
      expect(block(service), service).toMatch(/\n {4}restart: unless-stopped\n/);
    }
    // and none of the one-shots, which must end
    for (const service of ['migrate', 'minio-init', 'seed']) expect(block(service), service).not.toMatch(/restart:/);
  });
});
