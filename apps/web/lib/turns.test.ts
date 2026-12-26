import { describe, expect, it } from "vitest";
import { encodeInTurns, inTurns, joinInTurns, nextTurn, rest, writtenCells } from "./turns";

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
    function* steps() {
      for (let i = 0; i < 20; i++) {
        const until = performance.now() + 5;
        while (performance.now() < until);
        yield;
      }
      return "done";
    }
    expect(await inTurns(steps())).toBe("done");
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

describe("encodeInTurns", () => {
  it("joins pieces of any size", async () => {
    const pieces = ["", "æ🙂", "x".repeat(200_000), ...Array<string>(500).fill("é,"), "end"];
    const all = await joinInTurns(await encodeInTurns(pieces));
    expect(all.toString("utf8")).toBe(pieces.join(""));
    expect(await encodeInTurns([])).toEqual([]);
  });

  it("joins chunks of any size", async () => {
    const chunks = [Buffer.alloc(0), Buffer.alloc(3_000_001, "ab"), Buffer.from("end")];
    expect((await joinInTurns(chunks)).equals(Buffer.concat(chunks))).toBe(true);
    expect((await joinInTurns([])).byteLength).toBe(0);
  });
});

describe("writtenCells", () => {
  it("writes a value again only when its column changes", () => {
    const last: { value: string; written: string }[] = [];
    const written: string[] = [];
    const write = (value: string) => {
      written.push(value);
      return `<${value}>`;
    };
    const rows = [
      ["a", "1"],
      ["a", "2"],
      ["b", "2"],
    ];
    expect(rows.map((row) => [...writtenCells(row, last, write)])).toEqual([
      ["<a>", "<1>"],
      ["<a>", "<2>"],
      ["<b>", "<2>"],
    ]);
    expect(written).toEqual(["a", "1", "2", "b"]);
  });
});
