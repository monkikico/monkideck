/**
 * The coordinator, against the real device store and the real model.
 *
 * The driver is a controllable stub rather than `plugin-fake`, and that is the
 * one place this suite departs from the project's usual "test through the
 * conformance driver" habit. The reason is that everything interesting here is a
 * *failure sequence* — two transport errors then a success, an `auth` error
 * arriving where a `transport` error would have been suppressed — and
 * `plugin-fake` is configured once at connect and fails the same way for ever.
 * A stub whose next answer a test can change is the instrument this needs.
 *
 * The store and the model *are* real. Every status assertion below is the actual
 * `settlePoll`/`settleApply` transition, so a change to the model's rules shows
 * up here as a failure rather than as agreement between two stubs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DriverDevice,
  DriverPlugin,
  LightState,
  LightStatePatch,
  PluginError,
  PluginErrorKind,
  Result,
} from "@monkideck/plugin-api";

import { createDevicesStore } from "../../store/useDevices.js";
import { composeDeviceId } from "../../registry.js";
import { createCoordinator, type Coordinator } from "../index.js";
import type { VisibilitySource } from "../scheduler.js";

const ORIGIN = { pluginId: "fake", driverId: "fake-lights", connectionId: "conn-1" };

const DEVICES: readonly DriverDevice[] = [
  { key: "1", name: "Desk", supports: { brightness: true, color: false } },
  { key: "2", name: "Shelf", supports: { brightness: true, color: false } },
];

const LIT: LightState = { on: true, brightness: 0.5 };

function transportError(message = "no route to host"): PluginError {
  return { kind: "transport", message, retryable: true };
}

function errorOfKind(kind: PluginErrorKind): PluginError {
  return { kind, message: `${kind} failed`, retryable: false };
}

/**
 * A driver whose next answer a test can set, and which records what it was
 * asked.
 */
function stubDriver() {
  let nextRead: Result<LightState> = { ok: true, value: LIT };
  let nextApply: Result<LightState> | undefined;
  const reads: string[] = [];
  const applies: Array<{ key: string; patch: LightStatePatch }> = [];
  /** Held reads, so a test can keep one in flight. */
  let gate: Promise<void> | undefined;

  const driver: DriverPlugin = {
    configSchema: { steps: [] },
    connect: async () => ({
      ok: true,
      value: {
        status: "connected",
        connectionId: ORIGIN.connectionId,
        devices: DEVICES,
      },
    }),
    disconnect: async () => ({ ok: true, value: undefined }),
    listDevices: async () => ({ ok: true, value: DEVICES }),
    readState: async (ref) => {
      reads.push(ref.key);
      if (gate) await gate;
      return nextRead;
    },
    applyState: async (ref, patch) => {
      applies.push({ key: ref.key, patch });
      // Default: echo the patch onto the last known state, the way a
      // well-behaved device reports its own view.
      return nextApply ?? { ok: true, value: { ...LIT, ...patch } };
    },
  };

  return {
    driver,
    reads,
    applies,
    setRead: (next: Result<LightState>) => {
      nextRead = next;
    },
    setApply: (next: Result<LightState> | undefined) => {
      nextApply = next;
    },
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
    holdApplies: () => {
      let release!: () => void;
      const applyGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      driver.applyState = async (ref, patch) => {
        applies.push({ key: ref.key, patch });
        await applyGate;
        return { ok: true, value: { ...LIT, ...patch } };
      };
      return () => {
        release();
      };
    },
  };
}

function idOf(key: string): string {
  return composeDeviceId(ORIGIN.pluginId, ORIGIN.connectionId, key);
}

/**
 * Run one cycle and let the limiter's spacing timers fire.
 *
 * `await coordinator.refresh(...)` on its own deadlocks under fake timers: the
 * cycle's second read is waiting on a `setTimeout` that only
 * `advanceTimersByTimeAsync` will fire, and the await never yields to it. So the
 * promise is started, the clock is advanced, and *then* it is awaited.
 */
async function refresh(target: Coordinator = coordinatorRef.current): Promise<void> {
  const done = target.refresh(ORIGIN.connectionId);
  await vi.advanceTimersByTimeAsync(1_000);
  await done;
}

