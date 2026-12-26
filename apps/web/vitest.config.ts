import { defineConfig } from "vitest/config";
import { existsSync } from "node:fs";
import path from "path";

// Load .env.local from the monorepo root (symlinked into apps/web)
const envFile = path.resolve(__dirname, ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

// Integration tests exercise encrypted signing-secret paths. Use a deterministic
// test-only key when local development env does not provide one.
process.env.SIGNING_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");

// The Realtime suite waits for single broadcast signals, and the local Realtime
// server drops signals above its rate limits. Every other suite's captures send
// signals too. The ops totals count every account's captures, which the other
// suites add and delete all the time. So these run after the rest, one at a time.
const ALONE_SUITES = [
  "tests/integration/supabase-realtime.test.ts",
  "tests/integration/ops-last-24h.test.ts",
];

// The forwarding suites run the worker in their own process and assert on
// what it claims, but the queue is one table: run side by side, one suite's
// worker sends the other's deliveries. They run after the rest, one at a time.
const FORWARDING_SUITES = [
  "tests/integration/destinations.test.ts",
  "tests/integration/email-fields.test.ts",
  "tests/integration/email-forwarding.test.ts",
  "tests/integration/http-forwarding.test.ts",
  "tests/integration/attachments-alerts.test.ts",
  "tests/integration/sheets.test.ts",
  "tests/integration/parsing.test.ts",
  "tests/integration/file-drops.test.ts",
];

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          exclude: [...ALONE_SUITES, ...FORWARDING_SUITES],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "forwarding",
          include: FORWARDING_SUITES,
          // Stops the run when another process's worker drains the same queue.
          globalSetup: ["tests/integration/forwarding-exclusive.ts"],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "alone",
          include: ALONE_SUITES,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
});
