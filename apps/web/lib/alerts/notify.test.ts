import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertRow } from "@/lib/supabase/alerts";
import { checkEndpointAlerts } from "./checker";
import {
  alertDestinationFormat,
  alertEmail,
  alertFixPrompt,
  describeAlert,
  notifyAlerts,
} from "./notify";

const sendEmail = vi.hoisted(() => vi.fn());
const sendForward = vi.hoisted(() => vi.fn());
/** One alert row, and the endpoint's two chat destinations. */
const db = vi.hoisted(() => ({
  event: {} as Record<string, unknown>,
  failUpdates: false,
  emails: 0,
  email: true,
  destinations: [] as string[],
}));

vi.mock("@/lib/email/mailer", () => ({ sendEmail }));
vi.mock("@/lib/forwarding/config", () => ({ sendOptions: () => ({}) }));
vi.mock("@/lib/supabase/home-site", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supabase/home-site")>()),
  homeOrigin: () => "https://webhooks.cc",
}));
vi.mock("@/lib/forwarding/send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/forwarding/send")>()),
  sendForward,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    // As claim_alert_notices() picks them.
    rpc: async () => {
      const { event } = db;
      const due =
        !event.notified_open_at || (event.resolved_at !== null && !event.notified_resolve_at);
      return {
        data: due && (event.notify_attempts as number) < 5 ? [{ ...event }] : [],
        error: null,
      };
    },
    from: (table: string) => {
      const row = {
        endpoints: {
          id: "e",
          slug: "demo",
          name: "Orders",
          user_id: "u",
          email_fields: [],
          layouts: [],
          last_email_at: new Date().toISOString(),
        },
        users: { email: "owner@example.com", home_site: "webhooks" },
        endpoint_alerts: { notify_email: db.email, notify_destination_ids: db.destinations },
        endpoint_destinations: { url: "https://good.example", format: "chat", enabled: true },
      }[table];
      const email = { id: "r", kind: "email", email: null, headers: {}, received_at: "2026-10-30" };
      const rows = table === "requests" ? Array(db.emails).fill(email) : [];
      let id = "";
      let kind = db.event.kind;
      let changes = {};
      const query = {
        select: () => query,
        in: () => query,
        is: () => query,
        gt: () => query,
        order: () => query,
        limit: () => query,
        update: (values: object) => ((changes = values), query),
        eq: (column: string, value: string) => {
          if (column === "id") id = value;
          if (column === "kind" && table === "alert_events") kind = value;
          return query;
        },
        maybeSingle: async () => ({
          data: id === "bad" ? { ...row, url: "https://bad.example" } : id === "gone" ? null : row,
          error: null,
        }),
        then: (done: (result: unknown) => void) => {
          if (table === "alert_events" && kind === db.event.kind && !db.failUpdates)
            Object.assign(db.event, changes);
          done({ data: rows, error: db.failUpdates ? new Error("no answer") : null });
        },
      };
      return query;
    },
  }),
}));

