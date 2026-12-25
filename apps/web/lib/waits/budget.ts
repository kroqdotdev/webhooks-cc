/**
 * How many bytes the answers of held request lists may take at once, for the
 * process and per account.
 *
 * One capture wakes every call held on its endpoint, and an answer stays in
 * memory until its client has read it, however slowly. Without a bound a few
 * large captures on endpoints many wait on are enough to end the process,
 * and with it every page and API call. A reservation covers an answer while
 * it is read from the database and encoded, at several times the size known
 * by then, and after that the bytes that are left until the last reader is
 * done. Those are never more than was reserved (answers.ts ends an answer
 * there), unless a single request is.
 *
 * An answer that does not fit waits its turn, in order. An account at its
 * share waits alone, so one with many slow readers holds up nobody else.
 */

export interface Reservation {
  /** What it really takes, once that is known. */
  resize: (bytes: number) => void;
  release: () => void;
}

interface Waiter {
  account: string;
  bytes: number;
  grant: (reservation: Reservation) => void;
}

export class ByteBudget {
  private used = 0;
  private readonly perAccount = new Map<string, number>();
  private waiters: Waiter[] = [];

  constructor(
    private readonly total: number,
    private readonly share: number
  ) {}

  /** Null when there was no room by `until` (epoch ms). */
  async reserve(account: string, bytes: number, until: number): Promise<Reservation | null> {
    // One larger than the share still goes out, alone.
    const waiter = { account, bytes: Math.min(bytes, this.share) };
    if (!this.waiters.some((other) => this.withinShare(other)) && this.fits(waiter)) {
      return this.take(waiter);
    }
    const left = until - Date.now();
    if (left <= 0) return null;
    return new Promise((resolve) => {
      const queued: Waiter = {
        ...waiter,
        grant: (reservation) => {
          clearTimeout(timer);
          resolve(reservation);
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((other) => other !== queued);
        resolve(null);
        this.next();
      }, left);
      this.waiters.push(queued);
      this.next();
    });
  }

  /** For tests and measurements. */
  stats(): { used: number; accounts: number; waiting: number } {
    return { used: this.used, accounts: this.perAccount.size, waiting: this.waiters.length };
  }

  private withinShare({ account, bytes }: Omit<Waiter, "grant">): boolean {
    return (this.perAccount.get(account) ?? 0) + bytes <= this.share;
  }

  private fits(waiter: Omit<Waiter, "grant">): boolean {
    return this.used + waiter.bytes <= this.total && this.withinShare(waiter);
  }

  private add(account: string, bytes: number): void {
    this.used += bytes;
    const mine = (this.perAccount.get(account) ?? 0) + bytes;
    if (mine > 0) this.perAccount.set(account, mine);
    else this.perAccount.delete(account);
  }

  private take({ account, bytes }: Omit<Waiter, "grant">): Reservation {
    let held = bytes;
    this.add(account, held);
    const resize = (to: number) => {
      this.add(account, to - held);
      held = to;
      this.next();
    };
    let released = false;
    return {
      resize: (to) => {
        if (!released) resize(to);
      },
      release: () => {
        if (released) return;
        released = true;
        resize(0);
      },
    };
  }

  /** Lets in who fits, oldest first, and stops at the first who only lacks the process's room. */
  private next(): void {
    for (let i = 0; i < this.waiters.length;) {
      const waiter = this.waiters[i];
      if (!this.withinShare(waiter)) {
        i += 1;
      } else if (this.fits(waiter)) {
        this.waiters.splice(i, 1);
        waiter.grant(this.take(waiter));
      } else {
        return;
      }
    }
  }
}
