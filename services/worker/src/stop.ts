// Stopping the worker (RPT-D-9).
//
// It stopped pg-boss with `graceful: false` and exited at once, so a job running at a deploy was abandoned mid-way and
// came back as a retry spent: every deploy burned one of a job's few attempts (`MAX_ATTEMPTS`). Now a job that ends
// within the grace is finished before the process exits. One still running at the grace is failed back to its queue by
// pg-boss (`failWip`, an attempt spent, retried later), and the stop says so and exits 1: a long export (RPT-D-11) can
// still lose an attempt at a deploy, and it is no longer silent.

/** What pg-boss is asked, as far as stopping goes. */
export interface Stoppable {
  stop(options: { graceful: boolean; timeout: number; close: boolean }): Promise<void>;
}

export interface WorkerStop {
  readonly boss: Stoppable | null;
  /** The worker's own timers (the keep-alive, the purge), cleared so nothing new starts. */
  readonly timers: readonly ReturnType<typeof setInterval>[];
  readonly tracing: { shutdown(): Promise<void> };
  /** How many jobs the handlers are working now: more than none once pg-boss has stopped means one was failed back. */
  readonly inHand: () => number;
  readonly log: (fields: Record<string, unknown>) => void;
  readonly exit: (code: number) => void;
  /** How long pg-boss waits for the job in hand. The backstop follows its poll and the shutdown work (`BACKSTOP_AFTER_MS`). */
  readonly graceMs: number;
}

/** How long pg-boss waits for the job in hand once a stop is asked for. */
export const WORKER_STOP_GRACE_MS = 6_500;
/** pg-boss looks at its jobs in hand every 500 ms, so its wait can run this much past its timeout. */
export const BOSS_POLL_MS = 500;
/** Then its `failWip` (one statement), its pool's close and the spans' send. */
export const SHUTDOWN_WORK_MS = 1_500;
/** The backstop: after the wait, the poll and the shutdown work, and still inside Docker's 10 s before SIGKILL. */
export const BACKSTOP_AFTER_MS = BOSS_POLL_MS + SHUTDOWN_WORK_MS;

/** Finish the job in hand, then exit: 0 when it was finished, 1 when one was failed back or the stop did not complete. */
export async function stopWorker(deps: WorkerStop, signal: string): Promise<void> {
  for (const timer of deps.timers) clearInterval(timer);
  deps.log({ level: 'info', msg: 'worker stopping: finishing the job in hand', signal, graceMs: deps.graceMs, inHand: deps.inHand() });
  let exited = false;
  let phase: 'queue' | 'spans' = 'queue';
  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    clearTimeout(atGrace);
    clearTimeout(backstop);
    deps.exit(code);
  };
  // What is still in hand when pg-boss's wait runs out is what it fails back to its queue (`failWip`), unless it ends
  // before pg-boss's next look (500 ms on): read then, not after its close, by when such a job may have ended and look
  // finished. Said as an error either way: the stop did not finish it within the grace.
  let heldAtGrace = 0;
  const atGrace = setTimeout(() => (heldAtGrace = deps.inHand()), deps.graceMs);
  // the backstop if a promise never settles, said for the step it stopped at
  const backstop = setTimeout(() => {
    deps.log({
      level: 'error',
      msg: phase === 'queue' ? 'worker stopping: the job queue had not stopped at the deadline' : 'worker stopping: the spans were not sent by the deadline',
      signal,
    });
    exitOnce(1);
  }, deps.graceMs + BACKSTOP_AFTER_MS);
  try {
    await deps.boss?.stop({ graceful: true, timeout: deps.graceMs, close: true });
  } catch (err) {
    deps.log({ level: 'error', msg: 'worker stopping: the job queue did not stop cleanly', signal, err });
    exitOnce(1);
    return;
  }
  clearTimeout(atGrace);
  const failedBack = Math.max(heldAtGrace, deps.inHand());
  if (failedBack > 0) {
    deps.log({ level: 'error', msg: 'worker stopped with a job still running at the grace: pg-boss fails such a job back to its queue, an attempt spent, unless it ended before its next look', signal, inHand: failedBack });
  }
  phase = 'spans';
  try {
    await deps.tracing.shutdown();
  } catch (err) {
    deps.log({ level: 'error', msg: 'worker stopping: the spans were not sent', signal, err });
    exitOnce(1);
    return;
  }
  if (failedBack > 0) {
    exitOnce(1);
    return;
  }
  deps.log({ level: 'info', msg: 'worker stopped', signal });
  exitOnce(0);
}

/** Ask for one stop on SIGINT or SIGTERM, whichever comes first. `on` is the process's in the worker, a fake in a test. */
export function onStopSignals(on: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => void, stop: (signal: string) => void): void {
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    on(signal, () => {
      if (stopping) return;
      stopping = true;
      stop(signal);
    });
  }
}
