/** "Oct 14, 2026": dates in tables and lists. */
export function shortDate(value: string | number): string {
  return new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** "October 14, 2026": dates in sentences, such as when a period renews. */
export function longDate(value: string | number): string {
  return new Date(value).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

/** "Oct 14, 2026" in UTC: dates that must read the same on the server and in every browser. */
export function shortDateUtc(value: string | number): string {
  return new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** "October 14, 2026" in UTC: a day that ends at midnight UTC, such as when a complimentary plan ends. */
export function longDateUtc(value: string | number): string {
  return new Date(value).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** A stored time in epoch milliseconds; undefined when it is missing or not a date. */
export function parseMillis(timestamp: string | null): number | undefined {
  if (!timestamp) return undefined;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : undefined;
}
