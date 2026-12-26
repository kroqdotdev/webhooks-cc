import { beforeEach, describe, expect, it, vi } from "vitest";
import { Places } from "./places";

const used = vi.hoisted(() => new Map<string, number>());
vi.mock("@/lib/thread", () => ({ threadTimeUsed: (account: string) => used.get(account) ?? 0 }));

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("places", () => {
  beforeEach(() => used.clear());

  it("give an account no more than it leaves free, but one while there is one", () => {
    const places = new Places(4);
    const taken = ["a", "a", "a", "b", "b", "c", "d"].map((account) => places.take(account));
    expect(taken).toEqual([true, true, false, true, false, true, false]);
    places.leave("a");
    expect(places.take("a")).toBe(false);
    expect(places.take("d")).toBe(true);
  });

  it("go to who holds fewest, then to who used the thread least, then to the first", async () => {
    const places = new Places(2);
    places.take("a");
    places.take("b");
    const got: string[] = [];
    for (const [i, account] of ["a", "busy", "c", "d"].entries()) {
      void places.wait({ account }).then(() => got.push(`${account}${i}`));
    }
    used.set("busy", 1500);
    places.leave("b");
    await settled();
    expect(got).toEqual(["c2"]);
    places.leave("c");
    await settled();
    places.leave("d");
    await settled();
    expect(got).toEqual(["c2", "d3", "busy1"]);
  });

  it("go to a quick search before a slow one", async () => {
    const places = new Places(1);
    places.take("a");
    const got: string[] = [];
    for (const [account, searchMs] of [
      ["slow", 300],
      ["quick", 30],
    ] as const) {
      void places.wait({ account, searchMs }).then(() => got.push(account));
    }
    places.leave("a");
    await settled();
    expect(got).toEqual(["quick"]);
  });

  it("do not go to who gave up", async () => {
    const places = new Places(1);
    places.take("a");
    const [first, second] = [{ account: "b" }, { account: "c" }];
    const got: string[] = [];
    void places.wait(first).then(() => got.push("b"));
    void places.wait(second).then(() => got.push("c"));
    places.giveUp(first);
    places.leave("a");
    await settled();
    expect(got).toEqual(["c"]);
  });
});