describe("notices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(db, { failUpdates: false, email: true, destinations: ["good", "bad"] });
    db.event = {
      id: "alert",
      endpoint_id: "e",
      kind: "silence",
      subject: null,
      opened_at: "2026-10-29",
      resolved_at: null,
      details: {},
      notified_open_at: null,
      notified_resolve_at: null,
      notify_attempts: 0,
    };
    sendForward.mockImplementation(async ({ url }: { url: string }) => ({
      status: url.includes("bad") ? 500 : 200,
      error: null,
    }));
  });

  const passes = async (count: number) => {
    for (let i = 0; i < count; i++) await notifyAlerts();
  };
  const posts = (host: string) =>
    sendForward.mock.calls.filter(([outgoing]) => outgoing.url.includes(host)).length;

  it("tries only the destination that failed again, and still tells when the alert resolves", async () => {
    await passes(8);
    expect([sendEmail.mock.calls.length, posts("good"), posts("bad")]).toEqual([1, 1, 5]);
    db.event.resolved_at = "2026-10-30";
    await passes(8);
    expect([sendEmail.mock.calls.length, posts("good"), posts("bad")]).toEqual([2, 2, 10]);
  });

  it("does not send again when a notice went out but could not be recorded", async () => {
    sendForward.mockResolvedValue({ status: 200, error: null });
    db.failUpdates = true;
    await expect(notifyAlerts()).rejects.toThrow("no answer");
    db.failUpdates = false;
    await passes(2);
    expect([sendEmail.mock.calls.length, posts("good"), posts("bad")]).toEqual([1, 1, 1]);
  });

  it("tells of the end when the opening had reached someone, and nobody when it had not", async () => {
    await passes(1);
    db.event.resolved_at = "2026-10-30";
    await passes(8);
    expect(sendEmail.mock.calls.map(([email]) => email.subject.split(":")[0])).toEqual([
      "Alert",
      "Resolved",
    ]);
    vi.clearAllMocks();
    Object.assign(db.event, { id: "other", notified_open_at: null, notified_resolve_at: null });
    await passes(2);
    expect([sendEmail, sendForward].map((send) => send.mock.calls.length)).toEqual([0, 0]);
  });

  it("tells of the end after a restart when the opening had been tried", async () => {
    Object.assign(db.event, { id: "restarted", resolved_at: "2026-10-30", notify_attempts: 1 });
    await passes(2);
    expect(sendEmail.mock.calls.map(([email]) => email.subject.split(":")[0])).toEqual([
      "Resolved",
    ]);
  });

  it("does not count a destination that is gone as told", async () => {
    Object.assign(db, { email: false, destinations: ["gone", "bad"] });
    db.event.id = "unheard";
    await passes(1);
    db.event.resolved_at = "2026-10-30";
    await passes(2);
    expect(posts("bad")).toBe(1);
  });

  it.each([
    ["fields", 0, 24],
    ["fields", 1, 24],
    ["silence", 0, null],
  ])("ends a %s alert quietly when nothing is left to check (new emails: %i)", async (...row) => {
    const [kind, emails, silence_hours] = row;
    db.emails = emails;
    Object.assign(db.event, { kind, notified_open_at: "2026-10-29" });
    await checkEndpointAlerts({
      endpoint_id: "e",
      created_at: "2026-10-01",
      field_failures: 3,
      silence_hours,
    } as AlertRow);
    expect(db.event.resolved_at).not.toBeNull();
    await passes(2);
    expect([sendEmail, sendForward].map((send) => send.mock.calls.length)).toEqual([0, 0]);
  });
});

describe("alert wording", () => {
  it("names the missing fields and what to do", () => {
    const { summary, lines } = describeAlert(
      {
        kind: "fields",
        subject: null,
        resolved_at: null,
        details: { missing: ["order"], streak: 3 },
      },
      "Orders",
      null
    );
    expect(summary).toBe("Orders: order stopped matching");
    expect(lines[0]).toBe("3 emails in a row missed order.");
    expect(lines.join(" ")).toContain("replay");
  });

  it("says when no layout matched", () => {
    const { summary, lines } = describeAlert(
      {
        kind: "fields",
        subject: null,
        resolved_at: null,
        details: { missing: ["(no layout matched)"], streak: 2 },
      },
      "Orders",
      null
    );
    expect(summary).toBe("Orders: no layout matched");
    expect(lines[0]).toBe("2 emails in a row matched no layout.");
  });

  it("words silence and destination alerts, open and resolved", () => {
    expect(
      describeAlert(
        { kind: "silence", subject: null, resolved_at: null, details: { hours: 1 } },
        "E",
        null
      ).summary
    ).toBe("E: no email for 1 hour");
    expect(
      describeAlert(
        {
          kind: "destination",
          subject: "d",
          resolved_at: null,
          details: { failed: 2, lastError: "500" },
        },
        "E",
        "ERP"
      ).lines
    ).toContain("Last error: 500");
    expect(
      describeAlert(
        { kind: "destination", subject: "d", resolved_at: "2026-10-29", details: {} },
        "E",
        "ERP"
      ).summary
    ).toBe("E: ERP is receiving deliveries again");
  });
});

