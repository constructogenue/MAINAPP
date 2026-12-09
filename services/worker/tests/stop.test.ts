// Stopping the worker (RPT-D-9): a job that ends within the grace is finished before the process exits, so a deploy no
// longer spends its attempt; one that does not is failed back by pg-boss, and the stop says so and exits 1.

import { describe, expect, it } from 'vitest';
import { BACKSTOP_AFTER_MS, BOSS_POLL_MS, WORKER_STOP_GRACE_MS, onStopSignals, stopWorker, type Stoppable, type WorkerStop } from '../src/stop.js';

function deps(boss: Stoppable | null, inHand: () => number = () => 0, graceMs = 50, shutdown: () => Promise<void> = async () => undefined) {
  const order: string[] = [];
  const exits: number[] = [];
  let firstExit: (code: number) => void = () => undefined;
  const exit = new Promise<number>((resolve) => (firstExit = resolve));
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 5);
  const d: WorkerStop = {
    boss,
    timers: [timer],
    tracing: { shutdown: async () => (await shutdown(), void order.push('tracing')) },
    inHand,
    log: (fields) => void order.push(String(fields['msg'])),
    exit: (code) => {
      order.push(`exit ${String(code)}`);
      exits.push(code);
      firstExit(code);
    },
    graceMs,
  };
  return { d, order, exit, exits, ticks: () => ticks };
}

describe('stopping the worker (RPT-D-9)', () => {
  it('asks pg-boss to finish the job in hand, then exits 0', async () => {
    const asked: unknown[] = [];
    let working = 1;
    const t = deps(
      {
        stop: async (options) => {
          asked.push(options);
          // the job in hand ends within the grace
          await new Promise((resolve) => setTimeout(resolve, 30));
          working = 0;
        },
      },
      () => working,
    );
    await stopWorker(t.d, 'SIGTERM');
    expect(asked).toEqual([{ graceful: true, timeout: 50, close: true }]);
    expect(await t.exit).toBe(0);
    expect(t.order).toEqual(['worker stopping: finishing the job in hand', 'tracing', 'worker stopped', 'exit 0']);
    // and its own timers start nothing more
    const before = t.ticks();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.ticks()).toBe(before);
  });

  it('says a job still running at the grace was failed back, and exits 1', async () => {
    // pg-boss's own way past its timeout: it fails the job in hand back to the queue and resolves
    const t = deps({ stop: async () => new Promise((resolve) => setTimeout(resolve, 30)) }, () => 1);
    await stopWorker(t.d, 'SIGTERM');
    expect(t.exits).toEqual([1]);
    expect(t.order).toEqual([
      'worker stopping: finishing the job in hand',
      'worker stopped with a job still running at the grace: pg-boss fails such a job back to its queue, an attempt spent, unless it ended before its next look',
      'tracing',
      'exit 1',
    ]);
  });

  it('reads the job in hand at the grace, not after pg-boss has closed: one that ends in between is still said', async () => {
    // still running when the wait runs out (at 20 ms), ended by the time pg-boss's stop resolves (60 ms)
    let working = 1;
    setTimeout(() => (working = 0), 40);
    const t = deps({ stop: async () => new Promise((resolve) => setTimeout(resolve, 60)) }, () => working, 20);
    await stopWorker(t.d, 'SIGTERM');
    expect(t.exits).toEqual([1]);
  });

  it('says a failed flush of the spans as its own, after the verdict on the job in hand', async () => {
    const t = deps({ stop: async () => undefined }, () => 1, 50, async () => Promise.reject(new Error('collector down')));
    await stopWorker(t.d, 'SIGTERM');
    expect(t.exits).toEqual([1]);
    expect(t.order).toEqual([
      'worker stopping: finishing the job in hand',
      'worker stopped with a job still running at the grace: pg-boss fails such a job back to its queue, an attempt spent, unless it ended before its next look',
      'worker stopping: the spans were not sent',
      'exit 1',
    ]);
  });

  it('exits 1 when pg-boss does not stop cleanly', async () => {
    const t = deps({ stop: async () => Promise.reject(new Error('connection lost')) });
    await stopWorker(t.d, 'SIGTERM');
    expect(t.exits).toEqual([1]);
    expect(t.order.at(-2)).toBe('worker stopping: the job queue did not stop cleanly');
  });

  it('exits 1 at the backstop when pg-boss never settles, and only once', async () => {
    const t = deps({ stop: () => new Promise<void>(() => undefined) }, () => 0, 10);
    void stopWorker(t.d, 'SIGTERM');
    expect(await t.exit).toBe(1);
    expect(t.order).toEqual(['worker stopping: finishing the job in hand', 'worker stopping: the job queue had not stopped at the deadline', 'exit 1']);
    expect(t.exits).toEqual([1]);
  });

  it('exits 0 when no job queue was started', async () => {
    const t = deps(null);
    await stopWorker(t.d, 'SIGINT');
    expect(t.exits).toEqual([0]);
  });

  it('asks for one stop on SIGINT or SIGTERM, whichever comes first', () => {
    const listeners = new Map<string, () => void>();
    const stops: string[] = [];
    onStopSignals((signal, listener) => void listeners.set(signal, listener), (signal) => void stops.push(signal));
    expect([...listeners.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
    listeners.get('SIGTERM')?.();
    listeners.get('SIGINT')?.();
    listeners.get('SIGTERM')?.();
    expect(stops).toEqual(['SIGTERM']);
  });

  it('waits less than Docker gives a container before SIGKILL, in the worst case', () => {
    // pg-boss's wait can run one poll past its timeout; the backstop comes after that poll and the shutdown work, and
    // all of it inside Docker's 10 s
    expect(BACKSTOP_AFTER_MS).toBeGreaterThan(BOSS_POLL_MS);
    expect(WORKER_STOP_GRACE_MS + BACKSTOP_AFTER_MS).toBeLessThan(10_000);
  });
});
