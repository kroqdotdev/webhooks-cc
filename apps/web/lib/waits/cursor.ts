/**
 * Where a held request list (`wait=` on GET /api/endpoints/{slug}/requests)
 * stands: what its caller has been given. It travels with the caller, in the
 * `X-Wait-Cursor` header and back in `cursor=`, so nothing is kept here
 * between calls: a deploy, a cut connection or another process loses nothing,
 * and an answer that never arrived is given again, because the caller still
 * holds the cursor from before it.
 *
 * The receiver stamps received_at before the capture commits, so a capture
 * can show up behind a newer one. The cursor therefore is not a position but
 * a start (`from`, kept OVERLAP_MS behind the newest capture given) and the
 * captures from there on that were given, by the first 48 bits of their ids.
 * Past MAX_SEEN of them the start moves up instead, which keeps the cursor
 * under 4 KB (some proxies refuse longer addresses) and still looks back
 * further than the 100 newest requests a polling client reads. Captures are
 * ordered by time and then id, so the start can also stand among many that
 * share one time (`after`).
 */

/** How far behind the newest capture given a wait keeps looking. */
export const OVERLAP_MS = 30_000;
export const MAX_SEEN = 480;
const ID_HEX = 12;
/** The year 2255: past it, microseconds are no safe integer. */
const LATEST_MS = 9e12;

export interface WaitCursor {
  /** Epoch microseconds, as Postgres keeps received_at. */
  from: number;
  /** Only captures at `from` itself: those up to this id are behind the start. */
  after?: string;
  /** Id prefixes given, from the start on. */
  seen: ReadonlySet<string>;
  /** When requests were last given (epoch ms), and how long after it the next answer waits. */
  answeredAt: number;
  gapMs: number;
}

/** One capture as a look lists it. */
export interface Arrival {
  id: string;
  /** received_at, in epoch microseconds. */
  at: number;
  /** Bytes of its body, and at most of a local app's answer to it: its share of an answer. */
  size: number;
  /** The same for a call with `bodies=false`: an email's text still goes with its fields. */
  sizeWithoutBody: number;
  /** Written right after the capture and not there yet: the signature's verdict, an email's parse. */
  awaiting?: "signature" | "parse";
}

export function idPrefix(id: string): string {
  return id.replaceAll("-", "").slice(0, ID_HEX).toLowerCase();
}

/** A Postgres timestamp in epoch microseconds; Date alone keeps only milliseconds. */
export function toMicros(timestamp: string): number {
  const digits = /\.(\d+)/.exec(timestamp)?.[1] ?? "";
  return Date.parse(timestamp) * 1000 + Number(digits.padEnd(6, "0").slice(3, 6));
}

export function fromMicros(micros: number): string {
  const ms = Math.floor(micros / 1000);
  const rest = String(micros - ms * 1000).padStart(3, "0");
  return new Date(ms).toISOString().replace("Z", `${rest}Z`);
}

export function startCursor(sinceMs: number): WaitCursor {
  return {
    from: Math.floor(Math.min(sinceMs, LATEST_MS) * 1000),
    seen: new Set(),
    answeredAt: 0,
    gapMs: 0,
  };
}

/**
 * The cursor after giving `given`, out of `listed`: what a look found from
 * the start on, oldest first, given before or not. `more`: the look ended
 * before the newest capture.
 */
export function advance(
  cursor: WaitCursor,
  listed: readonly Pick<Arrival, "id" | "at">[],
  given: readonly Pick<Arrival, "id">[],
  more: boolean
): Pick<WaitCursor, "from" | "after" | "seen"> {
  const now = new Set(given.map((arrival) => idPrefix(arrival.id)));
  const ahead = new Set(more ? cursor.seen : []);
  let newest = 0;
  let firstLeft = listed.length;
  const seen: { id: string; at: number; index: number }[] = [];
  listed.forEach((arrival, index) => {
    const prefix = idPrefix(arrival.id);
    ahead.delete(prefix);
    if (now.has(prefix) || cursor.seen.has(prefix)) {
      seen.push({ id: arrival.id, at: arrival.at, index });
      newest = Math.max(newest, arrival.at);
    } else {
      firstLeft = Math.min(firstLeft, index);
    }
  });
  // Never past a capture that has not been given yet.
  const oldestLeft = listed[firstLeft]?.at ?? Number.POSITIVE_INFINITY;
  const moved = Math.min(newest - OVERLAP_MS * 1000, oldestLeft);
  let { from, after } = cursor;
  if (moved > from) [from, after] = [moved, undefined];
  let kept = seen.filter((arrival) => arrival.at >= from);
  // Those given earlier that this look did not reach (`ahead`) stay.
  const behind = kept.findIndex((arrival) => arrival.index > firstLeft);
  const cut = Math.min(kept.length + ahead.size - MAX_SEEN, behind < 0 ? kept.length : behind);
  if (cut > 0) {
    const last = kept[cut - 1];
    from = Math.min(kept[cut]?.at ?? last.at, oldestLeft);
    after = last.at === from ? last.id : undefined;
    kept = kept.slice(cut);
  }
  return {
    from,
    after,
    seen: new Set([...kept.map((arrival) => idPrefix(arrival.id)), ...ahead]),
  };
}

const packIds = (hex: string) => Buffer.from(hex, "hex").toString("base64url");

export function encodeWaitCursor(cursor: WaitCursor): string {
  const after = cursor.after ? packIds(cursor.after.replaceAll("-", "")) : "";
  return `1.${cursor.from.toString(36)}.${after}.${cursor.answeredAt.toString(36)}.${cursor.gapMs}.${packIds([...cursor.seen].join(""))}`;
}

const CURSOR =
  /^1\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{22})?\.([0-9a-z]{1,9})\.(\d{1,4})\.([A-Za-z0-9_-]{0,16000})$/;

/**
 * Null for anything this version did not write. The caller's `since` then
 * says where to start and repeats are the caller's to skip by id, which is
 * what a cursor from another version should cost, rather than an error.
 */
export function decodeWaitCursor(value: string | null): WaitCursor | null {
  const match = value === null ? null : CURSOR.exec(value);
  if (!match) return null;
  const from = Number.parseInt(match[1], 36);
  if (from > LATEST_MS * 1000) return null;
  const id = match[2] && Buffer.from(match[2], "base64url").toString("hex");
  const hex = Buffer.from(match[5], "base64url").toString("hex");
  const seen = new Set<string>();
  for (let i = 0; i + ID_HEX <= hex.length; i += ID_HEX) seen.add(hex.slice(i, i + ID_HEX));
  return {
    from,
    after: id && id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
    seen,
    answeredAt: Number.parseInt(match[3], 36),
    gapMs: Math.min(Number(match[4]), 1000),
  };
}
