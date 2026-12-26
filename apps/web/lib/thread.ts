import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { reportError } from "@/lib/observability";
import { THREAD_DATA, type Job, type JobResults } from "@/lib/thread-jobs";

/**
 * Threads beside the event loop, for work that takes long in one piece
 * (lib/thread-jobs.ts): one for short jobs and one for long ones, which would
 * hold the short up, since no job can be interrupted. Each starts with its
 * first job, is given one at a time, and does not keep the process alive.
 *
 * A thread's time is shared out between accounts, job by job: next is the one
 * that would leave its account with the least time used. Work of many long
 * jobs therefore takes turns with everyone else's, however long it goes on;
 * an account's own jobs go in the order their work began.
 */

/** The job itself failed: it would fail again. */
export class JobError extends Error {}
/** The thread ended with the job, on every try: there is no answer, and it may work later. */
export class ThreadEndedError extends Error {
  constructor() {
    super("The work could not be done on a thread.");
  }
}
/** The work waited for its turn for as long as it may (`mayWaitMs`); it can be done later. */
export class WaitedTooLongError extends Error {
  constructor() {
    super("The threads were busy with other work for too long.");
  }
}

/** Longer than any job takes: a thread that gives no answer for this long is started anew. */
const JOB_LIMIT_MS = 30_000;
/** How often a job is given to a thread; one that ends the thread is not tried forever. */
const MAX_TRIES = 2;
/** A job that may take longer than this is a long one. */
export const SHORT_MS = 300;

/** One piece of work for an account: a delivery, a parse, a preview. */
interface Work {
  account: string;
  /** When it began, as a count. */
  order: number;
  /** How long its jobs take at most, those done included. */
  ms: number;
  /** How long its jobs waited for their turn. */
  waited: number;
  limits: WorkLimits;
}

export interface WorkLimits {
  /**
   * Hears before each job how long the work's jobs take at most, that one
   * included; when it throws, the job is not done and fails with the error.
   */
  onJob?: (ms: number) => void;
  /** How long its jobs may wait for their turn, all together; past that they fail with WaitedTooLongError. */
  mayWaitMs?: number;
}

interface Waiting {
  job: Job;
  work: Work;
  /** How long it takes at most. */
  ms: number;
  tries: number;
  /** Since when it waits for its turn. */
  since: number;
  /** Ends the wait when the work may not wait longer. */
  end?: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const current = new AsyncLocalStorage<Work>();
let begun = 0;

function begin(account: string | null, limits: WorkLimits = {}): Work {
  return { account: account ?? "", order: ++begun, ms: 0, waited: 0, limits };
}

/** Runs `work` with its jobs counted as this account's. */
export function forAccount<T>(account: string | null, work: () => T, limits?: WorkLimits): T {
  return current.run(begin(account, limits), work);
}

/**
 * How long this work's jobs waited for their turn so far. Work with a time
 * budget leaves it out: how long others take says nothing about this work.
 */
export function timeWaited(): number {
  return current.getStore()?.waited ?? 0;
}

/** Runs `work` for the same account, but as work of its own: others wait for its result, too. */
export function apart<T>(work: () => T): T {
  return forAccount(current.getStore()?.account ?? null, work);
}

/** Counts what `apart()` does for this work, too, which waits for it like for a job of its own. */
export function waitsFor(ms: number): void {
  const work = current.getStore();
  if (!work || ms === 0) return;
  work.ms += ms;
  work.limits.onJob?.(work.ms);
}

class Thread {
  private worker: Worker | null = null;
  private running: { waiting: Waiting; since: number; limit: NodeJS.Timeout } | null = null;
  /** After an answer, until the work it is for had the time to ask for its next job. */
  private pause: NodeJS.Timeout | null = null;
  /** The jobs that wait, by account and in the order their work began. */
  private readonly queues = new Map<string, Waiting[]>();
  /** The time each account used, in ms, since there last was nothing to do. */
  private readonly used = new Map<string, number>();
  /** What an account counts as having used at least: one that comes later is not ahead by all of it. */
  private least = 0;

  timeUsed(account: string): number {
    return Math.max(this.used.get(account) ?? 0, this.least);
  }

  add(waiting: Waiting): void {
    const { account, order } = waiting.work;
    const jobs = this.queues.get(account);
    if (!jobs) this.queues.set(account, [waiting]);
    else jobs.splice(jobs.findLastIndex(({ work }) => work.order <= order) + 1, 0, waiting);
    this.waits(waiting);
    this.runNext();
  }

