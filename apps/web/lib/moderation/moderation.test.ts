import { describe, expect, it } from "vitest";
import { banDurationUntil } from "@/lib/abuse/actions";
import { mismatchOf } from "./accounts";
import { isModerationCategory, reasonOf, statementAllowed } from "./categories";
import { accessRestoredText, accountDeletedText } from "./notices";
import { normalizeBlockedDomain } from "./signup";
import { noteBodyOf } from "./notes";
import { confirmsEmail } from "./deletion";

describe("categories", () => {
  it("take the report kinds and the two rules reports never name", () => {
    expect(isModerationCategory("phishing")).toBe(true);
    expect(isModerationCategory("limits")).toBe(true);
    expect(isModerationCategory("disruption")).toBe(true);
    expect(isModerationCategory("hacking")).toBe(false);
    expect(isModerationCategory(null)).toBe(false);
  });

  it("send no statement for child sexual abuse", () => {
    expect(statementAllowed("csam")).toBe(false);
    expect(statementAllowed("spam")).toBe(true);
  });

  it("want a reason staff wrote out", () => {
    expect(reasonOf("  short  ")).toBeNull();
    expect(reasonOf("  Long enough to decide on.  ")).toBe("Long enough to decide on.");
    expect(reasonOf("x".repeat(2001))).toBeNull();
    expect(reasonOf(42)).toBeNull();
  });
});

describe("normalizeBlockedDomain", () => {
  it("takes a domain however it was pasted", () => {
    expect(normalizeBlockedDomain("Example.COM")).toBe("example.com");
    expect(normalizeBlockedDomain("@spam.example")).toBe("spam.example");
    expect(normalizeBlockedDomain("someone@Mail.Spam.Example")).toBe("mail.spam.example");
    expect(normalizeBlockedDomain(".example.org.")).toBe("example.org");
  });

  it("refuses what is not a domain", () => {
    for (const value of [
      "localhost",
      "a b.com",
      "-x.com",
      "x-.com",
      "",
      "com",
      7,
      "*.example.com",
    ]) {
      expect(normalizeBlockedDomain(value)).toBeNull();
    }
  });
});

describe("mismatchOf", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  const later = "2026-12-10T12:00:00Z";
  const past = "2026-12-01T12:00:00Z";

  it("finds a GoTrue ban without a suspension", () => {
    expect(mismatchOf(null, null, later, now)).toBe("banned_not_suspended");
    expect(mismatchOf(null, null, past, now)).toBeNull();
  });

  it("finds a suspension GoTrue lets sign in", () => {
    expect(mismatchOf(past, null, null, now)).toBe("suspended_not_banned");
    expect(mismatchOf(past, later, past, now)).toBe("suspended_not_banned");
    expect(mismatchOf(past, null, "2126-11-10T12:00:00Z", now)).toBeNull();
  });

  it("finds a GoTrue ban that ends at another time than the suspension", () => {
    // Suspended until lifted, but GoTrue lets go in six days.
    expect(mismatchOf(past, null, later, now)).toBe("ban_end_differs");
    // A timeout and a ban a clock apart agree; an hour apart they do not.
    expect(mismatchOf(past, later, "2026-12-10T12:01:00Z", now)).toBeNull();
    expect(mismatchOf(past, later, "2026-12-10T13:00:00Z", now)).toBe("ban_end_differs");
    expect(mismatchOf(past, later, "2126-11-10T12:00:00Z", now)).toBe("ban_end_differs");
  });

  it("allows a timeout ending within two minutes, which the cron job is about to end", () => {
    expect(mismatchOf(past, "2026-12-04T12:01:00Z", null, now)).toBeNull();
  });
});

describe("banDurationUntil", () => {
  it("rounds up to whole seconds, at least one", () => {
    const now = 1_000_000;
    expect(banDurationUntil(new Date(now + 86_400_000), now)).toBe("86400s");
    expect(banDurationUntil(new Date(now + 1_500), now)).toBe("2s");
    expect(banDurationUntil(new Date(now - 5_000), now)).toBe("1s");
  });
});

describe("notices", () => {
  it("say access is back, and how it ended", () => {
    const timeout = accessRestoredText({ ended: "timeout", origin: "https://webhooks.cc" });
    expect(timeout.subject).toBe("Your webhooks.cc account works again");
    expect(timeout.text).toContain("has ended");
    expect(timeout.text).toContain("https://webhooks.cc/login");
    const lifted = accessRestoredText({ ended: "lifted", origin: "https://webhooks.cc" });
    expect(lifted.text).toContain("We lifted");
    const unbanned = accessRestoredText({ ended: "unbanned", origin: "https://webhooks.cc" });
    expect(unbanned.text).toContain("lifted the ban on its email address");
    for (const text of [timeout.text, lifted.text, unbanned.text])
      expect(text).not.toMatch(/\u2014/);
  });

  it("say what an account deletion removed", () => {
    const deleted = accountDeletedText({ origin: "https://webhooks.cc" });
    expect(deleted.subject).toBe("We deleted your webhooks.cc account");
    expect(deleted.text).toContain("https://webhooks.cc/privacy");
    expect(deleted.text).not.toMatch(/\u2014/);
  });
});

describe("notes and deletion input", () => {
  it("keeps note bodies within bounds", () => {
    expect(noteBodyOf("  ")).toBeNull();
    expect(noteBodyOf(" A note. ")).toBe("A note.");
    expect(noteBodyOf("x".repeat(4001))).toBeNull();
  });

  it("matches the typed address without regard to case or spaces", () => {
    expect(confirmsEmail(" Owner@Example.com ", "owner@example.com")).toBe(true);
    expect(confirmsEmail("other@example.com", "owner@example.com")).toBe(false);
    expect(confirmsEmail(undefined, "owner@example.com")).toBe(false);
  });
});
