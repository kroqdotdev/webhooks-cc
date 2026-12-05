import { describe, expect, it } from "vitest";
import {
  ageLevel,
  cronGraceMinutes,
  cronHealth,
  shapeQueues,
  statusChecks,
  workersOff,
} from "./health";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

describe("ageLevel", () => {
  const rule = { warn: 5, bad: 30 };
  it("is ok with nothing due", () => expect(ageLevel(null, rule, NOW)).toBe("ok"));
  it("warns past the first threshold and is bad past the second", () => {
    expect(ageLevel(ago(4), rule, NOW)).toBe("ok");
    expect(ageLevel(ago(5), rule, NOW)).toBe("warn");
    expect(ageLevel(ago(29), rule, NOW)).toBe("warn");
    expect(ageLevel(ago(30), rule, NOW)).toBe("bad");
  });
});

describe("cronGraceMinutes", () => {
  it("allows three periods of the schedules pg_cron runs here", () => {
    expect(cronGraceMinutes("* * * * *")).toBe(5);
    expect(cronGraceMinutes("*/10 * * * *")).toBe(30);
    expect(cronGraceMinutes("41 * * * *")).toBe(180);
    expect(cronGraceMinutes("53 3 * * *")).toBe(26 * 60);
  });
  it("allows the longest gap and an hour for a list of hours", () => {
    expect(cronGraceMinutes("0 0,6,12,18 * * *")).toBe(7 * 60);
    expect(cronGraceMinutes("0 2,20 * * *")).toBe(19 * 60);
  });
  it("reads a list of hours in any order", () => {
    expect(cronGraceMinutes("0 12,0,6,18 * * *")).toBe(7 * 60);
    expect(cronGraceMinutes("0 20,2 * * *")).toBe(19 * 60);
  });
  it("does not guess at other shapes", () => {
    expect(cronGraceMinutes("0 3 * * 1")).toBeNull();
    expect(cronGraceMinutes("30 seconds")).toBeNull();
    expect(cronGraceMinutes("1-5 * * * *")).toBeNull();
  });
});

describe("cronHealth", () => {
  const base = {
    jobid: 7,
    jobname: "cleanup",
    schedule: "*/10 * * * *",
    active: true,
    last_start: ago(3),
    last_end: ago(3),
    last_status: "succeeded",
    last_message: "DELETE 0",
    runs_24h: 144,
    failures_24h: 0,
    last_failure_at: null,
    last_failure_message: null,
  };
  it("is ok when it runs on time", () => {
    expect(cronHealth(base, NOW)).toMatchObject({ level: "ok", note: null, runs24h: 144 });
  });
  it("is bad when the last run failed", () => {
    expect(cronHealth({ ...base, last_status: "failed" }, NOW).level).toBe("bad");
  });
  it("is bad when it has not run for three periods", () => {
    const health = cronHealth({ ...base, last_start: ago(31) }, NOW);
    expect(health.level).toBe("bad");
    expect(health.note).toBe("No run for 31 minutes.");
  });
  it("warns on failures earlier in the day", () => {
    const health = cronHealth({ ...base, failures_24h: 2 }, NOW);
    expect(health.level).toBe("warn");
    expect(health.note).toBe("2 failed runs in the last 24 hours.");
  });
  it("warns when a job has no run in the history kept, a daily one too", () => {
    expect(cronHealth({ ...base, last_start: null, last_status: null }, NOW).level).toBe("warn");
    expect(
      cronHealth({ ...base, schedule: "53 3 * * *", last_start: null, last_status: null }, NOW)
    ).toMatchObject({
      level: "warn",
      note: "No run in the 14 days of history kept (a new job shows this until its first run).",
    });
  });
  it("is bad for a daily job whose last run is days old", () => {
    expect(
      cronHealth({ ...base, schedule: "53 3 * * *", last_start: ago(5 * 1440) }, NOW).level
    ).toBe("bad");
  });
  it("says an overdue job whose last run never finished may be stuck", () => {
    const health = cronHealth(
      { ...base, schedule: "*/10 * * * *", last_start: ago(180), last_status: "running" },
      NOW
    );
    expect(health).toMatchObject({ level: "bad", note: "Running for 3 hours (it may be stuck)." });
  });
  it("says a paused job is paused, without alarm", () => {
    const health = cronHealth({ ...base, active: false, last_start: ago(9000) }, NOW);
    expect(health).toMatchObject({ level: "ok", note: null });
  });
});

