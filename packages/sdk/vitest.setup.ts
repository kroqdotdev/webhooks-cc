import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";

// Tests never read or write the real agent credential file.
process.env.WHK_AGENT_FILE = join(mkdtempSync(join(tmpdir(), "whk-sdk-test-")), "agent.json");

// Tests put fakes on globalThis.fetch.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
