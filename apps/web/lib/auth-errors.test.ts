import { AuthError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { describeLoginError, mapAuthError, signupRefusalLoginCode } from "./auth-errors";

describe("mapAuthError", () => {
  it.each([
    ["invalid_credentials", "Incorrect email or password"],
    ["user_not_found", "Incorrect email or password"],
    ["email_not_confirmed", "Confirm your email first. Check your inbox for the link."],
    ["user_already_exists", "An account with this email already exists. Sign in instead."],
    ["email_exists", "An account with this email already exists. Sign in instead."],
    ["weak_password", "Password must be at least 8 characters"],
    ["same_password", "Choose a password you haven't used before"],
    ["current_password_invalid", "Your current password is incorrect"],
    ["current_password_required", "Enter your current password"],
    ["email_address_invalid", "Enter a valid email address"],
    ["otp_expired", "That link has expired. Request a new one."],
    ["over_email_send_rate_limit", "Too many emails sent. Wait a minute and try again."],
    ["over_request_rate_limit", "Too many attempts. Wait a moment and try again."],
  ])("maps %s", (code, copy) => {
    expect(mapAuthError(new AuthError("raw gotrue message", 400, code))).toBe(copy);
  });

  it("never exposes backend text for unmapped or missing codes", () => {
    const generic = "Something went wrong. Please try again.";
    expect(
      mapAuthError(new AuthError("Database error saving new user", 500, "unexpected_failure"))
    ).toBe(generic);
    expect(mapAuthError(new AuthError("hook timeout details", 500, "hook_timeout"))).toBe(generic);
    expect(mapAuthError(new AuthError("no code at all", 400))).toBe(generic);
  });

  it("describes a network failure without exposing the error text", () => {
    expect(mapAuthError(new AuthRetryableFetchError("fetch failed", 0))).toBe(
      "Couldn't reach the sign-in service. Check your connection and try again."
    );
  });

  it("returns generic copy for plain errors and non-errors", () => {
    const generic = "Something went wrong. Please try again.";
    expect(mapAuthError(new Error("TypeError: internal detail"))).toBe(generic);
    expect(mapAuthError("nope")).toBe(generic);
    expect(mapAuthError(undefined)).toBe(generic);
  });
});

describe("describeLoginError", () => {
  it("returns null when there is nothing to show", () => {
    expect(describeLoginError(null)).toBeNull();
    expect(describeLoginError("")).toBeNull();
    expect(describeLoginError("   ")).toBeNull();
  });

  it("renders copy for the known codes", () => {
    expect(describeLoginError("auth_callback_error")).toBe("Sign in failed. Please try again.");
    expect(describeLoginError("link_invalid")).toBe(
      "That link is invalid or has expired. Sign in, or request a new link."
    );
    expect(describeLoginError("oauth_denied")).toMatch(/cancelled/);
    expect(describeLoginError("capture_domain_email")).toMatch(/mailhooks\.cc/);
    expect(describeLoginError("oauth_error")).toMatch(/provider returned an error/);
  });

  it("collapses unknown values and free text to the generic message", () => {
    expect(describeLoginError("Your account is locked, call +1 555 0100")).toBe(
      "Sign in failed. Please try again."
    );
    expect(describeLoginError("<img src=x onerror=alert(1)>")).toBe(
      "Sign in failed. Please try again."
    );
  });
});

const NETWORK =
  "New accounts cannot be created from this network. If you think this is a mistake, write to support@webhooks.cc.";
const BANNED =
  "This email address cannot be used for a new account. If you think this is a mistake, write to support@webhooks.cc.";
const CAPTURE =
  "Addresses at mailhooks.cc cannot be used for an account. Sign up with your own email address.";
const BLOCKED_DOMAIN =
  "Addresses at spam.example cannot be used for an account. Sign up with another email address.";

describe("sign-up hook refusals", () => {
  it("shows the hook's own messages on a 403, as they are", () => {
    for (const message of [NETWORK, BANNED, CAPTURE, BLOCKED_DOMAIN]) {
      expect(mapAuthError(new AuthError(message, 403, "unknown"))).toBe(message);
    }
  });

  it("never shows other 403 text, or the hook's text with another status", () => {
    const generic = "Something went wrong. Please try again.";
    expect(mapAuthError(new AuthError("internal detail", 403, "unknown"))).toBe(generic);
    expect(mapAuthError(new AuthError(NETWORK, 500, "unknown"))).toBe(generic);
    expect(
      mapAuthError(
        new AuthError(
          "Addresses at <b>x</b> cannot be used for an account. Sign up with another email address.",
          403,
          "unknown"
        )
      )
    ).toBe(generic);
  });

  it("names the refusal after an OAuth sign-in", () => {
    expect(signupRefusalLoginCode(NETWORK)).toBe("signup_network_blocked");
    expect(signupRefusalLoginCode(CAPTURE)).toBe("capture_domain_email");
    expect(signupRefusalLoginCode(BANNED)).toBe("signup_email_refused");
    expect(signupRefusalLoginCode(BLOCKED_DOMAIN)).toBe("signup_email_refused");
    expect(signupRefusalLoginCode(`Error: ${NETWORK} (hook)`)).toBe("signup_network_blocked");
    expect(signupRefusalLoginCode(`${BLOCKED_DOMAIN} `)).toBe("signup_email_refused");
    expect(signupRefusalLoginCode("access denied by the user")).toBeNull();
    expect(signupRefusalLoginCode(null)).toBeNull();
    expect(describeLoginError("signup_network_blocked")).toBe(NETWORK);
    expect(describeLoginError("signup_email_refused")).toMatch(/support@webhooks\.cc/);
  });
});
