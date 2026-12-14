import { config } from "./config.js";

/**
 * One large listing per user at a time.
 *
 * WHY (13.12.2026, two container restarts at 13:50 and 14:05 UTC): one ChatGPT user sent
 * `read-messages` in bursts of 2-4 parallel calls with `limit` 1000-5000. Each call loads
 * every message into the heap before answering, so the heap grew from 37 to 434 MB in 15
 * minutes, the event loop stalled for up to 77 s and `/health` stopped answering. A tool
 * deadline does not help: it only stops *us* waiting (see `deadline.ts`), the fetch keeps
 * running, and the client meanwhile sends the next burst.
 *
 * WHAT IT DOES: a call of a {@link HEAVY_TOOLS} tool with `limit` above
 * `config.heavyCallLimit` waits until the same user's previous large call has really
 * finished, not merely timed out. Results and schemas are untouched: the call is only
 * delayed. Only a call that waited longer than `config.heavyCallWaitMs` (or whose client
 * went away while waiting) is refused, and it never reaches Telegram.
 */

/** Listing tools whose `limit` is how many items are loaded into memory at once. */
const HEAVY_TOOLS: ReadonlySet<string> = new Set([
  "telegram-read-messages",
  "telegram-read-topic-messages",
  "telegram-search-messages",
  "telegram-search-global",
  "telegram-get-replies",
  "telegram-list-chats",
  "telegram-get-contacts",
  "telegram-get-chat-members",
  "telegram-get-unread",
  "telegram-get-saved-dialogs",
]);

/** True when this call has to take the user's heavy-call slot. */
export function isHeavyCall(toolName: string, limit: number | undefined): boolean {
  const threshold = config.heavyCallLimit;
  return threshold > 0 && limit !== undefined && limit > threshold && HEAVY_TOOLS.has(toolName);
}

/**
 * Longest a slot is held when the tool deadline is disabled (`TOOL_TIMEOUT_MS=0`): a fetch
 * that never settles must not block this user's large listings until the next restart.
 */
export const HOLD_FALLBACK_MS = 10 * 60_000;

/** Longest delay `setTimeout` honours; a larger one overflows and fires after ~1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** How long a slot may be held for one call: twice its tool budget, or the fallback. */
export function heavyHoldMaxMs(toolBudgetMs: number): number {
  return toolBudgetMs > 0 ? Math.min(2 * toolBudgetMs, MAX_TIMER_MS) : HOLD_FALLBACK_MS;
}

/** Why a call was not started. `lost` is decided by the caller: its slot expired while it was still connecting. */
export type HeavyBusyReason = "wait" | "aborted" | "draining" | "lost";

/** Why a waiting call was turned away. */
export class HeavyCallBusyError extends Error {
  constructor(readonly reason: HeavyBusyReason) {
    super(`heavy call not started: ${reason}`);
    this.name = "HeavyCallBusyError";
  }
}

/**
 * A held slot. Released once: when the work passed to {@link HeavySlot.holdUntil} settles,
 * by the backstop, or by {@link HeavySlot.releaseIfIdle}. A late release of an expired slot
 * is a no-op, so it can never free the slot of the call that took over.
 */
export interface HeavySlot {
  /** Keep the slot until `work` settles, even if the caller stops waiting for it. Restarts the backstop. */
  holdUntil(work: Promise<unknown>): void;
  /** Free the slot unless {@link holdUntil} already took over. */
  releaseIfIdle(): void;
  /** False once the slot was released, e.g. by the backstop while the call was still connecting. */
  isHeld(): boolean;
}

interface Waiter {
  /** Monotonic time after which the waiter must not be granted. */
  deadline: number;
  grant: () => void;
  refuse: (reason: HeavyBusyReason) => void;
}

const now = () => performance.now();

export class HeavyCallGate {
  private readonly busy = new Set<string>();
  private readonly waiters = new Map<string, Waiter[]>();
  private closed = false;

