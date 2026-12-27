/** A team row's timestamp in ms; now when it is missing or unreadable. */
export function parseMillisOrNow(timestamp: string | null): number {
  if (!timestamp) return Date.now();
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : Date.now();
}
