/**
 * One outbound-request queue per connection.
 *
 * This is the piece that makes the plan's "rate-limited below Hue's ~10/sec
 * light budget, enforced per connection" true, and it is also — less obviously —
 * the piece that makes "one poll loop per connection" mean anything.
 *
 * # Why the limiter is a serial queue, not a token bucket
 *
 * A token bucket permits bursts by design: a full bucket lets ten requests go
 * out in the same millisecond. For an HTTP API with a published *average* budget
 * that is fine and usually desirable. A Hue bridge is not that. Its limit is
 * about how fast the ZigBee radio can actually transmit, and exceeding it
 * produces `429`s and dropped commands rather than a slower average. So the
 * shape wanted here is the one a bucket specifically avoids: never two requests
 * in flight, and a floor on the gap between them.
 *
 * That gives a second property for free. `readState` in the contract is
 * per-device — `readState(ref)`, one device per call, and the Hue driver does
 * issue one `GET /clip/v2/resource/light/{id}` per bulb. So a bridge with eight
 * bulbs *cannot* be polled in one request, and "polls once" has to mean one
 * timer and one cycle rather than one HTTP call. Sequencing that cycle through
 * this queue is what stops eight independent reads from becoming a burst.
 *
 * # Why priority exists
 *
 * With a strictly serial queue and eight bulbs mid-poll, a slider release would
 * wait for up to eight round trips before its command left the machine — around
 * a second and a half on a normal LAN. That is precisely the latency the
 * optimistic-update machinery in `model/device.ts` was built to hide, undone one
 * layer down.
 *
 * So the queue has exactly two lanes: `command` (the user did something) always
 * runs before `poll` (we were curious). Two, not a numeric priority, because
 * every case that has come up is one or the other and an ordering with more
 * levels invites inventing a third for something that turns out to be a
 * command.
 *
 * Within a lane it is FIFO. Between lanes there is no ageing, so a continuous
 * stream of commands starves polling — which is correct: while the user is
 * actively dragging, the device's state is whatever they just asked for, and a
 * poll would only race the write it is already suppressed by.
 *
 * # Timers
 *
 * `setTimeout` from the ambient global, deliberately, so `vi.useFakeTimers()`
 * replaces it. Injecting a scheduler would let a test drive this without fake
 * timers, but the rest of the coordinator is tested with them and having one
 * component on a different clock is how a suite ends up with a race it cannot
 * reproduce.
 */

export type Lane = "command" | "poll";

export type LimiterOptions = {
  /**
   * Minimum gap between the *starts* of two requests.
   *
   * Measured start-to-start rather than end-to-start so the ceiling is a true
   * rate: with end-to-start spacing, a request taking 300ms would be followed by
   * a 125ms gap and the observed rate would depend on latency.
   */
  readonly minIntervalMs: number;
};

/** 8/sec, comfortably under Hue's ~10/sec. See `DEFAULT_POLICY`. */
export const DEFAULT_MIN_INTERVAL_MS = 125;

type Waiter = {
  readonly lane: Lane;
  /** Start the task. Called at most once, and never after `abandon`. */
  readonly run: () => void;
  /** Reject the caller's promise without running the task. Used by `clear`. */
  readonly abandon: (reason: Error) => void;
};

export type Limiter = {
  /**
   * Run `task` when the connection's budget allows, and resolve with its result.
   *
   * Rejects only if `task` itself rejects. The limiter adds no failure modes of
   * its own — a driver call that returns `Err` is a value, not a rejection, and
   * everything above this treats it that way.
   */
  run<T>(lane: Lane, task: () => Promise<T>): Promise<T>;
  /** Queue depth, excluding anything in flight. For tests and diagnostics. */
  pending(): number;
  /**
   * Drop every queued task without running it, rejecting their promises.
   *
   * For a connection going away. The callers awaiting those promises have to
   * learn something happened, or a poll cycle interrupted by a disconnect leaves
   * devices in `pending` for ever — the same stranding `abandonPending` exists
   * for, reached from the queue instead of from a driver.
   */
  clear(reason: Error): void;
};

export function createLimiter(options: LimiterOptions): Limiter {
  const { minIntervalMs } = options;

  const commands: Waiter[] = [];
  const polls: Waiter[] = [];
  let inFlight = false;
  let lastStart = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const take = (): Waiter | undefined => commands.shift() ?? polls.shift();

  const pump = (): void => {
    if (inFlight || timer !== undefined) return;
    if (commands.length === 0 && polls.length === 0) return;

    const wait = Math.max(0, lastStart + minIntervalMs - Date.now());
    if (wait > 0) {
      // Re-check the lanes when the timer fires rather than capturing a waiter
      // now: a command arriving during the wait must overtake a queued poll, and
      // a captured `poll` waiter would have already won the race.
      timer = setTimeout(() => {
        timer = undefined;
        pump();
      }, wait);
      return;
    }

    const next = take();
    if (!next) return;
    inFlight = true;
    lastStart = Date.now();
    next.run();
  };

  const finish = (): void => {
    inFlight = false;
    pump();
  };

  return {
    run: <T>(lane: Lane, task: () => Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const waiter: Waiter = {
          lane,
          abandon: reject,
          run: () => {
            // `task()` is called inside the promise executor's callback, so a
            // synchronous throw from a badly-behaved task rejects this promise
            // rather than escaping into the timer callback where nothing would
            // catch it. Guarded drivers cannot throw, but the limiter is generic
            // and this is the only place that would notice.
            let settled: Promise<T>;
            try {
              settled = task();
            } catch (error: unknown) {
              finish();
              reject(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            settled.then(
              (value) => {
                finish();
                resolve(value);
              },
              (error: unknown) => {
                finish();
                reject(error instanceof Error ? error : new Error(String(error)));
              },
            );
          },
        };
        (lane === "command" ? commands : polls).push(waiter);
        pump();
      }),

    pending: () => commands.length + polls.length,

    clear: (reason) => {
      const dropped = [...commands, ...polls];
      commands.length = 0;
      polls.length = 0;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      // Nothing is done about a task already in flight: its promise is owned by
      // whatever started it, and the driver contract has no cancellation. It
      // will settle and find its device gone, which the store's settle actions
      // already handle by ignoring an unknown id.
      for (const waiter of dropped) waiter.abandon(reason);
    },
  };
}