  /**
   * Take the owner's slot, waiting up to `waitMs` in FIFO order.
   * `holdMaxMs` frees the slot even if the work never settles (a half-open socket must not
   * wedge every later large call of this user, issue #19).
   */
  acquire(owner: string, opts: { waitMs: number; holdMaxMs: number; signal?: AbortSignal }): Promise<HeavySlot> {
    if (opts.signal?.aborted) return Promise.reject(new HeavyCallBusyError("aborted"));
    if (!this.busy.has(owner)) return Promise.resolve(this.take(owner, opts.holdMaxMs));
    if (this.closed) return Promise.reject(new HeavyCallBusyError("draining"));
    if (opts.waitMs <= 0) return Promise.reject(new HeavyCallBusyError("wait"));

    return new Promise((resolve, reject) => {
      const queue = this.waiters.get(owner) ?? [];
      this.waiters.set(owner, queue);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => leave("aborted");
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        deadline: now() + opts.waitMs,
        grant: () => {
          cleanup();
          resolve(this.take(owner, opts.holdMaxMs));
        },
        refuse: (reason) => {
          cleanup();
          reject(new HeavyCallBusyError(reason));
        },
      };
      const leave = (reason: HeavyBusyReason) => {
        const i = queue.indexOf(waiter);
        if (i < 0) return;
        queue.splice(i, 1);
        if (queue.length === 0 && this.waiters.get(owner) === queue) this.waiters.delete(owner);
        waiter.refuse(reason);
      };
      timer = setTimeout(() => leave("wait"), Math.min(opts.waitMs, MAX_TIMER_MS));
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  }

  /**
   * Server shutdown: refuse everyone waiting and every later call that would have to wait.
   * Otherwise a queued call keeps the drain busy for up to `heavyCallWaitMs` and may start
   * a fresh fetch just before the process exits.
   */
  close(): void {
    this.closed = true;
    for (const [owner, queue] of this.waiters) {
      this.waiters.delete(owner);
      for (const waiter of queue.splice(0)) waiter.refuse("draining");
    }
  }

  private take(owner: string, holdMaxMs: number): HeavySlot {
    this.busy.add(owner);
    let released = false;
    let held = false;
    let backstop: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (backstop !== undefined) clearTimeout(backstop);
      this.busy.delete(owner);
      this.next(owner);
    };
    const armBackstop = () => {
      if (backstop !== undefined) clearTimeout(backstop);
      if (holdMaxMs <= 0) return;
      backstop = setTimeout(release, Math.min(holdMaxMs, MAX_TIMER_MS));
      // Never keep the process alive just for this timer.
      (backstop as { unref?: () => void }).unref?.();
    };
    armBackstop();
    return {
      holdUntil: (work) => {
        if (released) return;
        held = true;
        // Counted from the start of the work, so slow connecting cannot eat into it.
        armBackstop();
        work.then(release, release);
      },
      releaseIfIdle: () => {
        if (!held) release();
      },
      isHeld: () => !released,
    };
  }

  /**
   * Hand the slot to the next waiter that is still within its wait. After an event-loop
   * stall the timers of expired waiters may not have fired yet; their callers were meant to
   * be refused, so they are refused here instead of all running one after another.
   */
  private next(owner: string): void {
    const queue = this.waiters.get(owner);
    if (!queue) return;
    const t = now();
    let waiter = queue.shift();
    while (waiter && waiter.deadline <= t) {
      waiter.refuse("wait");
      waiter = queue.shift();
    }
    if (queue.length === 0) this.waiters.delete(owner);
    waiter?.grant();
  }

  /** Test-only: undo {@link close}, so tests can drain and keep using the shared gate. */
  _reopenForTest(): void {
    this.closed = false;
  }

  /** For tests. */
  stats(owner: string): { busy: boolean; waiting: number } {
    return { busy: this.busy.has(owner), waiting: this.waiters.get(owner)?.length ?? 0 };
  }
}

/** Process-wide gate: the event loop being protected is per process. */
export const heavyCallGate = new HeavyCallGate();

/** Text for a refused call. Error text only, so the reviewed output format is unchanged. */
export function heavyBusyMessage(toolName: string, waitMs: number, reason: HeavyBusyReason = "wait"): string {
  if (reason === "draining") {
    return `The server is restarting, so this ${toolName} call was not started. Retry it in a few seconds.`;
  }
  if (reason === "aborted") {
    return `This ${toolName} call was cancelled while it waited for another large listing for this account, so it was not started.`;
  }
  if (reason === "lost") {
    return `Connecting to Telegram took too long for this ${toolName} call, so it gave up its turn and was not started. Retry it.`;
  }
  return (
    `Another large listing for this account is still running, so this ${toolName} call ` +
    `was not started after waiting ${Math.round(waitMs / 1000)}s. ` +
    `Ask for at most ${config.heavyCallLimit} items per call and page through the rest, or retry after the previous call finishes.`
  );
}
