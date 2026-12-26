import { threadTimeUsed } from "@/lib/thread";

/** Who waits for a place: a claimed delivery. */
interface Waiter {
  account: string;
  /** How long its searches take on the threads at most, as far as is known. */
  searchMs?: number;
}

const timeWith = ({ account, searchMs = 0 }: Waiter): number => threadTimeUsed(account) + searchMs;

/**
 * Places for deliveries that keep something busy for long, shared out between
 * accounts by the rule the claim follows for its slots (migration 00129): an
 * account gets no more of them than it leaves free, but may always have one
 * while there is one. A place that comes free goes to the account that holds
 * fewest, then to the one that would have used least of the threads' time with
 * this delivery, as on the threads themselves (lib/thread.ts), then to who
 * waited longest.
 */
export class Places {
  private readonly held = new Map<string, number>();
  private total = 0;
  private waiting: { claim: Waiter; resolve: () => void }[] = [];

  constructor(private readonly size: number) {}

  private holds(account: string): number {
    return this.held.get(account) ?? 0;
  }

  /** Takes a place for the account, if it may have one now. */
  take(account: string): boolean {
    if (!this.mayTake(account)) return false;
    this.held.set(account, this.holds(account) + 1);
    this.total++;
    return true;
  }

  /** Waits for a place and takes it for the delivery's account. */
  wait(claim: Waiter): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.push({ claim, resolve });
      this.next();
    });
  }

  /** Waits no longer. */
  giveUp(claim: Waiter): void {
    this.waiting = this.waiting.filter((other) => other.claim !== claim);
  }

  leave(account: string): void {
    const left = this.holds(account) - 1;
    if (left > 0) this.held.set(account, left);
    else this.held.delete(account);
    this.total--;
    this.next();
  }

  private mayTake(account: string): boolean {
    const free = this.size - this.total;
    return free > 0 && this.holds(account) < Math.max(free - 1, 1);
  }

  private next(): void {
    const [first] = this.waiting
      .filter(({ claim }) => this.mayTake(claim.account))
      .sort(
        ({ claim: a }, { claim: b }) =>
          this.holds(a.account) - this.holds(b.account) || timeWith(a) - timeWith(b)
      );
    if (!first) return;
    this.giveUp(first.claim);
    this.take(first.claim.account);
    first.resolve();
  }
}