/** Set by `beforeEach`, so `refresh()` can default to the suite's coordinator. */
const coordinatorRef: { current: Coordinator } = { current: undefined as never };

describe("createCoordinator", () => {
  let store: ReturnType<typeof createDevicesStore>;
  let stub: ReturnType<typeof stubDriver>;
  let coordinator: Coordinator;
  let hidden: boolean;
  let notify: (() => void) | undefined;

  const visibility: VisibilitySource = {
    hidden: () => hidden,
    subscribe: (onChange) => {
      notify = onChange;
      return () => {
        notify = undefined;
      };
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    store = createDevicesStore();
    stub = stubDriver();
    store.getState().sync(ORIGIN, DEVICES);
    coordinator = createCoordinator({
      devices: store,
      resolveDriver: (pluginId, driverId) =>
        pluginId === ORIGIN.pluginId && driverId === ORIGIN.driverId
          ? stub.driver
          : undefined,
      visibility,
    });
    coordinatorRef.current = coordinator;
  });

  afterEach(() => {
    coordinator.stop();
    vi.useRealTimers();
  });

  /* ---------------------------------------------------------------------- */
  /* Polling                                                               */
  /* ---------------------------------------------------------------------- */

  describe("watch", () => {
    it("reads every device in the connection on the first cycle", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.reads).toEqual(["1", "2"]);
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");
      expect(store.getState().byId[idOf("2")]?.status).toBe("idle");
    });

    it("spaces the reads within a cycle through the connection's limiter", async () => {
      // Two devices means two requests — `readState(ref)` takes one device and
      // the contract has no batch read. The point of one *timer* per connection
      // is that those requests are spaced rather than fired together.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.reads).toEqual(["1"]);
      await vi.advanceTimersByTimeAsync(125);
      expect(stub.reads).toEqual(["1", "2"]);
    });

    it("polls once per interval, not once per device", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      stub.reads.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.reads).toEqual(["1", "2"]);
    });

    it("does not poll while the window is hidden", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      stub.reads.length = 0;

      hidden = true;
      notify?.();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stub.reads).toEqual([]);

      hidden = false;
      notify?.();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.reads).toEqual(["1", "2"]);
    });

    it("records a read failure as a contract error when the driver is gone", async () => {
      const orphaned = createCoordinator({
        devices: store,
        resolveDriver: () => undefined,
        visibility,
      });
      orphaned.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      const entry = store.getState().byId[idOf("1")];
      expect(entry?.status).toBe("faulted");
      expect(entry?.error?.kind).toBe("contract");
      orphaned.stop();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Offline after N                                                       */
  /* ---------------------------------------------------------------------- */

  describe("consecutive failures", () => {
    /**
     * A coordinator that only polls when this test tells it to.
     *
     * The suite's default one cannot be used here: an all-failed cycle sets the
     * connection's backoff to ~1s, and `refresh()` advances the clock by 1s to
     * let the limiter's spacing timers fire — which also fires the scheduler's
     * retry and adds failures this test did not ask for. Pushing both the
     * interval and the backoff out to an hour makes the explicit refreshes the
     * only cycles that happen.
     */
    beforeEach(() => {
      coordinator.stop();
      coordinator = createCoordinator({
        devices: store,
        resolveDriver: () => stub.driver,
        policies: {
          fake: {
            pollIntervalMs: 3_600_000,
            backoff: { baseMs: 3_600_000, maxMs: 3_600_000, factor: 1, jitter: 0 },
          },
        },
        visibility,
      });
      coordinatorRef.current = coordinator;
    });

    it("keeps the last good state for the first two transport failures", async () => {
      // A single dropped packet is not evidence a light is unplugged. The entry
      // keeps `idle` and its last reading while the count builds, which is what
      // the threshold is for — `statusForError` would otherwise flip the card to
      // Offline on the first miss.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");

      stub.setRead({ ok: false, error: transportError() });
      await refresh();
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");
      expect(store.getState().byId[idOf("1")]?.state).toEqual(LIT);

      await refresh();
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");
    });

    it("marks the device offline on the third", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      stub.setRead({ ok: false, error: transportError() });

      for (let attempt = 0; attempt < 3; attempt += 1) {
        await refresh();
      }
      const entry = store.getState().byId[idOf("1")];
      expect(entry?.status).toBe("offline");
      expect(entry?.error?.kind).toBe("transport");
    });

    it("clears the count on a success, so the next miss starts over", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);

      stub.setRead({ ok: false, error: transportError() });
      await refresh();
      await refresh();

      stub.setRead({ ok: true, value: LIT });
      await refresh();
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");

      // Two more misses must not be enough — the counter was reset, so this
      // fails if the success only cleared the *status*.
      stub.setRead({ ok: false, error: transportError() });
      await refresh();
      await refresh();
      expect(store.getState().byId[idOf("1")]?.status).toBe("idle");
    });

    it("counts each device separately", async () => {
      // One unplugged bulb must not take its neighbours offline with it.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);

      stub.driver.readState = async (ref) => {
        stub.reads.push(ref.key);
        return ref.key === "1"
          ? { ok: false, error: transportError() }
          : { ok: true, value: LIT };
      };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await refresh();
      }
      expect(store.getState().byId[idOf("1")]?.status).toBe("offline");
      expect(store.getState().byId[idOf("2")]?.status).toBe("idle");
    });

    it("honours a per-plugin threshold", async () => {
      // The vendor seam, made observable: a cloud API behind a flaky uplink
      // wants a different N from a bulb on the LAN.
      const patient = createCoordinator({
        devices: store,
        resolveDriver: () => stub.driver,
        policies: { fake: { offlineAfter: 1 } },
        visibility,
      });
      stub.setRead({ ok: false, error: transportError() });
      await refresh(patient);
      // Nothing was watched, so `refresh` found no origin and did nothing.
      expect(store.getState().byId[idOf("1")]?.status).toBe("unknown");

      patient.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.getState().byId[idOf("1")]?.status).toBe("offline");
      patient.stop();
    });

    for (const kind of ["auth", "device", "capability-denied", "contract"] as const) {
      it(`reports a ${kind} error at once instead of counting it`, async () => {
        // Only `transport` is worth retrying. An `auth` error means the bridge
        // forgot us and the user has to re-pair; hiding that for three cycles
        // delays the one thing they can act on.
        coordinator.watch(ORIGIN);
        await vi.advanceTimersByTimeAsync(1_000);

        stub.setRead({ ok: false, error: errorOfKind(kind) });
        await refresh();
        const entry = store.getState().byId[idOf("1")];
        expect(entry?.status).toBe("faulted");
        expect(entry?.error?.kind).toBe(kind);
      });
    }
  });

  /* ---------------------------------------------------------------------- */
  /* Writing                                                               */
  /* ---------------------------------------------------------------------- */

  describe("apply", () => {
    it("debounces a drag into one write with the last value", async () => {
      for (const brightness of [0.2, 0.4, 0.6, 0.8]) {
        coordinator.apply(idOf("1"), { brightness });
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.applies).toHaveLength(1);
      expect(stub.applies[0]?.patch.brightness).toBeCloseTo(0.8);
    });

    it("sends the model's normalised patch, not the caller's", async () => {
      // Brightness is 0-1 by contract, so 4 is nonsense and the model clamps it
      // before the optimistic write. Asserted on what the driver was handed —
      // the store clamps too, so a store assertion would pass either way.
      coordinator.apply(idOf("1"), { brightness: 4 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.applies[0]?.patch.brightness).toBeLessThanOrEqual(1);
    });

    it("confirms a write the device agrees with", async () => {
      // Read first, deliberately. With no prior state `beginApply` merges onto
      // the neutral base `{ on: false, brightness: 1 }`, so the optimistic
      // value carries `brightness: 1` and the device's own `0.5` reads as a
      // disagreement — `reconciled-different`, correctly. "Confirmed" is only
      // meaningful about a device whose state was known.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);

      coordinator.apply(idOf("1"), { on: true });
      await vi.advanceTimersByTimeAsync(1_000);
      const entry = store.getState().byId[idOf("1")];
      expect(entry?.status).toBe("confirmed");
      expect(entry?.state?.on).toBe(true);
    });

    it("reports a failed write immediately, without counting it", async () => {
      // The user pressed something. If it did not work they need to know now,
      // not on the third attempt — the suppression is for polls only.
      stub.setApply({ ok: false, error: transportError() });
      coordinator.apply(idOf("1"), { on: true });
      await vi.advanceTimersByTimeAsync(1_000);
      const entry = store.getState().byId[idOf("1")];
      expect(entry?.status).toBe("offline");
      expect(entry?.error?.kind).toBe("transport");
    });

    it("faults a device whose driver is gone rather than stranding it", async () => {
      const orphaned = createCoordinator({
        devices: store,
        resolveDriver: () => undefined,
        visibility,
      });
      orphaned.apply(idOf("1"), { on: true });
      await vi.advanceTimersByTimeAsync(1_000);
      const entry = store.getState().byId[idOf("1")];
      expect(entry?.status).toBe("faulted");
      expect(entry?.error?.kind).toBe("contract");
      orphaned.stop();
    });

    it("ignores a device the store does not have", async () => {
      expect(() => {
        coordinator.apply("nobody", { on: true });
      }).not.toThrow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.applies).toEqual([]);
    });

    it("clears an accumulated failure count on a successful write", async () => {
      // A write that worked proves the connection is up. Without this a device
      // that missed twice, then was driven successfully, would go offline on
      // its next single dropped poll.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      stub.setRead({ ok: false, error: transportError() });
      await refresh();
      await refresh();

      coordinator.apply(idOf("1"), { on: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.getState().byId[idOf("1")]?.status).toBe("confirmed");

      await refresh();
      expect(store.getState().byId[idOf("1")]?.status).toBe("confirmed");
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Polls and writes racing                                               */
  /* ---------------------------------------------------------------------- */

  describe("a poll meeting a write", () => {
    it("does not let an all-skipped cycle clear a real backoff", async () => {
      // The accounting behind the skip. A device with a write in flight is
      // *skipped*, not attempted — so a cycle in which every device was skipped
      // reports `attempted: 0`, which the scheduler reads as "told us nothing".
      //
      // Counting skips as attempts instead reports `failed: 0` out of
      // `attempted: 2`, which reads as a **success** and resets the
      // connection's failure count. A bridge that is genuinely down would then
      // have its backoff wiped every time the user touched a slider, and go
      // back to asking at the full interval.
      //
      // The two delays are pushed far apart on purpose — a flat 1s backoff
      // against a 50s interval — so "still backing off" and "reset to the
      // interval" cannot be confused by a timing coincidence. That is the
      // mistake that let a mutation survive the scheduler's own backoff test.
      const paced = createCoordinator({
        devices: store,
        resolveDriver: () => stub.driver,
        policies: {
          fake: {
            pollIntervalMs: 50_000,
            backoff: { baseMs: 1_000, maxMs: 1_000, factor: 1, jitter: 0 },
          },
        },
        visibility,
      });
      stub.setRead({ ok: false, error: transportError() });

      // Cycle 1: every read fails, so the connection is now backing off at 1s.
      paced.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(500);
      expect(stub.reads.length).toBeGreaterThan(0);

      // Both devices get a write, held open, so they are busy from the moment
      // of the push — which makes cycle 2 skip everything.
      const releaseApplies = stub.holdApplies();
      paced.apply(idOf("1"), { on: true });
      paced.apply(idOf("2"), { on: true });
      stub.reads.length = 0;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.reads).toEqual([]);

      // Writes done, devices free again. The next cycle's timing is the whole
      // question: 1s if the skipped cycle left the backoff alone, 50s if it
      // cleared it.
      releaseApplies();
      await vi.advanceTimersByTimeAsync(0);
      stub.reads.length = 0;
      await vi.advanceTimersByTimeAsync(1_100);
      expect(stub.reads.length).toBeGreaterThan(0);

      paced.stop();
    });

    it("skips a device with a write waiting rather than spending a request", async () => {
      // The read would be dropped by `settlePoll` anyway, so issuing it would
      // burn a slot in the connection's budget to produce a discarded result.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      stub.reads.length = 0;

      coordinator.apply(idOf("1"), { brightness: 0.9 });
      await refresh();
      expect(stub.reads).toEqual(["2"]);
    });

    it("does not let a poll overwrite a newer intent", async () => {
      // The revision check in the model doing its job through the coordinator:
      // a read issued before the user acted must not land on top of them.
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);

      const release = stub.hold();
      stub.setRead({ ok: true, value: { on: false, brightness: 0.1 } });
      const polling = coordinator.refresh(ORIGIN.connectionId);
      await vi.advanceTimersByTimeAsync(0);

      // The user acts while the read is in flight.
      coordinator.apply(idOf("1"), { brightness: 0.9 });
      await vi.advanceTimersByTimeAsync(1_000);

      release();
      // Advance *then* await: the cycle's second read is still behind a spacing
      // timer, so awaiting first would deadlock against the fake clock.
      await vi.advanceTimersByTimeAsync(1_000);
      await polling;

      const entry = store.getState().byId[idOf("1")];
      expect(entry?.state?.brightness).toBeCloseTo(0.9);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Teardown                                                             */
  /* ---------------------------------------------------------------------- */

  describe("unwatch", () => {
    it("stops polling the connection", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      coordinator.unwatch(ORIGIN);
      stub.reads.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stub.reads).toEqual([]);
    });

    it("abandons an in-flight cycle quietly instead of rejecting", async () => {
      // `clear` rejects the queued poll, and that rejection used to propagate
      // out of `runCycle` — which the scheduler documents as never rejecting —
      // and escape as an unhandled rejection whenever a connection was
      // unwatched mid-cycle. Reproduced intermittently in CI before it was
      // understood, which is why it is pinned here.
      const held = stub.hold();
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(0);

      coordinator.unwatch(ORIGIN);
      held();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.getState().byId[idOf("1")]).toBeDefined();
    });

    it("issues no further reads once the connection is unwatched", async () => {
      // Held by the `watched.has` check at the top of the cycle loop, verified
      // by mutation: removing that check fails this test. Worth asserting from
      // the outside anyway — "a deleted connection stops being contacted" is
      // the property, and which guard delivers it is an implementation detail
      // that has already changed once.
      const held = stub.hold();
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.reads).toEqual(["1"]);

      coordinator.unwatch(ORIGIN);
      held();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(stub.reads).toEqual(["1"]);
    });

    it("does not strand a queued write when the connection closes", async () => {
      // `beginApply` has already moved the device to `pending`. Clearing the
      // limiter rejects the queued task, and without settling that the card
      // spins for ever with no write in flight to answer it — the stranding
      // `abandonPending` exists for, reached from the queue instead of from a
      // driver.
      //
      // Two devices, so the first write occupies the limiter and the second is
      // still queued when `unwatch` clears it.
      const releaseApplies = stub.holdApplies();
      coordinator.watch(ORIGIN);
      coordinator.apply(idOf("1"), { on: true });
      coordinator.apply(idOf("2"), { on: true });
      await vi.advanceTimersByTimeAsync(200);
      expect(store.getState().byId[idOf("2")]?.status).toBe("pending");

      coordinator.unwatch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);

      const stranded = store.getState().byId[idOf("2")];
      expect(stranded?.status).not.toBe("pending");
      expect(stranded?.pendingRevision).toBeUndefined();
      expect(stranded?.error?.kind).toBe("transport");

      releaseApplies();
    });

    it("drops a queued write rather than sending it to a closed connection", async () => {
      coordinator.watch(ORIGIN);
      coordinator.apply(idOf("1"), { on: true });
      coordinator.unwatch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stub.applies).toEqual([]);
    });
  });

  describe("stop", () => {
    it("stops everything", async () => {
      coordinator.watch(ORIGIN);
      await vi.advanceTimersByTimeAsync(1_000);
      coordinator.stop();
      stub.reads.length = 0;
      coordinator.apply(idOf("1"), { on: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stub.reads).toEqual([]);
      expect(stub.applies).toEqual([]);
    });
  });
});
