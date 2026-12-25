import { ByteBudget, type Reservation } from "@/lib/waits/budget";

/**
 * The bodies of held request lists' answers: read and encoded once for all
 * who are given the same captures, sent in pieces as each client reads, and
 * counted against a budget (budget.ts) until the last of them is done.
 */

/**
 * The most an answer carries, by the sizes a look knows before anything is
 * read, though always at least one request. The rest comes with the next
 * call, which is answered at once.
 */
export const ANSWER_BYTES = 4 * 1024 * 1024;
/**
 * What a request is taken to add to its body: headers, query, an email's
 * fields. Nothing says how much it really is before it is read, so an answer
 * is measured while it is made, and ends where its room does.
 */
const REQUEST_BYTES = 4 * 1024;
/**
 * An answer being made exists several times over: as the database's reply,
 * as text, as objects, as JSON and as bytes.
 */
const MAKING = 8;
/** The least room an answer is given: one request with all the headers a sender can fit. */
const LEAST_ROOM = 256 * 1024;
/** Requests read at first. What they turn out to take says how many of the rest are read. */
const FIRST_READ = 20;

const MB = 1024 * 1024;
/** Small answers have room of their own, so that large ones never hold them up. */
const SMALL_BYTES = 4 * MB;
const small = new ByteBudget(32 * MB, 8 * MB);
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
  covered: number;
}

interface Entry {
  /** Whose share it counts against. */
  account: string;
  made: Promise<Made | null>;
  readers: number;
  reservation: Reservation | null;
  until: number;
}

const entries = new Map<string, Entry>();

/** One client's part in an answer. Every one must be sent or dropped. */
export interface AnswerBody {
  /** Requests in it: fewer than covered when some were deleted since. */
  count: number;
  /** How many of those asked for it answers, from the first on. The rest did not fit. */
  covered: number;
  send: (headers: Record<string, string>, gone: AbortSignal) => Response;
  drop: () => void;
}

/** A request to answer with, and what is known of its size. */
export interface Asked {
  id: string;
  size: number;
}

/** Requests by id, in the order asked for, without those deleted since. */
type Read = (ids: string[]) => Promise<{ id: string }[]>;

/**
 * An answer of these requests, or of the first of them, as many as fit; null
 * when the budget had no room for it by `until`. Callers with the same `key`
 * (shareKey) share one, except that nobody waits for the share of another
 * account: a teammate whose slow readers fill theirs delays only their own.
 */
export async function makeAnswer(
  key: string,
  account: string,
  asked: readonly Asked[],
  until: number,
  read: Read
): Promise<AnswerBody | null> {
  let entry = entries.get(key);
  const theirs = entry && entry.account !== account && !entry.reservation;
  if (!entry || theirs || entry.until < Date.now()) {
    const created: Entry = {
      account,
      made: Promise.resolve(null),
      readers: 0,
      reservation: null,
      until: Number.POSITIVE_INFINITY,
    };
    created.made = make(created, account, asked, until, read);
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
    if (made) {
      const { count, covered } = made;
      return { count, covered, send: (h, gone) => send(made, h, gone, drop), drop };
    }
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
  asked: readonly Asked[],
  until: number,
  read: Read
): Promise<Made | null> {
  const known = asked.reduce((sum, { size }) => sum + size + REQUEST_BYTES, 0);
  const room = Math.max(LEAST_ROOM, known * MAKING);
  entry.reservation = await (room <= SMALL_BYTES ? small : large).reserve(account, room, until);
  if (!entry.reservation) return null;
  entry.until = Date.now() + SHARE_MS;
  const made = await encode(asked, room, read);
  entry.reservation.resize(made.bytes);
  return made;
}

/**
 * The requests as a JSON array, in pieces, giving way between large ones. It
 * ends before the request that would take it past `room`, but has one.
 */
async function encode(asked: readonly Asked[], room: number, read: Read): Promise<Made> {
  const pieces: Uint8Array[] = [];
  let count = 0;
  let covered = 0;
  let bytes = 2;
  let text = "[";
  const flush = () => {
    pieces.push(Buffer.from(text));
    text = "";
  };
  const done = () => {
    text += "]";
    flush();
    return { pieces, bytes, count, covered };
  };
  let next = FIRST_READ;
  while (next > 0 && covered < asked.length) {
    const ids = asked.slice(covered, covered + next).map(({ id }) => id);
    const records: ({ id: string } | undefined)[] = await read(ids);
    for (let i = 0; i < records.length; i += 1) {
      const { id } = records[i]!;
      const json = (count > 0 ? "," : "") + JSON.stringify(records[i]);
      records[i] = undefined;
      const length = Buffer.byteLength(json);
      if (count > 0 && bytes + length > room) {
        covered += ids.indexOf(id);
        return done();
      }
      text += json;
      bytes += length;
      count += 1;
      if (text.length >= PIECE_BYTES) {
        flush();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    covered += ids.length;
    // As many more as fit if they are like those before them.
    next = Math.floor(((room - bytes) * covered) / bytes);
  }
  return done();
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
