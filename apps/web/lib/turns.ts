/**
 * Turns on the server's one thread. The web process answers pages, sends
 * deliveries and parses emails on the same event loop, so work that can take
 * long (the searches of a filter or a list of fields) is done in turns of a
 * few milliseconds: between pieces it calls `rest()`, which lets everything
 * else run once its turn is over. One turn is taken per round of the event
 * loop, however many pieces of work wait for theirs, so what else is waiting
 * never waits for more than one.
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
 * Whether the turn is over. The first check in a round of the event loop
 * begins a turn: everything else just had its own.
 */
function turnIsOver(): boolean {
  if (!begun) begin();
  return performance.now() - turnStarted >= TURN_MS;
}

/** Lets other work run when this turn is over. Call it between pieces of long work. */
export async function rest(): Promise<void> {
  if (turnIsOver()) await nextTurn();
}
