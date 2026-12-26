import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventEmitter } from "node:events";
import type { Job, TestJob } from "./thread-jobs";

/** Threads that do nothing by themselves: a test answers for them, or ends them. */
const { threads, reportError } = vi.hoisted(() => ({
  threads: [] as (EventEmitter & { jobs: Job[]; terminate: () => void })[],
  reportError: vi.fn(),
}));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  class Worker extends EventEmitter {
    jobs: Job[] = [];
    ref = vi.fn();
    unref = vi.fn();
    terminate = vi.fn();
    postMessage = (job: Job) => this.jobs.push(job);
    constructor() {
      super();
      threads.push(this);
    }
  }
  return { Worker, parentPort: null, workerData: null };
});
vi.mock("@/lib/observability", () => ({ reportError }));

const job = (text: string): TestJob => ({ kind: "test", pattern: "a", text });
const given = (thread = threads.at(-1)!) => thread.jobs.map((each) => (each as TestJob).text);
/** The thread answers after `ms`, and gets its next job. */
const answer = async (ms = 10) => {
  await vi.advanceTimersByTimeAsync(ms);
  threads.at(-1)!.emit("message", { result: true });
  await vi.advanceTimersByTimeAsync(1);
};

let lib: typeof import("./thread");
beforeEach(async () => {
  vi.useFakeTimers();
  threads.length = 0;
  reportError.mockClear();
  vi.resetModules();
  lib = await import("./thread");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the thread", () => {
  /** Work of an account: jobs one after the other, which take this long. */
  const work = (account: string, name: string, jobs: number, ms: number) =>
    lib.forAccount(account, async () => {
      for (let i = 1; i <= jobs; i++) await lib.runOnThread(job(`${name}${i}`), ms);
    });

  it("gives the accounts turns, however many jobs one has", async () => {
    const all = [1, 2, 3, 4].map((i) => work("acme", `acme ${i}.`, 1, 10));
    all.push(work("globex", "globex 1.", 1, 10), work("globex", "globex 2.", 1, 10));
    all.push(work("initech", "initech 1.", 1, 10));
    for (let i = 0; i < 7; i++) await answer();
    await Promise.all(all);
    expect(given().map((text) => text.slice(0, -2))).toEqual([
      "acme 1",
      "globex 1",
      "initech 1",
      "acme 2",
      "globex 2",
      "acme 3",
      "acme 4",
    ]);
    expect(threads).toHaveLength(1);
  });

  it("takes turns between accounts job by job, and finishes an account's work in its order", async () => {
    const all = ["a", "b"].map((name) => work("acme", name, 3, 1000));
    all.push(work("globex", "c", 3, 1000));
    for (let i = 0; i < 9; i++) await answer(1000);
    await Promise.all(all);
    expect(given()).toEqual(["a1", "c1", "a2", "c2", "a3", "c3", "b1", "b2", "b3"]);
  });

  it("says how long work waited for others, without the time its own jobs took", async () => {
    void work("busy", "busy ", 1, 1000);
    const waited: number[] = [];
    const parse = lib.forAccount("acme", async () => {
      for (const name of ["one", "two"]) {
        await lib.runOnThread(job(name), 500);
        waited.push(Math.round(lib.timeWaited()));
      }
    });
    await answer(1000);
    await answer(500);
    await answer(500);
    await parse;
    // The first came behind the other's job, the second only behind the pause.
    expect(waited).toEqual([1001, 1002]);
    expect(lib.timeWaited()).toBe(0);
  });

  it("ends a wait that takes longer than the work may wait in all", async () => {
    void work("busy", "busy ", 1, 2000);
    const parse = lib.forAccount(
      "acme",
      async () => {
        await lib.runOnThread(job("first"), 500);
        await lib.runOnThread(job("second"), 500);
      },
      { mayWaitMs: 3000 }
    );
    const refused = expect(parse).rejects.toBeInstanceOf(lib.WaitedTooLongError);
    await answer(2000);
    void work("other", "other ", 1, 400);
    await answer(500);
    expect(given()).toEqual(["busy 1", "first", "other 1"]);
    // The first waited two seconds, so the second may wait one.
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
    await answer();
    expect(given()).toEqual(["busy 1", "first", "other 1"]);
  });

  it("does short jobs beside the long ones", async () => {
    const long = work("busy", "long ", 2, 1500);
    const short = work("acme", "short ", 3, 20);
    expect(threads.map(given)).toEqual([["long 1"], ["short 1"]]);
    for (let i = 0; i < 3; i++) await answer();
    await short;
    expect(threads.map(given)).toEqual([["long 1"], ["short 1", "short 2", "short 3"]]);
    void long;
  });

  it("lets an account that used little go first, and not for ever", async () => {
    void work("busy", "busy ", 1, 90);
    void work("other", "other ", 1, 90);
    await answer(90);
    const quick = Array.from({ length: 30 }, (_, i) => work("acme", `acme ${i}.`, 1, 15));
    for (let i = 0; i < 20; i++) await answer(15);
    const done = given();
    expect(done.indexOf("other 1")).toBe(1);
    void work("late", "late ", 1, 15);
    await answer(15);
    await answer(15);
    // Acme has used 280 ms by now.
    expect(given()).toContain("late 1");
    void quick;
  });

  it("counts work done apart for whoever waits for it, and may refuse", async () => {
    const heard: number[] = [];
    let shared!: Promise<boolean>;
    const first = lib.forAccount(
      "acme",
      async () => {
        shared = lib.apart(() => lib.runOnThread(job("shared"), 300));
        lib.waitsFor(300);
        await shared;
      },
      {
        onJob: (ms) => {
          heard.push(ms);
          throw new Error("no room");
        },
      }
    );
    await expect(first).rejects.toThrow("no room");
    expect(heard).toEqual([300]);
    await answer();
    // Refusing one that waits does not end it for the others.
    expect(await shared).toBe(true);
    const refused = lib.forAccount("acme", () => lib.runOnThread(job("refused"), 20), {
      onJob: () => {
        throw new Error("no room");
      },
    });
    await expect(refused).rejects.toThrow("no room");
    expect(given()).toEqual(["shared"]);
  });

  it("starts another one when it ends, with every job still to do", async () => {
    const jobs = ["one", "two", "three"].map((text) => lib.runOnThread(job(text), 10));
    await answer();
    threads[0].emit("error", new Error("out of memory"));
    threads[0].emit("exit", 1);
    expect(threads).toHaveLength(2);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(given()).toEqual(["two"]);
    // An answer of the one that ended counts for nothing.
    threads[0].emit("message", { result: false });
    await answer();
    await answer();
    expect(given()).toEqual(["two", "three"]);
    expect(await Promise.all(jobs)).toEqual([true, true, true]);
  });

  it("gives up a job that ends it twice, and does the others", async () => {
    const bad = lib.runOnThread(job("bad"), 10);
    const refused = expect(bad).rejects.toThrow("could not be done");
    const good = lib.runOnThread(job("good"), 10);
    threads[0].emit("exit", 1);
    threads[1].emit("exit", 1);
    await refused;
    await expect(bad).rejects.not.toBeInstanceOf(lib.JobError);
    expect(given()).toEqual(["good"]);
    await answer();
    expect(await good).toBe(true);
  });

  it("ends one whose job never finishes", async () => {
    const stuck = lib.runOnThread(job("stuck"), 10);
    const refused = expect(stuck).rejects.toThrow("could not be done");
    vi.advanceTimersByTime(30_000);
    expect(threads[0].terminate).toHaveBeenCalledTimes(1);
    expect(given()).toEqual(["stuck"]);
    vi.advanceTimersByTime(30_000);
    await refused;
    expect(threads).toHaveLength(2);
  });

  it("passes on a job's own failure without trying it again", async () => {
    const failed = lib.runOnThread(job("bad"), 10);
    threads[0].emit("message", { error: "not JSON" });
    await expect(failed).rejects.toBeInstanceOf(lib.JobError);
    expect(given()).toEqual(["bad"]);
    expect(reportError).not.toHaveBeenCalled();
  });
});
