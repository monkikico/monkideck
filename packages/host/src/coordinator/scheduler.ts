/**
 * One poll loop per connection.
 *
 * The plan's first criterion is "one poll loop per connection, not per device — a
 * Hue bridge with 8 bulbs polls once". Reading the driver contract settles what
 * that can mean: `readState(ref)` takes a single device, and the Hue driver
 * issues `GET /clip/v2/resource/light/{id}` per bulb, so eight bulbs cost eight
 * requests no matter how the host is arranged. There is no batch read to reach
 * for.
 *
 * What the criterion is actually protecting against is eight *independent
 * timers*, which is the shape you get from the obvious `useEffect` in a device
 * card. Independent timers drift into phase with each other, cannot be spaced,
 * and make the request rate a function of how many bulbs are paired. So: one
 * timer per connection, firing one cycle, with the per-device reads inside that
 * cycle sequenced through the connection's limiter. The rate is then a property
 * of the connection rather than of the bulb count.
 *
 * # Two different failure counters, and why they are not one
 *
 * The plan asks for both "failures back off exponentially" and "N consecutive
 * failures marks the device offline". Those are about different things and
 * collapsing them gives wrong behaviour in both directions.
 *
 * - **Backoff is per connection**, driven by cycles in which *every* device
 *   failed. That is the signature of a bridge that is down, and the response is
 *   to stop asking so often. One bulb failing out of eight is not that: the
 *   bridge answered seven times, so the interval must stay put or a single
 *   unplugged bulb would slow polling for every light in the house.
 * - **Offline is per device**, driven by that device's own consecutive read
 *   failures, and it lives in `index.ts` where the store is. See its header for
 *   why the count is not in `model/device.ts`.
 *
 * # Visibility
 *
 * `document.visibilityState`, behind an injected source. Pausing while hidden is
 * the plan's criterion, and on becoming visible the next cycle runs
 * *immediately* rather than after the remaining interval: the user has just
 * looked at the panel, and whatever it shows was last true when they looked
 * away. That is also why the pause does not need to be careful about
 * mid-interval bookkeeping — the resume discards it.
 */

import {
  DEFAULT_BACKOFF,
  backoffDelay,
  type BackoffPolicy,
  type RandomFn,
} from "./backoff.js";

/** 5s. Fast enough that a light changed from the Hue app catches up while the
 *  user is watching; slow enough that eight bulbs at 125ms spacing (one second
 *  of wall clock) leaves the connection idle most of the time. */
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

export type CycleOutcome = {
  /** How many devices were read. `0` means the connection has no devices. */
  readonly attempted: number;
  /** How many of those reads failed. */
  readonly failed: number;
};

export type VisibilitySource = {
  hidden(): boolean;
  /** Register for changes. Returns an unsubscribe. */
  subscribe(onChange: () => void): () => void;
};

/**
 * Visibility from the DOM, or "always visible" where there is no DOM.
 *
 * A `document`-less environment — a Node test, a Worker — is treated as visible
 * rather than hidden. Defaulting to hidden would be the safer-looking choice and
 * is wrong: it silently disables all polling in exactly the environments where
 * nobody is watching a screen to notice.
 */
export function domVisibility(): VisibilitySource {
  const doc: Document | undefined = globalThis.document;
  if (!doc) {
    return { hidden: () => false, subscribe: () => () => {} };
  }
  return {
    hidden: () => doc.visibilityState === "hidden",
    subscribe: (onChange) => {
      doc.addEventListener("visibilitychange", onChange);
      return () => {
        doc.removeEventListener("visibilitychange", onChange);
      };
    },
  };
}

/** How often to poll one connection, and how to back it off. */
export type Pacing = {
  readonly intervalMs: number;
  readonly backoff: BackoffPolicy;
};

export const DEFAULT_PACING: Pacing = {
  intervalMs: DEFAULT_POLL_INTERVAL_MS,
  backoff: DEFAULT_BACKOFF,
};

export type SchedulerOptions = {
  /** Run one cycle for one connection. Must not reject. */
  readonly runCycle: (connectionId: string) => Promise<CycleOutcome>;
  /**
   * Timings for one connection, resolved per cycle rather than once.
   *
   * A function, not a pair of numbers, because the interval is per-vendor: a
   * SwitchBot cloud connection on a 10,000-call daily budget cannot be polled at
   * a Hue bridge's rate, and both may be watched at the same time. Resolved on
   * every reschedule so a policy change takes effect on the next cycle without
   * tearing the loop down.
   */
  readonly pacing?: (connectionId: string) => Pacing;
  readonly random?: RandomFn;
  readonly visibility?: VisibilitySource;
};

