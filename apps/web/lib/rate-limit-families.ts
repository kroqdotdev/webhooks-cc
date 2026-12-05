import type { RateLimitFamily } from "@/lib/supabase/database";

/**
 * The per-account limit families staff can scale for one account (migration
 * 00119's rate_limit_overrides_family check), with what each covers, for
 * the operations page. A route joins a family by counting its limit with
 * checkAccountRateLimit() from lib/rate-limit-overrides.ts.
 */
export const RATE_LIMIT_FAMILIES: readonly {
  family: RateLimitFamily;
  label: string;
  covers: string;
}[] = [
  {
    family: "endpoints",
    label: "Endpoints",
    covers:
      "Creating endpoints, favourites, destinations, layout previews and templates, email renders and test emails.",
  },
  {
    family: "search",
    label: "Search",
    covers: "Searching captured requests and counting matches.",
  },
  {
    family: "sharing",
    label: "Sharing",
    covers: "Share links, sharing requests, preview names and their passwords.",
  },
  {
    family: "teams",
    label: "Teams",
    covers:
      "Creating teams and sharing endpoints with a team. Sending and withdrawing invites is not scaled: they share one budget, and invites email people outside the account.",
  },
  {
    family: "domains",
    label: "Domains",
    covers: "Adding, changing and verifying inbound domains.",
  },
  {
    family: "ai",
    label: "AI assists",
    covers: "How quickly AI setup and repair can be asked. The 30-day allowance is not changed.",
  },
  {
    family: "mcp",
    label: "Hosted MCP",
    covers: "Calls to the hosted MCP server, counted per API key or agent token.",
  },
  { family: "support", label: "Support", covers: "Opening, answering and changing tickets." },
];

export function isRateLimitFamily(value: unknown): value is RateLimitFamily {
  return RATE_LIMIT_FAMILIES.some((entry) => entry.family === value);
}

/** The multipliers the operations page offers; the route takes any from 0.1 to 50. */
export const RATE_LIMIT_PRESETS: readonly { multiplier: number; label: string }[] = [
  { multiplier: 0.1, label: "A tenth (x0.1)" },
  { multiplier: 0.25, label: "A quarter (x0.25)" },
  { multiplier: 0.5, label: "Half (x0.5)" },
  { multiplier: 2, label: "Double (x2)" },
  { multiplier: 5, label: "Five times (x5)" },
  { multiplier: 10, label: "Ten times (x10)" },
];

export const MIN_MULTIPLIER = 0.1;
export const MAX_MULTIPLIER = 50;

/** "x2", "x0.25". */
export function formatMultiplier(multiplier: number): string {
  return `x${Number(multiplier.toFixed(2))}`;
}
