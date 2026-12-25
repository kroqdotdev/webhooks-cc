import { describe, expect, it, vi } from "vitest";
import { inTurn, together } from "./together";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open: () => open(), passed };
}

describe("together", () => {
  it("runs once for all who ask before it starts, and anew for who comes later", async () => {
    const { open, passed } = gate();
    const run = vi.fn(async () => {
      await passed;
      return run.mock.calls.length;
    });
    const early = [together("k", run), together("k", run)];
    await tick();
    await tick();
    expect(run).toHaveBeenCalledOnce();
    // Its query may have missed what woke this one.
    const late = together("k", run);
    await tick();
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    open();
    await Promise.all([...early, late]);
  });

  it("runs so many at a time, those that finish an answer first, whatever fails", async () => {
    const { open, passed } = gate();
    let running = 0;
    let most = 0;
    const order: string[] = [];
    const work = (name: string) => async () => {
      running += 1;
      most = Math.max(most, running);
      await passed;
      order.push(name);
      running -= 1;
      if (name === "fails") throw new Error(name);
    };
    const all = [
      ...Array.from({ length: 30 }, (_, i) => inTurn(work(`look ${i}`))),
      inTurn(work("fails")).catch(() => {}),
      inTurn(work("read"), true),
    ];
    await tick();
    expect(running).toBe(12);
    open();
    await Promise.all(all);
    expect(most).toBe(12);
    expect(order.indexOf("read")).toBeLessThan(order.indexOf("look 13"));
    await inTurn(work("after"));
    expect(running).toBe(0);
  });
});
