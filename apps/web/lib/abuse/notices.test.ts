import { describe, expect, it } from "vitest";
import { statementText, termBroken } from "./notices";

const base = {
  endpoint: "https://go.webhooks.cc/w/acme-hook",
  facts: "The endpoint received logins that a userscript copied from a game's sign-in page.",
  kind: "stolen_data" as const,
  source: "form" as const,
  decidedAt: new Date("2026-12-01T10:00:00Z"),
  origin: "https://webhooks.cc",
};

describe("statementText", () => {
  it("says what was done, when, why, under which rule, who decided and how to contest", () => {
    const { subject, text } = statementText({ ...base, action: "turned_off" });
    expect(subject).toBe("We turned off one of your endpoints");
    expect(text).toContain("We turned off your endpoint https://go.webhooks.cc/w/acme-hook.");
    expect(text).toContain("When: 2026-12-01");
    expect(text).toContain(`Why: ${base.facts}`);
    expect(text).toContain("other credentials without their permission");
    expect(text).toContain("https://webhooks.cc/terms");
    expect(text).toContain("Someone reported the endpoint to us.");
    expect(text).toContain("A person at webhooks.cc reviewed");
    expect(text).toContain("No automated system decided it.");
    expect(text).toContain("reply to this email");
    expect(text).toContain("Danish courts");
  });

  it("names the account-wide effects of a suspension and leaves billing to the owner", () => {
    const { subject, text } = statementText({ ...base, action: "suspended" });
    expect(subject).toBe("We suspended your webhooks.cc account");
    expect(text).toContain("You cannot sign in");
    expect(text).toContain("all of your endpoints are turned off");
    expect(text).toContain("Your subscription, if you have one, is not changed");
  });

  it("says when our own checks found it, and trims what staff wrote", () => {
    const { text } = statementText({
      ...base,
      action: "deleted",
      source: "flag",
      facts: `  ${base.facts}\n\n`,
    });
    expect(text).toContain("Our own checks pointed to the endpoint.");
    expect(text).toContain(`Why: ${base.facts}\n\n`);
    expect(text).toContain("We deleted your endpoint");
  });
});

describe("termBroken", () => {
  it("cites the credentials clause for stolen data, phishing and malware", () => {
    for (const kind of ["stolen_data", "phishing", "malware"] as const) {
      expect(termBroken(kind)).toContain("credentials");
    }
  });

  it("cites the general clause for everything else", () => {
    for (const kind of ["illegal", "spam", "privacy", "copyright", "other"] as const) {
      expect(termBroken(kind)).toContain("illegal activity");
    }
  });
});

describe("account statements", () => {
  it("gives a timeout's end and says access comes back on its own", () => {
    const { subject, text } = statementText({
      ...base,
      endpoint: undefined,
      action: "timed_out",
      source: "staff",
      kind: "limits",
      until: new Date("2026-12-08T09:30:00Z"),
    });
    expect(subject).toBe("We suspended your webhooks.cc account for a while");
    expect(text).toContain("until 2026-12-08 09:30 UTC");
    expect(text).toContain("work again on their own");
    expect(text).toContain("rate limits or getting around usage restrictions");
    expect(text).toContain("looked into how your account was used");
    expect(text).not.toContain("reviewed the report");
  });

  it("says a ban closes the account and refuses the address for a new one", () => {
    const { text } = statementText({ ...base, endpoint: undefined, action: "banned" });
    expect(text).toContain("for good");
    expect(text).toContain("can no longer be used for a new account");
    expect(text).toContain("Someone reported your account to us.");
  });

  it("says a deleting ban cancelled the subscription", () => {
    const { subject, text } = statementText({
      ...base,
      endpoint: undefined,
      action: "banned_deleted",
      source: "staff",
    });
    expect(subject).toBe("We closed and deleted your webhooks.cc account");
    expect(text).toContain("Any subscription it had was cancelled");
  });
});
