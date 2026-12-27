import { reportError } from "@/lib/observability";

const store = globalThis as unknown as { __backgroundLoops?: Set<string> };

/**
 * Runs `pass` now (or after `firstAfterMs`) and then every `everyMs`, once per
 * process however often the module is loaded. A pass still running when the
 * next is due is never overlapped: that tick is skipped. A pass that fails is
 * reported and the loop goes on. The timers never keep the process alive.
 */
export function startLoop(
  name: string,
  everyMs: number,
  pass: () => Promise<unknown>,
  { firstAfterMs = 0 }: { firstAfterMs?: number } = {}
): void {
  const started = (store.__backgroundLoops ??= new Set());
  if (started.has(name)) return;
  started.add(name);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pass();
    } catch (error) {
      reportError(`[${name}] pass failed`, error);
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), everyMs).unref();
  if (firstAfterMs > 0) setTimeout(() => void tick(), firstAfterMs).unref();
  else void tick();
}
