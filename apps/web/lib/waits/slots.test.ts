import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  holdingSwitch: vi.fn(),
  env: { WAIT_MAX_HELD: 200, WAIT_MAX_HELD_PER_ACCOUNT: 25 },
}));
vi.mock("./switch", () => mocks);
vi.mock("@/lib/env", () => ({ serverEnv: () => mocks.env }));

let slots: typeof import("./slots");
const nextsOwn = () => {};

beforeEach(async () => {
  delete (globalThis as { __webhooksWaitSlots?: unknown }).__webhooksWaitSlots;
  vi.resetModules();
  mocks.holdingSwitch.mockReset().mockResolvedValue("on");
  slots = await import("./slots");
});

afterEach(() => {
  process.removeListener("SIGTERM", nextsOwn);
});

describe("wait slots", () => {
  it("holds so many calls per account, and leaves the others theirs", () => {
    const mine = Array.from({ length: mocks.env.WAIT_MAX_HELD_PER_ACCOUNT }, () =>
      slots.takeWaitSlot("one")
    );
    expect(mine.every(Boolean)).toBe(true);
    expect(slots.takeWaitSlot("one")).toBeNull();
    expect(slots.takeWaitSlot("two")).not.toBeNull();

    mine[0]!.release();
    mine[0]!.release(); // a second release frees nothing more
    expect(slots.takeWaitSlot("one")).not.toBeNull();
    expect(slots.takeWaitSlot("one")).toBeNull();
  });

  it("holds so many calls in the process, whoever asks", () => {
    for (let i = 0; i < mocks.env.WAIT_MAX_HELD; i++) {
      expect(slots.takeWaitSlot(`account ${i % 20}`)).not.toBeNull();
    }
    expect(slots.takeWaitSlot("a new account")).toBeNull();
  });

  it("forgets an account that holds nothing", () => {
    const slot = slots.takeWaitSlot("one")!;
    expect(slots.heldWaits()).toEqual({ held: 1, accounts: 1 });
    slot.release();
    expect(slots.heldWaits()).toEqual({ held: 0, accounts: 0 });
  });

  it("lets go of every held call soon after staff turn holding off, not when the switch cannot be read", async () => {
    vi.useFakeTimers();
    try {
      const held = [slots.takeWaitSlot("one")!, slots.takeWaitSlot("two")!];
      mocks.holdingSwitch.mockResolvedValue("unknown");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(held.some(({ off }) => off.aborted)).toBe(false);
      mocks.holdingSwitch.mockResolvedValue("off");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(held.every(({ off }) => off.aborted)).toBe(true);

      // Back on: calls held from now on are held. With none held nobody asks.
      held.forEach((slot) => slot.release());
      mocks.holdingSwitch.mockClear().mockResolvedValue("on");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.holdingSwitch).not.toHaveBeenCalled();
      expect(slots.takeWaitSlot("one")!.off.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends every held call on SIGTERM and holds none after it", () => {
    process.on("SIGTERM", nextsOwn);
    const slot = slots.takeWaitSlot("one")!;
    expect(slots.isStopping()).toBe(false);
    process.emit("SIGTERM");
    expect(slot.stopping.aborted).toBe(true);
    expect(slots.isStopping()).toBe(true);
    expect(slots.takeWaitSlot("one")).toBeNull();
  });

  it("leaves SIGTERM alone when nothing else handles it", () => {
    // Our listener by itself would keep the process from exiting.
    const others = process.listeners("SIGTERM");
    process.removeAllListeners("SIGTERM");
    try {
      slots.takeWaitSlot("one");
      expect(process.listenerCount("SIGTERM")).toBe(0);
    } finally {
      for (const listener of others) process.on("SIGTERM", listener);
    }
  });
});