export type Scheduler = {
  /** Start polling a connection. Idempotent; a second call is ignored. */
  add(connectionId: string): void;
  /** Stop polling a connection and forget its backoff state. */
  remove(connectionId: string): void;
  /** Poll this connection now, cancelling any pending wait. */
  poke(connectionId: string): void;
  /** Connections currently being polled. */
  connections(): readonly string[];
  stop(): void;
};

type Loop = {
  /** Consecutive cycles in which every device failed. Drives the backoff. */
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  /** True between the start of a cycle and its completion. */
  running: boolean;
};

export function createScheduler(options: SchedulerOptions): Scheduler {
  const pacing = options.pacing ?? (() => DEFAULT_PACING);
  const random = options.random ?? Math.random;
  const visibility = options.visibility ?? domVisibility();

  const loops = new Map<string, Loop>();
  let stopped = false;

  const clearTimer = (loop: Loop): void => {
    if (loop.timer !== undefined) {
      clearTimeout(loop.timer);
      delete loop.timer;
    }
  };

  const schedule = (connectionId: string, delayMs: number): void => {
    const loop = loops.get(connectionId);
    if (!loop || stopped) return;
    clearTimer(loop);
    // Nothing is scheduled while hidden. `onVisibilityChange` re-arms every
    // loop on the way back, so there is no timer to keep alive in the meantime —
    // which is the point: a backgrounded window should cost nothing.
    if (visibility.hidden()) return;
    loop.timer = setTimeout(() => {
      delete loop.timer;
      void cycle(connectionId);
    }, delayMs);
  };

  const cycle = async (connectionId: string): Promise<void> => {
    const loop = loops.get(connectionId);
    if (!loop || stopped) return;
    // A `poke` arriving mid-cycle must not start a second overlapping pass. The
    // in-flight one will reschedule on completion, so the poke is not lost —
    // just merged into the cycle already happening.
    if (loop.running) return;

    loop.running = true;
    // `runCycle` is documented as never rejecting, and this catch is what makes
    // that a guarantee rather than a request. The loop is driven from
    // `void cycle(...)` inside a timer callback, so a rejection has nowhere to
    // go but the process's unhandled-rejection handler — and it would also
    // leave `running` stuck true, silently stopping this connection for ever.
    // Treated as a cycle that told us nothing, so the interval is unchanged.
    let outcome: CycleOutcome;
    try {
      outcome = await options.runCycle(connectionId);
    } catch {
      outcome = { attempted: 0, failed: 0 };
    }
    loop.running = false;

    // Still here? A `remove` during the await drops the loop, and rescheduling
    // it would resurrect a connection the caller has torn down.
    //
    // Belt and braces: `schedule` looks the loop up again and returns if it is
    // gone, so weakening this to `if (stopped)` survives the suite — the
    // resurrection is actually prevented one level down. Kept because it also
    // stops the failure count being written onto an orphaned loop object, and
    // because a reader of `cycle` should not have to go and check.
    if (!loops.has(connectionId) || stopped) return;

    // A cycle with no devices is neither success nor failure — an empty
    // connection tells you nothing about whether the bridge is reachable, so
    // counting it either way would be inventing evidence.
    if (outcome.attempted > 0) {
      const everythingFailed = outcome.failed === outcome.attempted;
      loop.failures = everythingFailed ? loop.failures + 1 : 0;
    }

    const { intervalMs, backoff } = pacing(connectionId);
    schedule(
      connectionId,
      loop.failures > 0 ? backoffDelay(loop.failures, backoff, random) : intervalMs,
    );
  };

  const unsubscribe = visibility.subscribe(() => {
    if (stopped) return;
    if (visibility.hidden()) {
      for (const loop of loops.values()) clearTimer(loop);
      return;
    }
    // Zero delay, not the remaining interval: see the header.
    for (const connectionId of loops.keys()) schedule(connectionId, 0);
  });

  return {
    add: (connectionId) => {
      if (stopped || loops.has(connectionId)) return;
      loops.set(connectionId, { failures: 0, running: false });
      // First read immediately. Without it the panel opens with every control
      // disabled — `initialEntry` starts at `unknown` — and stays that way for a
      // full interval, which reads as a broken app rather than a loading one.
      schedule(connectionId, 0);
    },

    remove: (connectionId) => {
      const loop = loops.get(connectionId);
      if (!loop) return;
      clearTimer(loop);
      loops.delete(connectionId);
    },

    poke: (connectionId) => {
      if (!loops.has(connectionId)) return;
      schedule(connectionId, 0);
    },

    connections: () => [...loops.keys()],

    stop: () => {
      stopped = true;
      unsubscribe();
      for (const loop of loops.values()) clearTimer(loop);
      loops.clear();
    },
  };
}
