/**
 * How often a free tool may post to a webhook from one browser. The testers
 * exist to check a URL and try a message, not to post in bulk: a few sessions
 * sent 30 to 170 messages each to one channel, which is how a stolen webhook
 * URL gets flooded, and a page that does that for anyone is one a provider or
 * a search engine flags. A person testing never meets these limits.
 *
 * The limit is kept per tool in localStorage, so neither a reload nor a new
 * tab resets it, and in memory as well, so a browser that keeps no storage
 * is held too; a provider's own "slow down" (Discord's 429 with retry_after,
 * Slack's Retry-After) holds the button for as long as the provider asks.
 * It runs in the browser like the tools themselves; nothing is sent to us.
 */

export interface SendRule {
  /** At most `max` sends in any `windowMs`. */
  max: number;
  windowMs: number;
}

/** A burst of tries, then a few dozen in a quarter of an hour. */
export const DEFAULT_SEND_RULES: readonly SendRule[] = [
  { max: 5, windowMs: 10_000 },
  { max: 10, windowMs: 60_000 },
  { max: 30, windowMs: 15 * 60_000 },
];

export interface SendLimitState {
  /** When each recent send started, in ms. */
  sent: number[];
  /** A provider's own hold, in ms since the epoch; 0 for none. */
  heldUntil: number;
}

/** How long to wait before the next send, in ms; 0 when it may go now. */
export function waitBeforeSend(
  state: SendLimitState,
  now: number,
  rules: readonly SendRule[] = DEFAULT_SEND_RULES
): number {
  let wait = Math.max(0, state.heldUntil - now);
  for (const rule of rules) {
    const recent = state.sent.filter((at) => now - at < rule.windowMs).sort((a, b) => a - b);
    if (recent.length >= rule.max) {
      // The send that falls out of the window first frees a slot.
      const oldest = recent[recent.length - rule.max];
      wait = Math.max(wait, oldest + rule.windowMs - now);
    }
  }
  return wait;
}

/** The state after a send at `now`, keeping only what the rules still look at. */
export function recordSend(
  state: SendLimitState,
  now: number,
  rules: readonly SendRule[] = DEFAULT_SEND_RULES
): SendLimitState {
  const longest = Math.max(...rules.map((rule) => rule.windowMs));
  return {
    sent: [...state.sent.filter((at) => now - at < longest), now],
    heldUntil: state.heldUntil,
  };
}

/** The state with a provider's hold of `ms` from `now` (never shortening one). */
export function holdFor(state: SendLimitState, now: number, ms: number): SendLimitState {
  // A provider asking for more than a day is read as a day: the page is not
  // the place to keep someone out for longer.
  const capped = Math.min(Math.max(0, ms), 24 * 60 * 60_000);
  return { ...state, heldUntil: Math.max(state.heldUntil, now + capped) };
}

const EMPTY: SendLimitState = { sent: [], heldUntil: 0 };

function storageKey(tool: string): string {
  return `webhooks_tool_sends:${tool}`;
}

/** The state as last saved in this page, for a browser whose storage is off. */
const memory = new Map<string, SendLimitState>();

function parseState(raw: string | null): SendLimitState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SendLimitState>;
    const sent = Array.isArray(parsed.sent)
      ? parsed.sent.filter((at): at is number => typeof at === "number" && Number.isFinite(at))
      : [];
    const heldUntil =
      typeof parsed.heldUntil === "number" && Number.isFinite(parsed.heldUntil)
        ? parsed.heldUntil
        : 0;
    return { sent: sent.slice(-100), heldUntil };
  } catch {
    return null;
  }
}

/** Both states in one: every send either knows of, and the later hold. */
function merge(a: SendLimitState, b: SendLimitState): SendLimitState {
  return {
    sent: [...new Set([...a.sent, ...b.sent])].sort((x, y) => x - y).slice(-100),
    heldUntil: Math.max(a.heldUntil, b.heldUntil),
  };
}

/**
 * The tool's state: what this browser's tabs saved in localStorage, joined
 * with what this page remembers, so clearing or blocking storage does not
 * lift the limit for the page that is open.
 */
export function loadSendLimit(tool: string): SendLimitState {
  const inMemory = memory.get(tool) ?? EMPTY;
  let stored: SendLimitState | null = null;
  try {
    stored = parseState(window.localStorage.getItem(storageKey(tool)));
  } catch {
    // Storage off (a private window, blocked site data): memory alone holds the limit.
  }
  return stored ? merge(stored, inMemory) : inMemory;
}

export function saveSendLimit(tool: string, state: SendLimitState): void {
  memory.set(tool, state);
  try {
    window.localStorage.setItem(storageKey(tool), JSON.stringify(state));
  } catch {
    // Storage off: the limit still holds in memory for this page.
  }
}

/** "12 seconds", "3 minutes": the wait in words for the page. */
export function describeWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 90) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hours`;
}
