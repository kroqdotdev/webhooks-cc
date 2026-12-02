/**
 * The dashboard notice about the December 2026 change to the terms and the
 * privacy policy (how reports of abuse are handled). The DSA (Art. 14(2))
 * asks that users are told of significant changes to the terms, and the
 * transparency guidelines under the GDPR ask that a substantive change to a
 * privacy notice is brought to people's attention rather than only posted;
 * a notice where signed-in people work does both without mailing everyone.
 * Remove it, and this file, once it has expired.
 */
export const POLICY_NOTICE = {
  /** The localStorage key that remembers a dismissal. */
  id: "dash-policy-2026-12-02",
  /** Shown until this moment. */
  until: Date.parse("2027-01-01T00:00:00Z"),
  href: "/privacy#webhook-contents",
} as const;

/** Whether the notice is still shown at `now` (milliseconds since the epoch). */
export function policyNoticeActive(now: number = Date.now()): boolean {
  return now < POLICY_NOTICE.until;
}