describe("failed-delivery alert email", () => {
  const event = {
    kind: "destination",
    subject: "dest-1",
    resolved_at: null,
    details: {
      failed: 3,
      lastError: "HTTP 500 from acme-orders.example.com",
      lastFailedAt: "2026-11-14T10:00:00Z",
      lastDeliveryId: "6f1c2a4e-8b3d-4c5e-9f00-1a2b3c4d5e6f",
      lastRequestId: "0d9e8f7a-6b5c-4d3e-8f21-a0b1c2d3e4f5",
      lastStatus: 500,
    },
  } as const;
  const { summary, lines } = describeAlert(event, "Orders", "ERP");
  const link = "https://webhooks.cc/dashboard?endpoint=acme-orders";

  it("has no T3 Code link without an agent repository", () => {
    const fix = alertFixPrompt(event, null, "json");
    expect(fix).toBeNull();
    const email = alertEmail(event, summary, lines, link, fix);
    expect(email.subject).toBe("Alert: Orders: deliveries to ERP are failing");
    expect(email.text).not.toContain("t3.codes");
    expect(email.text).not.toContain("coding agent");
  });

  it("links to T3 Code with the prompt when the endpoint names its repository", () => {
    const fix = alertFixPrompt(event, "acme/api", "as_received");
    expect(fix).not.toBeNull();
    const email = alertEmail(event, summary, lines, link, fix);
    expect(email.text).toContain(
      "Hand it to a coding agent in T3 Code, in acme/api: <https://app.t3.codes/new?prompt="
    );
    expect(email.text).toContain("&repo=acme/api>");
    expect(email.text).toContain(
      "A webhooks.cc delivery failed with status 500. Using the webhooks.cc MCP server or `whk`, read delivery 6f1c2a4e-8b3d-4c5e-9f00-1a2b3c4d5e6f of request 0d9e8f7a-6b5c-4d3e-8f21-a0b1c2d3e4f5"
    );
    // The link carries ids and the status only, never the slug, host or error.
    const t3 = email.text.split("\n").find((line) => line.includes("app.t3.codes"))!;
    expect(t3).not.toContain("acme-orders");
    expect(t3).not.toContain("example.com");
    expect(t3).not.toContain("ERP");
    expect(email.text.endsWith("Change them in its settings.\n")).toBe(true);
  });

  it("leaves the link off resolved alerts, other kinds, chat, Sheets, drops and deleted requests", () => {
    expect(alertFixPrompt({ ...event, resolved_at: "2026-11-14" }, "acme/api", "json")).toBeNull();
    expect(alertFixPrompt({ ...event, kind: "silence" }, "acme/api", "json")).toBeNull();
    for (const format of ["chat", "sheets", "file_drop"]) {
      expect(alertFixPrompt(event, "acme/api", format)).toBeNull();
    }
    // An automatic format (stored null) is chat for a Slack or Discord URL.
    for (const url of [
      "https://hooks.slack.com/services/T/B/X",
      "https://discord.com/api/webhooks/123/abc",
    ]) {
      expect(alertFixPrompt(event, "acme/api", alertDestinationFormat(null, url))).toBeNull();
    }
    expect(
      alertFixPrompt(
        event,
        "acme/api",
        alertDestinationFormat(null, "https://api.acme.example/hooks")
      )
    ).not.toBeNull();
    expect(alertDestinationFormat("json", "https://hooks.slack.com/services/T/B/X")).toBe("json");
    // Requests deleted once delivered take their deliveries with them minutes
    // after the failure, so the prompt's ids would name nothing.
    expect(alertFixPrompt(event, "acme/api", "json", true)).toBeNull();
    expect(alertFixPrompt(event, "acme/api", "json", false)).not.toBeNull();
    // An alert opened before the ids were recorded has nothing to name.
    expect(
      alertFixPrompt({ ...event, details: { failed: 1, lastError: "x" } }, "acme/api", "json")
    ).toBeNull();
  });
});
