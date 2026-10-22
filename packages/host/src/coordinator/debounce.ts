/**
 * Turning a slider drag into as few writes as the device needs.
 *
 * A drag produces a value every animation frame — sixty a second, most of them
 * already stale by the time the previous one reaches the bulb. This module is
 * what stands between that and the network, and the plan's criterion names three
 * distinct behaviours it has to have. They interact, so it is worth separating
 * them:
 *
 * | Behaviour | What it means here |
 * | --- | --- |
 * | Trailing-edge debounce | The *first* write waits `waitMs` after the last input, so a flick sends once. |
 * | Coalescing | Intents that arrive while waiting merge field-by-field into one patch. |
 * | In-flight suppression | While a write is out, nothing new is sent; the newest intent is held. |
 *
 * # Why the debounce only governs the first write
 *
 * Once a write is in flight and the user is still moving, the natural reading of
 * "debounced" — wait another `waitMs` of quiet after each round trip — makes the
 * control feel worse, not better: every send is delayed by a round trip *plus*
 * 100ms of deliberate stalling, and a continuous drag never reaches a quiet
 * moment, so nothing is sent until the user's hand stops.
 *
 * So after the first write, this follows the device instead of the clock: when a
 * write completes and a newer intent is waiting, it goes out immediately. The
 * rate is then bounded by whichever is slower, the device's own latency or the
 * connection's limiter — both of which are real constraints, unlike a fixed
 * 100ms. The result is a control that tracks the finger and a device that is
 * never asked for two things at once.
 *
 * # Last value wins, and why coalescing is field-by-field
 *
 * `{ brightness: 0.4 }` followed by `{ on: true }` must send both, not just the
 * second — they came from two different controls and the user meant both. But
 * `{ brightness: 0.4 }` followed by `{ brightness: 0.9 }` must send only 0.9.
 * Field-by-field merge with the newer value winning gives both, which plain
 * "keep the last patch" does not.
 *
 * # What is deliberately not here
 *
 * No revision handling and no store writes. `sendPatch` is a callback, and the
 * caller — `coordinator/index.ts` — is the one that owns `beginApply`/
 * `settleApply` and the revision they hand each other. Doing it here would put
 * two things in one module that fail for unrelated reasons.
 */

import type { LightStatePatch } from "@monkideck/plugin-api";

/** 100ms, per the plan. Long enough to swallow a frame-rate drag, short enough
 *  that a single click does not feel like it was ignored. */
export const DEFAULT_DEBOUNCE_MS = 100;

/**
 * Merge two patches, newer fields winning.
 *
 * Field-by-field with `??`, not `{ ...older, ...newer }`. Under
 * `exactOptionalPropertyTypes` a caller can still construct
 * `{ brightness: undefined }` — the type permits it and JSON round-trips
 * produce it — and a spread would let that erase a real value from `older`. That
 * is the one case where "newer wins" is wrong: an absent field means "leave
 * alone" everywhere else in the model, so it must mean that here too.
 */
export function mergePatches(
  older: LightStatePatch,
  newer: LightStatePatch,
): LightStatePatch {
  const on = newer.on ?? older.on;
  const brightness = newer.brightness ?? older.brightness;
  const color = newer.color ?? older.color;

  // Conditional spread rather than assignment, so an absent field stays absent
  // instead of becoming a present `undefined`. `exactOptionalPropertyTypes`
  // makes the distinction real, and the model relies on it: `mergePatch` reads
  // `patch.on ?? base.on`, and the host's boundary walk rejects an `undefined`
  // value. Same shape as `makeEntry` in model/device.ts, for the same reason.
  return {
    ...(on === undefined ? {} : { on }),
    ...(brightness === undefined ? {} : { brightness }),
    ...(color === undefined ? {} : { color }),
  };
}

export type SendPatch = (id: string, patch: LightStatePatch) => Promise<void>;

export type CommandQueueOptions = {
  readonly waitMs?: number;
  /**
   * Perform one write. Must not reject — a rejection here would leave the
   * device's slot marked in-flight for ever and silently stop accepting input,
   * which is the worst available failure mode. The coordinator's `sendPatch`
   * settles errors into the store and resolves.
   */
  readonly send: SendPatch;
};

export type CommandQueue = {
  /** Record an intent. Returns immediately; the write happens later. */
  push(id: string, patch: LightStatePatch): void;
  /** Is anything queued or in flight for this device? */
  busy(id: string): boolean;
  /** Drop everything queued for one device, e.g. when it disappears. */
  forget(id: string): void;
  /** Drop everything, for teardown. Does not cancel a write already in flight. */
  stop(): void;
};

type Slot = {
  /** The newest intent not yet sent, merged. Absent means nothing waiting. */
  queued?: LightStatePatch;
  timer?: ReturnType<typeof setTimeout>;
  inFlight: boolean;
};

export function createCommandQueue(options: CommandQueueOptions): CommandQueue {
  const waitMs = options.waitMs ?? DEFAULT_DEBOUNCE_MS;
  const slots = new Map<string, Slot>();
  let stopped = false;

  const slotFor = (id: string): Slot => {
    const existing = slots.get(id);
    if (existing) return existing;
    const created: Slot = { inFlight: false };
    slots.set(id, created);
    return created;
  };

  /** Send whatever is queued, if anything, and chain the next send after it. */
  const flush = (id: string): void => {
    const slot = slots.get(id);
    if (!slot || stopped) return;
    if (slot.inFlight) return;
    const patch = slot.queued;
    if (patch === undefined) return;

    delete slot.queued;
    slot.inFlight = true;

    void options.send(id, patch).then(
      () => {
        slot.inFlight = false;
        // Immediately, not after another `waitMs` — see the header. If nothing
        // arrived during the round trip this is a no-op and the slot goes idle.
        flush(id);
      },
      () => {
        // `send` is documented as never rejecting, so reaching here means the
        // coordinator has a bug. Clearing the flag anyway is the difference
        // between one lost write and a control that is dead until restart.
        slot.inFlight = false;
        flush(id);
      },
    );
  };

  return {
    push: (id, patch) => {
      if (stopped) return;
      const slot = slotFor(id);
      slot.queued =
        slot.queued === undefined ? patch : mergePatches(slot.queued, patch);

      // In flight: nothing to schedule, because the completion handler will
      // pick this up — that is what makes the suppression "hold the newest"
      // rather than "drop what arrived".
      //
      // This early return is an optimisation, not the mechanism. `flush` refuses
      // to send while `inFlight` regardless, so deleting this line changes no
      // observable behaviour — it only arms a timer that will fire and find
      // nothing to do. Verified by mutation: removing it survives the suite,
      // correctly. Kept because arming a pointless timer on every frame of a
      // drag is exactly the waste this module exists to avoid.
      if (slot.inFlight) return;

      if (slot.timer !== undefined) clearTimeout(slot.timer);
      slot.timer = setTimeout(() => {
        delete slot.timer;
        flush(id);
      }, waitMs);
    },

    busy: (id) => {
      const slot = slots.get(id);
      if (!slot) return false;
      return slot.inFlight || slot.queued !== undefined;
    },

    forget: (id) => {
      const slot = slots.get(id);
      if (!slot) return;
      if (slot.timer !== undefined) clearTimeout(slot.timer);
      slots.delete(id);
    },

    stop: () => {
      stopped = true;
      for (const slot of slots.values()) {
        if (slot.timer !== undefined) clearTimeout(slot.timer);
      }
      slots.clear();
    },
  };
}
