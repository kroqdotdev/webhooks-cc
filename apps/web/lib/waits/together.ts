/**
 * Database work for held request lists: once for everyone who asks the same,
 * and only so much at a time.
 *
 * One capture wakes every call held on its endpoint, and a burst wakes many
 * endpoints at once. Sent all together their queries only queue inside the
 * database, where each finishes last; a few at a time, the first are done
 * while the rest still wait here, and everything else the app asks of the
 * database gets through.
 */

const AT_ONCE = 12;

let running = 0;
const queue: { first: (() => void)[]; then: (() => void)[] } = { first: [], then: [] };

/** Runs `run` when its turn comes. `first` is for work that finishes an answer. */
export async function inTurn<T>(run: () => Promise<T>, first = false): Promise<T> {
  if (running >= AT_ONCE) {
    await new Promise<void>((resolve) => (first ? queue.first : queue.then).push(resolve));
  } else {
    running += 1;
  }
  try {
    return await run();
  } finally {
    // Its place goes to the next one, or is free again.
    const next = queue.first.shift() ?? queue.then.shift();
    if (next) next();
    else running -= 1;
  }
}

/**
 * What tells shared work apart: all of `params`, so nothing that changes the
 * outcome can be missing. Give the work the same object and nothing else of
 * what its caller asked for.
 */
export function shareKey(what: string, endpointId: string, params: object): string {
  return JSON.stringify([what, endpointId, params]);
}

const forming = new Map<string, Promise<unknown>>();

/**
 * Runs `run` once for all who ask for `key` before it starts. Never joined
 * after that: its query may have run before the capture that brought the
 * caller here.
 */
export function together<T>(key: string, run: () => Promise<T>, first = false): Promise<T> {
  const joined = forming.get(key) as Promise<T> | undefined;
  if (joined) return joined;
  const started = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
    inTurn(() => {
      forming.delete(key);
      return run();
    }, first)
  );
  forming.set(key, started);
  return started;
}
