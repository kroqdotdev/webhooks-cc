import { REPORT_KINDS, isReportKind, type ReportKind } from "@/lib/tunnels/report-kinds";

/*
 * What staff moderate an account or an endpoint for (migration 00116): the
 * kinds a report can have, plus two rules of the terms that reports never
 * name. The category picks the rule a statement of reasons cites, and child
 * sexual abuse sends no statement. Shared by the operations center (a client
 * component) and the server.
 */

export const MODERATION_CATEGORIES = {
  stolen_data: REPORT_KINDS.stolen_data.label,
  phishing: REPORT_KINDS.phishing.label,
  malware: REPORT_KINDS.malware.label,
  spam: REPORT_KINDS.spam.label,
  illegal: REPORT_KINDS.illegal.label,
  csam: REPORT_KINDS.csam.label,
  copyright: REPORT_KINDS.copyright.label,
  privacy: REPORT_KINDS.privacy.label,
  limits: "Getting around limits",
  disruption: "Disrupting the service",
  other: "Something else",
} as const;

export type ModerationCategory = ReportKind | "limits" | "disruption";

export function isModerationCategory(value: unknown): value is ModerationCategory {
  return (
    typeof value === "string" &&
    (value === "limits" || value === "disruption" || isReportKind(value))
  );
}

/** Whether a statement of reasons may go to the owner for this category. */
export function statementAllowed(category: ModerationCategory): boolean {
  return category !== "csam";
}

/** Reasons staff write: shorter ones say too little to decide or contest on. */
export const REASON_MIN = 10;
export const REASON_MAX = 2000;
export const REASON_NEEDED = `Write the reason, ${REASON_MIN} to ${REASON_MAX.toLocaleString("en-US")} characters, in your own words.`;

/** A reason as staff wrote it, trimmed, or null when it is too short or long. */
export function reasonOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX ? trimmed : null;
}
