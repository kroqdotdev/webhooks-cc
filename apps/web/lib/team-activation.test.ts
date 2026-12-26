import { describe, expect, test } from "vitest";

import {
  ACTIVATION_POLL_INTERVAL_MS,
  ACTIVATION_TIMEOUT_MS,
  hasActivationTimedOut,
} from "./team-activation";

describe("hasActivationTimedOut", () => {
  test("keeps polling inside the window", () => {
    expect(hasActivationTimedOut(1_000, 1_000)).toBe(false);
    expect(hasActivationTimedOut(1_000, 1_000 + ACTIVATION_POLL_INTERVAL_MS)).toBe(false);
    expect(hasActivationTimedOut(1_000, 1_000 + ACTIVATION_TIMEOUT_MS - 1)).toBe(false);
  });

  test("stops once the window has elapsed", () => {
    expect(hasActivationTimedOut(1_000, 1_000 + ACTIVATION_TIMEOUT_MS)).toBe(true);
    expect(hasActivationTimedOut(1_000, 1_000 + ACTIVATION_TIMEOUT_MS + 5_000)).toBe(true);
  });
});
