/**
 * The per-connection request queue.
 *
 * `vi.useFakeTimers()` throughout, per the plan's criterion that nothing in this
 * suite waits in real time. `advanceTimersByTimeAsync` rather than
 * `advanceTimersByTime`: the limiter's continuation runs in a promise
 * callback, so the synchronous version fires the timer and then returns before
 * the microtask queue drains, and every assertion after it reads state from
 * before the task started.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLimiter, type Limiter } from "../limiter.js";

/** A task that records when it started and resolves when told to. */
function deferred(log: string[], name: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    task: async () => {
      log.push(name);
      await gate;
      return name;
    },
    release: () => {
      release();
    },
  };
}

describe("createLimiter", () => {
  let limiter: Limiter;
  let log: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    log = [];
    limiter = createLimiter({ minIntervalMs: 125 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the first task without waiting", async () => {
    const results: string[] = [];
    void limiter.run("poll", async () => {
      results.push("ran");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual(["ran"]);
  });

  it("resolves with the task's own value", async () => {
    const promise = limiter.run("poll", async () => 42);
    await vi.advanceTimersByTimeAsync(0);
    await expect(promise).resolves.toBe(42);
  });

  it("never has two tasks in flight at once", async () => {
    // The property the whole module exists for. A token bucket would allow this
    // and a Hue bridge would drop the second command.
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await Promise.resolve();
      concurrent -= 1;
    };
    for (let index = 0; index < 5; index += 1) void limiter.run("poll", task);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peak).toBe(1);
  });

  it("holds a task that arrives while one is in flight, however long the wait", async () => {
    // The concurrency guard on its own. The test above enqueues everything up
    // front, so the queue is never *pumped* mid-flight and would pass with the
    // guard deleted — the spacing timer alone keeps the order. This arrives
    // after the spacing has already elapsed, which is the only moment the
    // guard is what stops a second request going out.
    const held = deferred(log, "held");
    void limiter.run("poll", held.task);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["held"]);

    await vi.advanceTimersByTimeAsync(5_000);
    void limiter.run("poll", async () => {
      log.push("second");
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toEqual(["held"]);

    held.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["held", "second"]);
  });

  it("spaces the starts of consecutive tasks by the minimum interval", async () => {
    const starts: number[] = [];
    const task = async () => {
      starts.push(Date.now());
    };
    for (let index = 0; index < 4; index += 1) void limiter.run("poll", task);

    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(1);

    // One short of the interval: still nothing.
    await vi.advanceTimersByTimeAsync(124);
    expect(starts).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(250);
    expect(starts).toHaveLength(4);

    // Start-to-start, not end-to-start: with end-to-start spacing the observed
    // rate would depend on how long each task took.
    for (let index = 1; index < starts.length; index += 1) {
      expect((starts[index] ?? 0) - (starts[index - 1] ?? 0)).toBeGreaterThanOrEqual(
        125,
      );
    }
  });

  it("runs a command before polls that were queued first", async () => {
    // The latency this exists to prevent: eight bulbs mid-poll would otherwise
    // put eight round trips between a slider release and the wire.
    const first = deferred(log, "poll-1");
    void limiter.run("poll", first.task);
    void limiter.run("poll", async () => {
      log.push("poll-2");
    });
    void limiter.run("poll", async () => {
      log.push("poll-3");
    });
    void limiter.run("command", async () => {
      log.push("command");
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["poll-1"]);
    first.release();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["poll-1", "command", "poll-2", "poll-3"]);
  });

  it("lets a command arriving during the spacing wait overtake a queued poll", async () => {
    // The reason `pump` re-reads the lanes when its timer fires instead of
    // capturing a waiter up front. Capturing would have already decided the
    // poll wins before the command existed.
    void limiter.run("poll", async () => {
      log.push("poll-1");
    });
    void limiter.run("poll", async () => {
      log.push("poll-2");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["poll-1"]);

    // Mid-wait, so the spacing timer for poll-2 is already armed.
    await vi.advanceTimersByTimeAsync(60);
    void limiter.run("command", async () => {
      log.push("command");
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["poll-1", "command", "poll-2"]);
  });

  it("keeps FIFO order within a lane", async () => {
    for (const name of ["a", "b", "c"]) {
      void limiter.run("command", async () => {
        log.push(name);
      });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["a", "b", "c"]);
  });

  it("counts only what is queued, not what is in flight", async () => {
    const held = deferred(log, "held");
    void limiter.run("poll", held.task);
    void limiter.run("poll", async () => {});
    void limiter.run("poll", async () => {});

    await vi.advanceTimersByTimeAsync(0);
    expect(limiter.pending()).toBe(2);
    held.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(limiter.pending()).toBe(0);
  });

  it("does not wedge the queue when a task rejects", async () => {
    const failing = limiter.run("poll", async () => {
      throw new Error("boom");
    });
    void limiter.run("poll", async () => {
      log.push("after");
    });

    await expect(failing).rejects.toThrow("boom");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["after"]);
  });

  it("does not wedge the queue when a task throws synchronously", async () => {
    // Guarded drivers cannot do this, but the limiter is generic and a
    // synchronous throw inside a timer callback has nowhere else to be caught.
    const failing = limiter.run("poll", () => {
      throw new Error("sync boom");
    });
    void limiter.run("poll", async () => {
      log.push("after");
    });

    await expect(failing).rejects.toThrow("sync boom");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["after"]);
  });

  it("wraps a non-Error rejection rather than passing it through", async () => {
    const failing = limiter.run("poll", async () => {
      throw "a string";
    });
    await expect(failing).rejects.toThrow("a string");
  });

  describe("clear", () => {
    it("rejects everything queued and runs none of it", async () => {
      const held = deferred(log, "held");
      void limiter.run("poll", held.task);
      const dropped = limiter.run("poll", async () => {
        log.push("should-not-run");
      });
      await vi.advanceTimersByTimeAsync(0);

      limiter.clear(new Error("connection closed"));
      await expect(dropped).rejects.toThrow("connection closed");

      held.release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log).toEqual(["held"]);
      expect(limiter.pending()).toBe(0);
    });

    it("lets a task already in flight finish", async () => {
      // There is no cancellation in the driver contract, so the promise is
      // owned by whoever started it. Rejecting it here would be a lie about
      // what the device did.
      const held = deferred(log, "held");
      const promise = limiter.run("command", held.task);
      await vi.advanceTimersByTimeAsync(0);

      limiter.clear(new Error("closed"));
      held.release();
      await expect(promise).resolves.toBe("held");
    });

    it("accepts new work afterwards", async () => {
      limiter.clear(new Error("closed"));
      void limiter.run("poll", async () => {
        log.push("fresh");
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log).toEqual(["fresh"]);
    });
  });
});
