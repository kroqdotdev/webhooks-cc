/**
 * Turns on the server's one thread. The web process answers pages, sends
 * deliveries and parses emails on the same event loop, so work that can take
 * long (the rows of many line items, a large file) is done in turns of a few
 * milliseconds: between pieces it calls `rest()`, which lets everything else
 * run once its turn is over. One turn is taken per round of the event loop,
 * however many pieces of work wait for theirs, so what else is waiting never
 * waits for more than one.
 */

/** How long one turn may last. */
const TURN_MS = 10;

let turnStarted = 0;
/** Whether the turn began in this round of the event loop. */
let begun = false;
const waiting: (() => void)[] = [];

function begin(): void {
  turnStarted = performance.now();
  if (begun) return;
  begun = true;
  setImmediate(() => {
    begun = false;
  });
}

function next(): void {
  const resume = waiting.shift();
  if (waiting.length > 0) setImmediate(next);
  begin();
  resume?.();
}

/** Resolves on the next turn. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    waiting.push(resolve);
    // A turn asked for while an answer is being read would come in the same
    // round, right behind it: the second immediate is always in the next.
    if (waiting.length === 1) setImmediate(() => setImmediate(next));
  });
}

/**
 * Whether the turn is over. Check it before `await nextTurn()` where the
 * check runs often; an await costs more than the check. The first check in a
 * round of the event loop begins a turn: everything else just had its own.
 */
export function turnIsOver(): boolean {
  if (!begun) begin();
  return performance.now() - turnStarted >= TURN_MS;
}

/** Lets other work run when this turn is over. Call it between pieces of long work. */
export async function rest(): Promise<void> {
  if (turnIsOver()) await nextTurn();
}

/** Runs the steps of one piece of long work, resting in between. */
export async function inTurns<T>(steps: Generator<void, T, void>): Promise<T> {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await rest();
  }
}

/** Pieces of text this long together are encoded at once. */
const ENCODE_CHARS = 64 * 1024;

/** The pieces joined and encoded as UTF-8, in chunks. No piece may end inside a surrogate pair. */
export async function encodeInTurns(pieces: Iterable<string>): Promise<Buffer<ArrayBuffer>[]> {
  const chunks: Buffer<ArrayBuffer>[] = [];
  let text = "";
  for (const piece of pieces) {
    text += piece;
    if (text.length >= ENCODE_CHARS) {
      chunks.push(Buffer.from(text));
      text = "";
    }
    if (turnIsOver()) await nextTurn();
  }
  if (text) chunks.push(Buffer.from(text));
  return chunks;
}

/** Bytes copied at once. */
const COPY_BYTES = 1024 * 1024;

/** The chunks as one buffer, copied in turns. */
export async function joinInTurns(chunks: readonly Buffer[]): Promise<Buffer> {
  const all = Buffer.allocUnsafeSlow(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    for (let start = 0; start < chunk.byteLength; start += COPY_BYTES) {
      at += chunk.copy(all, at, start, start + COPY_BYTES);
      if (turnIsOver()) await nextTurn();
    }
  }
  return all;
}

/**
 * Each row's cells as `write` makes them. A column often repeats its value on
 * every row, and is then written once.
 */
export function* writtenCells(
  row: readonly string[],
  last: { value: string; written: string }[],
  write: (value: string) => string
): Generator<string, void, void> {
  for (const [i, value] of row.entries()) {
    let cell = last[i];
    if (!cell || cell.value !== value) last[i] = cell = { value, written: write(value) };
    yield cell.written;
  }
}
