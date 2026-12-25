import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ByteBudget, type Reservation } from "./budget";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const soon = () => Date.now() + 1_000;
/** The reservation once there is one; undefined while it waits. */
function ask(budget: ByteBudget, account: string, bytes: number, until = soon()) {
  const seen: { got?: Reservation | null } = {};
  void budget.reserve(account, bytes, until).then((got) => (seen.got = got));
  return seen;
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("ByteBudget", () => {
  it("lets in what fits, and the rest in turn as room comes", async () => {
    const budget = new ByteBudget(100, 60);
    const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => ask(budget, name, 50));
    await settle();
    expect([a, b, c, d].map(({ got }) => Boolean(got))).toEqual([true, true, false, false]);
    a.got!.resize(10);
    await settle();
    expect(Boolean(c.got)).toBe(false);
    a.got!.release();
    a.got!.release(); // a second release frees nothing more
    await settle();
    expect(Boolean(c.got)).toBe(true);
    expect(d.got).toBeUndefined();
    expect(budget.stats()).toEqual({ used: 100, accounts: 2, waiting: 1 });
  });

  it("says no when no room came in time, and at once to who does not wait", async () => {
    const budget = new ByteBudget(100, 100);
    const all = ask(budget, "a", 100);
    const waiting = ask(budget, "b", 1);
    const now = ask(budget, "c", 1, Date.now());
    await settle();
    expect(now.got).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waiting.got).toBeNull();
    all.got!.release();
    expect(budget.stats()).toEqual({ used: 0, accounts: 0, waiting: 0 });
  });

  it("keeps an account at its share from holding up the others", async () => {
    const budget = new ByteBudget(100, 40);
    const [first, second] = [ask(budget, "a", 40), ask(budget, "a", 40)];
    const other = ask(budget, "b", 40);
    await settle();
    expect(second.got).toBeUndefined();
    expect(Boolean(other.got)).toBe(true);
    first.got!.release();
    await settle();
    expect(Boolean(second.got)).toBe(true);
  });

  it("lets a large one through before small ones that came later", async () => {
    const budget = new ByteBudget(100, 80);
    const running = ask(budget, "a", 60);
    const big = ask(budget, "b", 80);
    const small = ask(budget, "c", 10);
    await settle();
    expect(small.got).toBeUndefined();
    running.got!.release();
    await settle();
    expect([Boolean(big.got), Boolean(small.got)]).toEqual([true, true]);
  });

  it("lets one larger than the share through alone", async () => {
    const budget = new ByteBudget(100, 50);
    const huge = ask(budget, "a", 5_000);
    const more = ask(budget, "a", 1);
    await settle();
    expect(Boolean(huge.got)).toBe(true);
    expect(more.got).toBeUndefined();
  });
});
