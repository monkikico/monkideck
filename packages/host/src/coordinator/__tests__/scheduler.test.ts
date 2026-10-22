/**
 * One poll loop per connection.
 *
 * `runCycle` is a spy rather than a real read, because that is exactly the
 * boundary the plan's first criterion is about: the scheduler's job is to call
 * it *once per connection per interval*, and what happens inside a cycle is
 * `coordinator/index.ts`'s business. Counting calls here is counting timers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_POLL_INTERVAL_MS,
  createScheduler,
  domVisibility,
  type CycleOutcome,
  type Pacing,
  type Scheduler,
  type VisibilitySource,
} from "../scheduler.js";

/** A visibility source a test can flip. */
function fakeVisibility() {
  let hidden = false;
  const listeners = new Set<() => void>();
  const source: VisibilitySource = {
    hidden: () => hidden,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
  return {
    source,
    listenerCount: () => listeners.size,
    set: (next: boolean) => {
      hidden = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

const ok: CycleOutcome = { attempted: 1, failed: 0 };
const allFailed: CycleOutcome = { attempted: 3, failed: 3 };
const someFailed: CycleOutcome = { attempted: 3, failed: 1 };
const empty: CycleOutcome = { attempted: 0, failed: 0 };

describe("createScheduler", () => {
  let scheduler: Scheduler | undefined;
  let runCycle: ReturnType<typeof vi.fn>;
  let visibility: ReturnType<typeof fakeVisibility>;

  beforeEach(() => {
    vi.useFakeTimers();
    runCycle = vi.fn(async () => ok);
    visibility = fakeVisibility();
  });

  afterEach(() => {
    scheduler?.stop();
    scheduler = undefined;
    vi.useRealTimers();
  });

  /** No jitter, so intervals are exact; visibility is the controllable one. */
  function build(overrides: Partial<Pacing> = {}) {
    const pacing: Pacing = {
      intervalMs: 5_000,
      backoff: { baseMs: 1_000, maxMs: 8_000, factor: 2, jitter: 0 },
      ...overrides,
    };
    scheduler = createScheduler({
      runCycle: runCycle as unknown as () => Promise<CycleOutcome>,
      pacing: () => pacing,
      visibility: visibility.source,
    });
    return scheduler;
  }

  it("reads once immediately on add", async () => {
    // Without this the panel opens with every control disabled — `initialEntry`
    // starts at `unknown` — and stays that way for a whole interval.
    build().add("c1");
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle).toHaveBeenCalledTimes(1);
  });

  it("polls a connection once per interval regardless of device count", async () => {
    // The criterion: "a Hue bridge with 8 bulbs polls once". Eight bulbs are
    // eight reads *inside* one cycle — `readState(ref)` takes one device and
    // there is no batch read in the contract — so what "once" can mean is one
    // timer and one cycle. Eight independent timers is the shape this rules out.
    build().add("bridge");
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(runCycle).toHaveBeenCalledTimes(5);
    expect(runCycle.mock.calls.every((call) => call[0] === "bridge")).toBe(true);
  });

  it("is idempotent — adding twice does not double the rate", async () => {
    const built = build();
    built.add("c1");
    built.add("c1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(built.connections()).toEqual(["c1"]);
  });

  it("polls two connections independently", async () => {
    const built = build();
    built.add("a");
    built.add("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "b"]);
  });

  it("gives each connection its own pacing", async () => {
    // The per-vendor requirement made observable: a cloud API on a daily call
    // budget cannot be polled at a LAN bridge's rate, and both are watched at
    // once.
    scheduler = createScheduler({
      runCycle: runCycle as unknown as () => Promise<CycleOutcome>,
      pacing: (connectionId) => ({
        intervalMs: connectionId === "slow" ? 60_000 : 1_000,
        backoff: { baseMs: 1_000, maxMs: 8_000, factor: 2, jitter: 0 },
      }),
      visibility: visibility.source,
    });
    scheduler.add("slow");
    scheduler.add("fast");
    await vi.advanceTimersByTimeAsync(0);
    runCycle.mockClear();

    await vi.advanceTimersByTimeAsync(5_000);
    const ids = runCycle.mock.calls.map((call) => call[0]);
    expect(ids.filter((id) => id === "fast")).toHaveLength(5);
    expect(ids.filter((id) => id === "slow")).toHaveLength(0);
  });

  describe("remove", () => {
    it("stops polling", async () => {
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      built.remove("c1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).toHaveBeenCalledTimes(1);
      expect(built.connections()).toEqual([]);
    });

    it("does not resurrect a connection removed mid-cycle", async () => {
      // A slow read is still awaiting when the user deletes the connection.
      // Rescheduling on completion would bring back a loop the caller tore down.
      let release!: () => void;
      runCycle.mockImplementation(
        async () =>
          new Promise<CycleOutcome>((resolve) => {
            release = () => resolve(ok);
          }),
      );
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);

      built.remove("c1");
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).toHaveBeenCalledTimes(1);
    });

    it("tolerates a connection it never had", () => {
      expect(() => build().remove("nobody")).not.toThrow();
    });
  });

  describe("poke", () => {
    it("polls now instead of waiting out the interval", async () => {
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      built.poke("c1");
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(2);
    });

    it("does not start a second overlapping cycle", async () => {
      // Two cycles at once would double the connection's request rate, which is
      // the one thing the limiter downstream cannot fix — it would simply
      // queue both.
      let release!: () => void;
      runCycle.mockImplementation(
        async () =>
          new Promise<CycleOutcome>((resolve) => {
            release = () => resolve(ok);
          }),
      );
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);

      built.poke("c1");
      built.poke("c1");
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);

      release();
      await vi.advanceTimersByTimeAsync(0);
    });

    it("ignores a connection that is not being polled", async () => {
      build().poke("c1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).not.toHaveBeenCalled();
    });
  });

  describe("backoff", () => {
    it("slows down when every device in a cycle failed", async () => {
      runCycle.mockResolvedValue(allFailed);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);

      // 1s, not the 5s interval.
      await vi.advanceTimersByTimeAsync(999);
      expect(runCycle).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runCycle).toHaveBeenCalledTimes(2);

      // Then 2s, then 4s.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runCycle).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(runCycle).toHaveBeenCalledTimes(4);
    });

    it("keeps the normal interval when only some devices failed", async () => {
      // A bridge that answered seven times out of eight is up. Backing off
      // would let one unplugged bulb slow polling for every light in the house.
      runCycle.mockResolvedValue(someFailed);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(runCycle).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runCycle).toHaveBeenCalledTimes(2);
    });

    it("restores the normal interval after a recovery", async () => {
      // A *flat* backoff, so "backing off" and "normal interval" are two
      // distinguishable delays. With the doubling policy the grown delay
      // happened to land on 4s against a 5s interval, and a single advance of
      // 5s fired a cycle under either — so a mutation that never reset the
      // failure count survived. The two numbers have to be told apart.
      const built = build({
        backoff: { baseMs: 500, maxMs: 500, factor: 1, jitter: 0 },
      });
      runCycle.mockResolvedValue(allFailed);
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(runCycle).toHaveBeenCalledTimes(2);

      runCycle.mockResolvedValue(ok);
      await vi.advanceTimersByTimeAsync(500);
      expect(runCycle).toHaveBeenCalledTimes(3);

      // Now on the 5s interval. Nothing at 500ms — which is what a loop still
      // carrying its failure count would have done.
      runCycle.mockClear();
      await vi.advanceTimersByTimeAsync(500);
      expect(runCycle).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_500);
      expect(runCycle).toHaveBeenCalledTimes(1);
    });

    it("holds at the cap", async () => {
      runCycle.mockResolvedValue(allFailed);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(0);
      // 1 + 2 + 4 + 8 reaches the 8s cap on the fourth retry.
      await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000 + 8_000);
      const beforeCap = runCycle.mock.calls.length;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(runCycle).toHaveBeenCalledTimes(beforeCap + 1);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(runCycle).toHaveBeenCalledTimes(beforeCap + 1);
    });

    it("treats a cycle with no devices as neither success nor failure", async () => {
      // An empty connection says nothing about whether the bridge is
      // reachable, so counting it either way would be inventing evidence. It
      // must not back off, and must not clear a real backoff.
      runCycle.mockResolvedValue(allFailed);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runCycle).toHaveBeenCalledTimes(2);

      runCycle.mockResolvedValue(empty);
      // Still backing off at 2s, not reset to the 5s interval — and not grown
      // to 4s either, since an empty cycle is not a failure.
      await vi.advanceTimersByTimeAsync(1_999);
      expect(runCycle).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(runCycle).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runCycle).toHaveBeenCalledTimes(4);
    });

    it("uses the injected random for jitter", async () => {
      // `vi.useFakeTimers()` controls when a callback fires but never what a
      // PRNG returns, so pinning `random` is the only way the jitter is
      // assertable at all. At full jitter and `random: () => 1` the delay is
      // exactly the base — a value `Math.random` would essentially never give,
      // so this fails if the injected source is ignored.
      runCycle.mockResolvedValue(allFailed);
      scheduler = createScheduler({
        runCycle: runCycle as unknown as () => Promise<CycleOutcome>,
        pacing: () => ({
          intervalMs: 5_000,
          backoff: { baseMs: 4_000, maxMs: 8_000, factor: 2, jitter: 1 },
        }),
        visibility: visibility.source,
        random: () => 1,
      });
      scheduler.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(3_999);
      expect(runCycle).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runCycle).toHaveBeenCalledTimes(2);
    });
  });

  it("survives a runCycle that rejects, and keeps polling", async () => {
    // The loop runs from `void cycle(...)` in a timer callback, so a rejection
    // has nowhere to go but the process handler — and would leave `running`
    // stuck true, stopping this connection for ever. Both halves asserted: no
    // throw escapes, and the next cycle still happens.
    runCycle.mockRejectedValue(new Error("customer bug"));
    build().add("c1");
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle).toHaveBeenCalledTimes(1);

    runCycle.mockResolvedValue(ok);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
  });

  describe("visibility", () => {
    it("stops polling while hidden", async () => {
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      runCycle.mockClear();

      visibility.set(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).not.toHaveBeenCalled();
    });

    it("polls immediately on becoming visible", async () => {
      // Not after the remaining interval: the user has just looked at the
      // panel, and what it shows was last true when they looked away.
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      visibility.set(true);
      await vi.advanceTimersByTimeAsync(60_000);
      runCycle.mockClear();

      visibility.set(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);
    });

    it("resumes the interval after showing", async () => {
      const built = build();
      built.add("c1");
      await vi.advanceTimersByTimeAsync(0);
      visibility.set(true);
      visibility.set(false);
      await vi.advanceTimersByTimeAsync(0);
      runCycle.mockClear();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runCycle).toHaveBeenCalledTimes(1);
    });

    it("does not start polling a connection added while hidden", async () => {
      visibility.set(true);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).not.toHaveBeenCalled();
    });

    it("picks up a connection added while hidden once shown", async () => {
      visibility.set(true);
      build().add("c1");
      await vi.advanceTimersByTimeAsync(60_000);
      visibility.set(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(runCycle).toHaveBeenCalledTimes(1);
    });
  });

  describe("stop", () => {
    it("stops every loop", async () => {
      const built = build();
      built.add("a");
      built.add("b");
      await vi.advanceTimersByTimeAsync(0);
      built.stop();
      runCycle.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).not.toHaveBeenCalled();
      expect(built.connections()).toEqual([]);
    });

    it("unsubscribes from visibility", async () => {
      // A leaked listener would keep the whole scheduler reachable for the life
      // of the document, and would re-arm loops after a stop.
      const built = build();
      built.add("a");
      expect(visibility.listenerCount()).toBe(1);
      built.stop();
      expect(visibility.listenerCount()).toBe(0);

      visibility.set(true);
      visibility.set(false);
      runCycle.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runCycle).not.toHaveBeenCalled();
    });

    it("refuses to add afterwards", () => {
      const built = build();
      built.stop();
      built.add("a");
      expect(built.connections()).toEqual([]);
    });
  });
});

describe("domVisibility", () => {
  it("reads the document's visibility state", () => {
    // jsdom provides `document`, and `visibilityState` is settable through the
    // property descriptor rather than by assignment.
    const source = domVisibility();
    expect(source.hidden()).toBe(false);
  });

  it("subscribes and unsubscribes without leaking", () => {
    const source = domVisibility();
    const calls: number[] = [];
    const off = source.subscribe(() => calls.push(1));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(1);
    off();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(1);
  });
});

describe("DEFAULT_POLL_INTERVAL_MS", () => {
  it("leaves a bridge idle most of the time", () => {
    // Eight bulbs at the limiter's 125ms spacing is one second of wall clock.
    // The interval has to be comfortably longer than a cycle or the connection
    // is saturated and the backoff never gets a quiet moment to recover in.
    expect(DEFAULT_POLL_INTERVAL_MS).toBeGreaterThan(8 * 125 * 2);
  });
});
