import { afterEach, beforeEach, expect, it, vi } from "vitest";

const reportError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", () => ({ reportError }));

import { startLoop } from "./background-loop";

beforeEach(() => {
  vi.useFakeTimers();
  reportError.mockClear();
});
afterEach(() => vi.useRealTimers());

it("runs at once, then on every interval, once per name", async () => {
  const pass = vi.fn(async () => {});
  startLoop("test-start", 1000, pass);
  startLoop("test-start", 1000, pass);
  expect(pass).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(pass).toHaveBeenCalledTimes(3);
});

it("waits for the first delay when one is given", async () => {
  const pass = vi.fn(async () => {});
  startLoop("test-delay", 1000, pass, { firstAfterMs: 300 });
  await vi.advanceTimersByTimeAsync(299);
  expect(pass).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(pass).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(700);
  expect(pass).toHaveBeenCalledTimes(2);
});

it("skips the ticks a slow pass is still running for", async () => {
  let finish = () => {};
  const pass = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  startLoop("test-slow", 1000, pass);
  await vi.advanceTimersByTimeAsync(3500);
  expect(pass).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(500);
  expect(pass).toHaveBeenCalledTimes(2);
});

it("reports a failed pass and goes on", async () => {
  const failure = new Error("no database");
  const pass = vi.fn(async () => {}).mockRejectedValueOnce(failure);
  startLoop("test-failing", 1000, pass);
  await vi.advanceTimersByTimeAsync(1000);
  expect(reportError).toHaveBeenCalledExactlyOnceWith("[test-failing] pass failed", failure);
  expect(pass).toHaveBeenCalledTimes(2);
});
