import { describe, expect, it } from "vitest";
import { nextTurn, rest } from "./turns";

describe("turns", () => {
  it("give one waiter its turn per round of the event loop", async () => {
    const order: string[] = [];
    const round = () => new Promise<void>((resolve) => setImmediate(resolve));
    const waiters = ["a", "b", "c"].map((name) => nextTurn().then(() => order.push(name)));
    for (let i = 0; i < 4; i++) {
      await round();
      order.push("|");
    }
    await Promise.all(waiters);
    expect(order.join("")).toMatch(/^\|a\|b\|c\|?$/);
  });

  it("let other work run during steps that take long", async () => {
    let other = 0;
    const timer = setInterval(() => other++, 1);
    for (let i = 0; i < 20; i++) {
      const until = performance.now() + 5;
      while (performance.now() < until);
      await rest();
    }
    clearInterval(timer);
    expect(other).toBeGreaterThan(3);
  });

  it("go on at once while a turn lasts", async () => {
    await nextTurn();
    let elsewhere = false;
    setImmediate(() => (elsewhere = true));
    await rest();
    expect(elsewhere).toBe(false);
  });

  it("go on at once when the event loop was free just before", async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    let elsewhere = false;
    setImmediate(() => (elsewhere = true));
    await rest();
    expect(elsewhere).toBe(false);
    // Work of the same round shares the turn.
    const until = performance.now() + 12;
    while (performance.now() < until);
    await Promise.resolve();
    await rest();
    expect(elsewhere).toBe(true);
  });
});
