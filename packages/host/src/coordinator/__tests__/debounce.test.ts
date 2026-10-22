/**
 * Turning a drag into as few writes as the device needs.
 *
 * The three behaviours the plan names — trailing-edge debounce, coalescing, and
 * in-flight suppression with last-value-wins — interact, so most of these tests
 * are about the interaction rather than about one of them alone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LightStatePatch } from "@monkideck/plugin-api";

import { createCommandQueue, mergePatches, type CommandQueue } from "../debounce.js";

describe("mergePatches", () => {
  it.each([
    ["on", { on: false }, { on: true }, { on: true }],
    ["brightness", { brightness: 0.1 }, { brightness: 0.9 }, { brightness: 0.9 }],
  ])("lets the newer %s win", (_field, older, newer, expected) => {
    // Per field, not just one of them. A single-field test passes while the
    // merge prefers `older` for every *other* field — which is what happened:
    // a mutation reversing the `on` line survived the suite.
    expect(mergePatches(older, newer)).toEqual(expected);
  });

  it("keeps fields the newer patch does not mention", () => {
    // Two controls, two intents, both meant. "Keep the last patch" loses the
    // brightness here, which is the bug this function exists to avoid.
    expect(mergePatches({ brightness: 0.4 }, { on: true })).toEqual({
      brightness: 0.4,
      on: true,
    });
  });

  it("treats a present-but-undefined field as absent", () => {
    // Constructible even under `exactOptionalPropertyTypes`, and produced by a
    // JSON round trip. A spread would let it erase a real value.
    const newer = { brightness: undefined } as unknown as LightStatePatch;
    expect(mergePatches({ brightness: 0.4 }, newer)).toEqual({ brightness: 0.4 });
  });

  it("omits absent fields rather than setting them undefined", () => {
    // The host's boundary walk rejects a present `undefined`, and
    // `"on" in patch` has to answer honestly. Checked with `in`, because
    // `toEqual` treats an undefined-valued key as absent and would pass either
    // way.
    const merged = mergePatches({ brightness: 0.4 }, { brightness: 0.9 });
    expect("on" in merged).toBe(false);
    expect("color" in merged).toBe(false);
  });

  it("merges a colour like any other field", () => {
    const merged = mergePatches(
      { color: { mode: "ct", kelvin: 3000 } },
      { color: { mode: "hsv", h: 120, s: 0.5, v: 1 } },
    );
    expect(merged.color).toEqual({ mode: "hsv", h: 120, s: 0.5, v: 1 });
  });
});

describe("createCommandQueue", () => {
  let sent: Array<{ id: string; patch: LightStatePatch }>;
  let queue: CommandQueue;
  /** Resolves the in-flight send, when a test wants to hold one open. */
  let release: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    release = undefined;
    queue = createCommandQueue({
      waitMs: 100,
      send: async (id, patch) => {
        sent.push({ id, patch });
        if (release) {
          await new Promise<void>((resolve) => {
            const previous = release;
            release = () => {
              resolve();
              release = previous;
            };
          });
        }
      },
    });
  });

  afterEach(() => {
    queue.stop();
    vi.useRealTimers();
  });

  it("sends nothing before the wait elapses", async () => {
    queue.push("a", { brightness: 0.5 });
    await vi.advanceTimersByTimeAsync(99);
    expect(sent).toEqual([]);
  });

  it("sends once on the trailing edge", async () => {
    queue.push("a", { brightness: 0.5 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ id: "a", patch: { brightness: 0.5 } }]);
  });

  it("collapses a whole drag into one write, with the last value", async () => {
    // Sixty values a second is what a real drag produces. All but the last are
    // already stale by the time they could reach the bulb.
    for (const brightness of [0.1, 0.2, 0.3, 0.4, 0.5]) {
      queue.push("a", { brightness });
      await vi.advanceTimersByTimeAsync(16);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ id: "a", patch: { brightness: 0.5 } }]);
  });

  it("coalesces different fields from different controls", async () => {
    queue.push("a", { brightness: 0.5 });
    queue.push("a", { on: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ id: "a", patch: { brightness: 0.5, on: true } }]);
  });

  it("keeps devices independent", async () => {
    queue.push("a", { on: true });
    queue.push("b", { on: false });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(2);
    expect(sent.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
  });

  describe("while a write is in flight", () => {
    beforeEach(() => {
      release = () => {};
    });

    it("holds the newest intent instead of sending a second write", async () => {
      queue.push("a", { brightness: 0.1 });
      await vi.advanceTimersByTimeAsync(100);
      expect(sent).toHaveLength(1);

      queue.push("a", { brightness: 0.2 });
      queue.push("a", { brightness: 0.3 });
      await vi.advanceTimersByTimeAsync(1_000);
      // Still one: the device has not answered, so nothing new has gone out.
      expect(sent).toHaveLength(1);
    });

    it("sends the newest value the moment the write completes", async () => {
      queue.push("a", { brightness: 0.1 });
      await vi.advanceTimersByTimeAsync(100);
      queue.push("a", { brightness: 0.2 });
      queue.push("a", { brightness: 0.9 });

      release?.();
      // Zero, not another 100ms: after the first write this follows the device
      // rather than the clock. A second debounce here would mean a continuous
      // drag never sends until the hand stops.
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([
        { id: "a", patch: { brightness: 0.1 } },
        { id: "a", patch: { brightness: 0.9 } },
      ]);
    });

    it("goes idle when nothing arrived during the round trip", async () => {
      queue.push("a", { brightness: 0.1 });
      await vi.advanceTimersByTimeAsync(100);
      release?.();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toHaveLength(1);
      expect(queue.busy("a")).toBe(false);
    });

    it("reports busy from the first push until the last write settles", async () => {
      expect(queue.busy("a")).toBe(false);
      queue.push("a", { on: true });
      expect(queue.busy("a")).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(queue.busy("a")).toBe(true);
      release?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(queue.busy("a")).toBe(false);
    });
  });

  it("keeps accepting input after a send rejects", async () => {
    // `send` is documented as never rejecting, so this is a bug-in-the-caller
    // path. Clearing the in-flight flag anyway is the difference between one
    // lost write and a control that is dead until the app restarts.
    const failing = createCommandQueue({
      waitMs: 100,
      send: async (id) => {
        sent.push({ id, patch: {} });
        throw new Error("caller bug");
      },
    });
    failing.push("a", { on: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);

    failing.push("a", { on: false });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(2);
    failing.stop();
  });

  describe("forget", () => {
    it("drops a device's pending write", async () => {
      queue.push("a", { on: true });
      queue.forget("a");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
    });

    it("leaves other devices alone", async () => {
      queue.push("a", { on: true });
      queue.push("b", { on: true });
      queue.forget("a");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent.map((entry) => entry.id)).toEqual(["b"]);
    });

    it("tolerates a device it has never seen", () => {
      expect(() => {
        queue.forget("nobody");
      }).not.toThrow();
    });
  });

  describe("stop", () => {
    it("drops everything pending", async () => {
      queue.push("a", { on: true });
      queue.push("b", { on: true });
      queue.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
    });

    it("ignores pushes afterwards", async () => {
      queue.stop();
      queue.push("a", { on: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
    });
  });
});