describe("shapeQueues", () => {
  it("levels each queue by the age of its oldest due item", () => {
    const queues = shapeQueues(
      {
        forwarding: { waiting: 3, due: 2, retrying: 1, capped: false, oldestDueAt: ago(31) },
        parses: { waiting: 0, due: 0, retrying: 0, capped: false, oldestDueAt: null },
        storageDeletions: {
          waiting: 10000,
          due: 10000,
          retrying: 0,
          capped: true,
          oldestDueAt: ago(3 * 1440 + 100),
        },
      },
      NOW
    );
    expect(queues.map((q) => [q.key, q.level])).toEqual([
      ["forwarding", "bad"],
      ["parses", "ok"],
      ["storageDeletions", "bad"],
    ]);
    expect(queues[0].note).toBe("The oldest due item has waited 31 minutes.");
    expect(queues[2]).toMatchObject({
      capped: true,
      note: "The oldest due item has waited 3 days.",
    });
  });
  it("links to refunds held for a person, warning only once one waits for days", () => {
    const [fresh] = shapeQueues(
      { refundsHeld: { waiting: 2, capped: false, oldestAt: ago(60) } },
      NOW
    );
    expect(fresh).toMatchObject({
      key: "refundsHeld",
      level: "ok",
      note: "Waiting for a decision.",
      href: "/ops/refunds",
    });
    const [old] = shapeQueues(
      { refundsHeld: { waiting: 1, capped: false, oldestAt: ago(4 * 1440) } },
      NOW
    );
    expect(old).toMatchObject({
      level: "warn",
      note: "The oldest has waited 4 days for a decision.",
    });
  });
  it("warns on a failing overage send, and is bad once it has failed for an hour", () => {
    const failing = shapeQueues(
      { overage: { waiting: 4, stuck: 1, idle: 0, oldestClaimedAt: ago(10) } },
      NOW
    );
    expect(failing[0]).toMatchObject({ level: "warn", retrying: 1 });
    expect(failing[0].note).toBe(
      "1 account's overage has gone unconfirmed for 10 minutes. The send or its confirmation keeps failing (StatOSS has the error)."
    );
    const stopped = shapeQueues(
      { overage: { waiting: 4, stuck: 2, idle: 2, oldestClaimedAt: ago(61) } },
      NOW
    );
    expect(stopped[0].level).toBe("bad");
    expect(stopped[0].note).toBe(
      "2 accounts' overage has gone unconfirmed, the oldest for 61 minutes. 2 accounts have not been claimed by any reporter for over 5 minutes."
    );
    const orphan = shapeQueues({ overage: { waiting: 1, stuck: 0, noCustomer: 1 } }, NOW);
    expect(orphan[0]).toMatchObject({ level: "warn" });
    expect(orphan[0].note).toMatch(/no Polar customer/);
    expect(shapeQueues({ overage: { waiting: 4, stuck: 0 } }, NOW)[0]).toMatchObject({
      level: "ok",
      note: null,
    });
  });
});

describe("statusChecks", () => {
  it("says which checks are on and why the others are off, never an address", () => {
    const env = {
      STATUS_CANARY_SLUG: "canary",
      STATUS_HEARTBEAT_CAPTURE_URL: "https://heartbeat.example/secret-capture",
      STATUS_HEARTBEAT_MAIL_URL: "https://heartbeat.example/secret-mail",
      STATUS_HEARTBEAT_PARSING_URL: "https://heartbeat.example/secret-parse",
    };
    const checks = statusChecks(env);
    expect(checks.map((c) => [c.key, c.on])).toEqual([
      ["capture", true],
      ["mail", false],
      ["forwarding", false],
      ["parsing", true],
    ]);
    expect(checks[1].detail).toBe("Off: STATUS_CANARY_SMTP is not set.");
    const unparsed = statusChecks({
      STATUS_CANARY_SLUG: "canary",
      STATUS_HEARTBEAT_MAIL_URL: "https://heartbeat.example/secret-mail",
      STATUS_CANARY_SMTP: "not a target",
    });
    expect(unparsed[1]).toMatchObject({
      on: false,
      detail: "Off: STATUS_CANARY_SMTP is not a host or host:port.",
    });
    expect(JSON.stringify(checks)).not.toContain("heartbeat.example");
  });
  it("turns a worker's heartbeat off when the worker is off here, whatever its address", () => {
    const env = {
      STATUS_HEARTBEAT_FORWARDING_URL: "https://heartbeat.example/secret-forwarding",
      STATUS_HEARTBEAT_PARSING_URL: "https://heartbeat.example/secret-parse",
    };
    const checks = statusChecks(env, { forwarding: false, parse: false });
    expect(checks.find((c) => c.key === "forwarding")).toMatchObject({
      on: false,
      detail: "Off: the forwarding worker is off here (EMAIL_FORWARDING_WORKER).",
    });
    expect(checks.find((c) => c.key === "parsing")).toMatchObject({
      on: false,
      detail: "Off: the parse worker is off here (PARSE_WORKER).",
    });
  });
  it("names the slug first when it is missing", () => {
    expect(statusChecks({}).find((c) => c.key === "capture")?.detail).toBe(
      "Off: STATUS_CANARY_SLUG is not set."
    );
  });
});

describe("workersOff", () => {
  const allOn = {
    forwarding: true,
    parse: true,
    storage: true,
    refunds: true,
    overageRequests: true,
    overagePages: true,
  };
  it("names the setting a worker needs, and says so on a queue with items", () => {
    expect(workersOff(allOn)).toEqual({});
    expect(workersOff({ ...allOn, forwarding: false, parse: false })).toEqual({
      forwarding: "EMAIL_FORWARDING_WORKER is off",
      fileDrops: "EMAIL_FORWARDING_WORKER is off",
      parses: "PARSE_WORKER is off",
    });
    const off = workersOff({ ...allOn, storage: false, refunds: false });
    expect(off).toEqual({
      storageDeletions: "object storage is not configured",
      refunds: "POLAR_ACCESS_TOKEN is not set",
    });
    // Each overage resource has its own reporter: only the one with
    // overage waiting and no reporter is named.
    const [overage] = shapeQueues(
      { overage: { waiting: 2, requestsWaiting: 0, pagesWaiting: 2, stuck: 0 } },
      NOW,
      workersOff({ ...allOn, overageRequests: false, overagePages: false })
    );
    expect(overage.note).toBe(
      "Page overage is not reported on this server: the page block product ids are not set."
    );
    const [waiting] = shapeQueues(
      { storageDeletions: { waiting: 3, due: 3, retrying: 0, oldestDueAt: ago(2) } },
      NOW,
      off
    );
    expect(waiting.note).toBe(
      "Its worker is off on this server: object storage is not configured."
    );
    const [empty] = shapeQueues({ refunds: { waiting: 0, due: 0, retrying: 0 } }, NOW, off);
    expect(empty.note).toBeNull();
  });
});
