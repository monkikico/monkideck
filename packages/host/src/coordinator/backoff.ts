/**
 * How long to wait before retrying something that failed.
 *
 * Pure arithmetic, no timers. The scheduler owns the waiting; this owns the
 * number. Separated because the interesting properties — monotonic growth, a
 * hard cap, jitter that cannot produce a negative or unbounded delay — are
 * properties of a function from attempt count to milliseconds, and are far
 * easier to assert exhaustively than to observe through a clock.
 *
 * # Why jitter is not optional
 *
 * A Hue bridge with eight bulbs that all fail at once — someone unplugged the
 * switch — retries all eight on the same schedule for ever after. Every retry
 * wave then arrives as a burst, which is the shape most likely to make a
 * recovering bridge fail again. Jitter decorrelates them.
 *
 * The jitter here is *full* jitter (`random(0, delay)`) rather than the
 * ±10%-style band that reads more naturally. Full jitter spreads a
 * simultaneously-failed set across the whole interval on the very first retry;
 * a narrow band keeps them clustered for many rounds. The cost is that an
 * individual retry can come back quickly, which for a poll is harmless.
 *
 * `random` is injected rather than called from `Math.random` so tests can pin
 * it. `vi.useFakeTimers()` controls when a callback fires but not what a random
 * number generator returns, so without this the jitter would be the one part of
 * the retry path that could not be asserted.
 */

export type BackoffPolicy = {
  /** Delay for the first retry, before jitter. */
  readonly baseMs: number;
  /** Ceiling on the pre-jitter delay. Growth stops here, it does not wrap. */
  readonly maxMs: number;
  /** Multiplier per consecutive failure. 2 doubles. */
  readonly factor: number;
  /** `0` disables jitter and makes the delay exactly the capped growth. */
  readonly jitter: number;
};

export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseMs: 1_000,
  // 60s: long enough that a light left unplugged overnight costs ~1,400
  // requests rather than ~86,000, short enough that plugging it back in is
  // noticed within a minute without the user reaching for a refresh button.
  maxMs: 60_000,
  factor: 2,
  jitter: 1,
};

export type RandomFn = () => number;

/**
 * Delay before retry number `failures`, in milliseconds.
 *
 * `failures` counts consecutive failures and is 1-based: the first failure asks
 * for `baseMs`. A zero or negative count returns `0` rather than throwing —
 * "how long until the next attempt when nothing has failed" has an obvious
 * answer, and a scheduler recovering from a success should not have to guard the
 * call.
 *
 * The cap is applied **before** jitter. Capping afterwards would let a jittered
 * delay exceed `maxMs`, which makes the ceiling a suggestion rather than a
 * bound, and `maxMs` is the number a reader relies on when reasoning about the
 * worst-case time to notice a device coming back.
 */
export function backoffDelay(
  failures: number,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
  random: RandomFn = Math.random,
): number {
  if (failures <= 0) return 0;

  const grown = policy.baseMs * Math.pow(policy.factor, failures - 1);
  // `Math.pow` overflows to `Infinity` for a large enough `failures`, and
  // `Math.min` handles that correctly — `Infinity` is not less than `maxMs`, so
  // the cap wins. Worth stating because the obvious alternative, a loop that
  // multiplies until it exceeds the cap, does not survive `Infinity` as neatly.
  const capped = Math.min(grown, policy.maxMs);

  if (policy.jitter <= 0) return capped;

  // Full jitter over the jittered fraction: the fixed part is always waited,
  // the rest is spread. With `jitter: 1` that is `random(0, capped)`; with
  // `jitter: 0.5` it is `capped/2 + random(0, capped/2)`.
  const spread = capped * Math.min(policy.jitter, 1);
  return capped - spread + random() * spread;
}