  /** A job begins to wait, for no longer than its work may. */
  private waits(waiting: Waiting): void {
    waiting.since = performance.now();
    const { limits, waited } = waiting.work;
    if (limits.mayWaitMs === undefined) return;
    const left = limits.mayWaitMs - waited;
    waiting.end = setTimeout(() => {
      this.remove(waiting);
      waiting.reject(new WaitedTooLongError());
    }, left);
  }

  private remove(waiting: Waiting): void {
    const { account } = waiting.work;
    const jobs = this.queues.get(account)!.filter((other) => other !== waiting);
    if (jobs.length > 0) this.queues.set(account, jobs);
    else this.queues.delete(account);
  }

  private start(): Worker {
    // Turbopack bundles this path as the thread's code. Written as a `new URL()`
    // it would also publish the source among the site's static files.
    const worker = new Worker(path.join(__dirname, "thread-jobs.ts"), { workerData: THREAD_DATA });
    worker.on("message", (message: { result?: unknown; error?: string }) => {
      if (this.worker !== worker) return;
      const waiting = this.finished();
      if (message.error !== undefined) waiting?.reject(new JobError(message.error));
      else waiting?.resolve(message.result);
      this.pause = setTimeout(() => {
        this.pause = null;
        this.runNext();
      }, PAUSE_MS);
    });
    worker.on("error", (error) => this.ended(worker, error));
    worker.on("exit", () => this.ended(worker, new Error("The thread ended.")));
    return worker;
  }

  private finished(): Waiting | null {
    if (!this.running) return null;
    const { waiting, since, limit } = this.running;
    this.running = null;
    clearTimeout(limit);
    const { account } = waiting.work;
    this.used.set(account, this.timeUsed(account) + performance.now() - since);
    return waiting;
  }

  /**
   * The thread is gone, or did not start. The jobs that wait go to a new one,
   * and so does the one it had, once: never to the event loop.
   */
  private ended(worker: Worker | null, error: unknown): void {
    if (this.worker !== worker) return;
    this.worker = null;
    void worker?.terminate();
    reportError("[thread] the thread ended", error);
    const waiting = this.finished();
    if (waiting && waiting.tries < MAX_TRIES) {
      const { account } = waiting.work;
      this.queues.set(account, [waiting, ...(this.queues.get(account) ?? [])]);
      this.waits(waiting);
    } else {
      waiting?.reject(new ThreadEndedError());
    }
    this.runNext();
  }

  /** Takes the job whose turn it is out of the queues. */
  private next(): Waiting | null {
    let first: { waiting: Waiting; after: number } | undefined;
    let least = Infinity;
    for (const [account, [waiting]] of this.queues) {
      const { work, ms } = waiting!;
      const before = this.timeUsed(account);
      const after = before + ms;
      least = Math.min(least, before);
      const behind = first && (after - first.after || work.order - first.waiting.work.order);
      if (behind === undefined || behind < 0) first = { waiting: waiting!, after };
    }
    if (!first) {
      // Nobody waits: all start even again.
      this.used.clear();
      this.least = 0;
      return null;
    }
    this.least = Math.max(this.least, least);
    this.remove(first.waiting);
    return first.waiting;
  }

  private runNext(): void {
    if (this.running || this.pause) return;
    const waiting = this.next();
    if (!waiting) {
      this.worker?.unref();
      return;
    }
    waiting.tries++;
    clearTimeout(waiting.end);
    waiting.work.waited += performance.now() - waiting.since;
    const limit = setTimeout(
      () => this.ended(this.worker, new Error("A job took too long.")),
      JOB_LIMIT_MS
    );
    this.running = { waiting, since: performance.now(), limit };
    try {
      this.worker ??= this.start();
      this.worker.ref();
      this.worker.postMessage(waiting.job);
    } catch (error) {
      this.ended(this.worker, error);
    }
  }
}

const PAUSE_MS = 1;

const shortJobs = new Thread();
const longJobs = new Thread();

/** The time an account used of the threads, to compare with others'. */
export function threadTimeUsed(account: string): number {
  return shortJobs.timeUsed(account) + longJobs.timeUsed(account);
}

/** Runs a job on a thread, which takes `ms` at most, for its account (`forAccount()`). */
export function runOnThread<J extends Job>(job: J, ms: number): Promise<JobResults[J["kind"]]> {
  return new Promise<JobResults[J["kind"]]>((resolve, reject) => {
    const work = current.getStore() ?? begin(null);
    work.ms += ms;
    work.limits.onJob?.(work.ms);
    (ms <= SHORT_MS ? shortJobs : longJobs).add({
      job,
      work,
      ms,
      tries: 0,
      since: 0,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
  });
}
