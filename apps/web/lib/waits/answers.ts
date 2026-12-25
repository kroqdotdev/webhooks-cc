import { ByteBudget, type Reservation } from "@/lib/waits/budget";

/**
 * The bodies of held request lists' answers: read and encoded once for all
 * who are given the same captures, sent in pieces as each client reads, and
 * counted against a budget (budget.ts) until the last of them is done.
 */

/**
 * The most an answer that follows a cursor carries, by the sizes of what
 * is read for it, though always at least one request. The rest comes with the next
 * call, which is answered at once.
 */
export const ANSWER_BYTES = 4 * 1024 * 1024;
/** What a request takes beside its body: headers, an email's fields. */
const REQUEST_BYTES = 4 * 1024;
/**
 * An answer being made exists several times over: as the database's reply,
 * as text, as objects, as JSON and as bytes.
 */
const MAKING = 8;

const MB = 1024 * 1024;
/** Small answers have room of their own, so that large ones never hold them up. */
const SMALL_BYTES = 4 * MB;
const small = new ByteBudget(32 * MB, 16 * MB);
const large = new ByteBudget(128 * MB, 64 * MB);

/** An answer is made again for whoever asks later than this: a verdict may have come since. */
const SHARE_MS = 1_000;
const PIECE_BYTES = 64 * 1024;
/** A client that takes no piece for this long is cut off. It still has its cursor. */
const STALLED_MS = 15_000;
/** So is one slower than this over the whole answer, after a first while. */
const SLOW_GRACE_MS = 30_000;
const SLOWEST_BYTES_PER_MS = 16;

/** How many requests of these sizes, in order, make one answer. */
export function answerLength(sizes: readonly number[], most: number): number {
  let bytes = 0;
  let count = 0;
  while (count < sizes.length && count < most) {
    bytes += sizes[count];
    if (count > 0 && bytes > ANSWER_BYTES) break;
    count += 1;
  }
  return count;
}

interface Made {
  pieces: Uint8Array[];
  bytes: number;
  count: number;
}

interface Entry {
  made: Promise<Made | null>;
  readers: number;
  reservation: Reservation | null;
  until: number;
}

const entries = new Map<string, Entry>();

/** One client's part in an answer. Every one must be sent or dropped. */
export interface AnswerBody {
  /** Requests in it: fewer than asked for when some were deleted since. */
  count: number;
  send: (headers: Record<string, string>, gone: AbortSignal) => Response;
  drop: () => void;
}

/**
 * An answer of requests of these sizes, or null when the budget had no room
 * for it by `until`. Callers with the same `key` (shareKey) share one.
 */
export async function makeAnswer(
  key: string,
  account: string,
  sizes: readonly number[],
  until: number,
  read: () => Promise<unknown[]>
): Promise<AnswerBody | null> {
  let entry = entries.get(key);
  if (!entry || entry.until < Date.now()) {
    const created: Entry = {
      made: Promise.resolve(null),
      readers: 0,
      reservation: null,
      until: Number.POSITIVE_INFINITY,
    };
    created.made = make(created, account, sizes, until, read);
    entries.set(key, created);
    entry = created;
  }
  const mine = entry;
  mine.readers += 1;
  let done = false;
  const drop = () => {
    if (done) return;
    done = true;
    mine.readers -= 1;
    if (mine.readers > 0) return;
    mine.reservation?.release();
    if (entries.get(key) === mine) entries.delete(key);
  };
  try {
    const made = await mine.made;
    if (made) return { count: made.count, send: (h, gone) => send(made, h, gone, drop), drop };
  } catch (error) {
    drop();
    throw error;
  }
  drop();
  return null;
}

async function make(
  entry: Entry,
  account: string,
  sizes: readonly number[],
  until: number,
  read: () => Promise<unknown[]>
): Promise<Made | null> {
  const bytes = sizes.reduce((sum, size) => sum + size + REQUEST_BYTES, 0) * MAKING;
  entry.reservation = await (bytes <= SMALL_BYTES ? small : large).reserve(account, bytes, until);
  if (!entry.reservation) return null;
  entry.until = Date.now() + SHARE_MS;
  const made = await encode(await read());
  entry.reservation.resize(made.bytes);
  return made;
}

/** The records as a JSON array, in pieces, giving way between large ones. */
async function encode(records: unknown[]): Promise<Made> {
  const pieces: Uint8Array[] = [];
  const count = records.length;
  let bytes = 0;
  let text = "[";
  const flush = () => {
    const piece = Buffer.from(text);
    pieces.push(piece);
    bytes += piece.length;
    text = "";
  };
  for (let i = 0; i < count; i += 1) {
    text += (i > 0 ? "," : "") + JSON.stringify(records[i]);
    records[i] = undefined;
    if (text.length >= PIECE_BYTES) {
      flush();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  text += "]";
  flush();
  return { pieces, bytes, count };
}

function send(
  made: Made,
  headers: Record<string, string>,
  gone: AbortSignal,
  done: () => void
): Response {
  const init = { headers: { ...headers, "Content-Type": "application/json" } };
  if (made.pieces.length === 1) {
    done();
    return new Response(made.pieces[0] as Uint8Array<ArrayBuffer>, init);
  }
  let piece = 0;
  let offset = 0;
  let timer: ReturnType<typeof setTimeout>;
  let cut: () => void = () => {};
  const started = Date.now();
  const end = () => {
    clearTimeout(timer);
    gone.removeEventListener("abort", end);
    done();
  };
  const watch = () => {
    clearTimeout(timer);
    const slowest = started + SLOW_GRACE_MS + made.bytes / SLOWEST_BYTES_PER_MS;
    timer = setTimeout(cut, Math.min(STALLED_MS, Math.max(0, slowest - Date.now())));
    timer.unref?.();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        // Next takes an AbortError for a client that left, and closes the connection.
        cut = () => {
          end();
          controller.error(new DOMException("The client reads too slowly", "AbortError"));
        };
        watch();
        if (gone.aborted) end();
        else gone.addEventListener("abort", end);
      },
      pull(controller) {
        watch();
        // Views of one buffer: a stream of bytes would take it from the other readers.
        controller.enqueue(made.pieces[piece].subarray(offset, offset + PIECE_BYTES));
        offset += PIECE_BYTES;
        if (offset >= made.pieces[piece].length) {
          piece += 1;
          offset = 0;
        }
        if (piece < made.pieces.length) return;
        end();
        controller.close();
      },
      cancel: end,
    },
    { highWaterMark: 0 }
  );
  return new Response(body, init);
}

/** For tests and measurements: bytes reserved, answers waiting for room, bodies alive. */
export function answerStats(): { used: number; waiting: number; bodies: number } {
  const [a, b] = [small.stats(), large.stats()];
  return { used: a.used + b.used, waiting: a.waiting + b.waiting, bodies: entries.size };
}
