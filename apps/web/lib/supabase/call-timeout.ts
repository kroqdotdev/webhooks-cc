import { AsyncLocalStorage } from "node:async_hooks";

/** Gives each call made by the code running now its signal. */
const signals = new AsyncLocalStorage<() => AbortSignal>();

/**
 * Runs `fn` with every call the admin client makes (lib/supabase/admin.ts)
 * cut off after `ms`: such a call then answers an error, as any failed
 * request does. A billing change an owner approved runs under one, so a
 * hung database request cannot keep a run going past its lease, where the
 * asker's poll would read it as over.
 */
export function withSupabaseCallTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return signals.run(() => AbortSignal.timeout(ms), fn);
}

/**
 * `fn`, given up after `ms` however many calls it makes: calls still running
 * are cut off, later ones are not sent, and the promise rejects at once. The
 * calls end with an AbortError, which supabase-js does not try again, unlike
 * a timed out one.
 */
export async function withSupabaseDeadline<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DOMException(`No answer within ${ms} ms`, "TimeoutError"));
    }, ms);
  });
  try {
    return await Promise.race([signals.run(() => controller.signal, fn), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The fetch our server clients use: the platform's, with the timeout set for the code running now. */
export const timedFetch: typeof fetch = (input, init) => {
  const timeout = signals.getStore()?.();
  if (!timeout) return fetch(input, init);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
};

/**
 * `work`, or `onTimeout()` once `ms` has passed, whichever comes first. For
 * short reads every request waits on, such as a cache refresh, beside
 * withSupabaseCallTimeout on each call: that one ends a hung fetch, this one
 * bounds the whole read however many calls it makes.
 */
export async function withDeadline<T>(
  ms: number,
  work: Promise<T>,
  onTimeout: () => T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
