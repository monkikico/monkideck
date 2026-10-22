/**
 * The device store: a thin Zustand shell over `model/device.ts`.
 *
 * Every rule about ordering, reconciliation and tolerance lives in the model and
 * is tested there without a store. What is left here is bookkeeping — keeping a
 * map and a display order in step with what drivers report — plus the one thing
 * a store is actually for: notifying React when a single device changes, and
 * **only** the components that care about that device.
 *
 * # Structural sharing is the whole re-render story
 *
 * `byId[a]` changing must leave `byId[b]` and `order` reference-identical, or
 * every device card re-renders on every poll of any device. Three things make
 * that true and all are deliberate:
 *
 * 1. **Immer.** `produce` gives structural sharing for free: a new `byId` and a
 *    new entry for the changed id, with every sibling keeping its identity.
 *    Auto-freeze also turns accidental in-place mutation into a thrown error
 *    rather than a silent desync from React.
 * 2. **`order` is stored, not derived.** `Object.keys(byId)` would allocate a
 *    fresh array on every read, so a selector returning it would report a change
 *    every time and re-render the list forever. It is also only reassigned when
 *    the contents actually differ — see `sync`.
 * 3. **A non-change notifies nobody.** The model returns the *identical* entry
 *    object when it drops a stale result, and re-assigning a value Immer already
 *    holds is not a modification — so `produce` returns the same state and
 *    Zustand's `Object.is` check stops there. This is the model's identity
 *    discipline doing the work, not a guard here; see `replace`.
 *
 * # Immer, but not `zustand/middleware/immer`
 *
 * The plan asked for the middleware. It cannot be used here, and the reason is
 * worth recording because it looks like a mistake otherwise: the middleware's
 * type has to compute `Draft<DevicesStore>`, which recurses through
 * `PluginError.detail` into `JsonObject` — a **deliberately recursive** type in
 * the contract (`{ [k: string]: JsonValue }` where `JsonValue` includes
 * `JsonObject`). Stacked on zustand's mutator generics that exceeds
 * TypeScript's instantiation depth: `error TS2589`.
 *
 * Calling `produce` directly stays comfortably under the limit — verified by
 * probe, not assumed — and loses nothing: structural sharing and auto-freeze are
 * `produce`'s doing, not the middleware's. The alternative was casting the store
 * type to `any`, which would have bought syntax sugar at the price of type
 * safety in the one file that mediates every device update.
 *
 * # A factory, not just a singleton
 *
 * `createDevicesStore()` exists so tests get an isolated store instead of
 * sharing module state and needing a reset hook. `devicesStore` is the app's
 * single instance, and the hooks bind to it.
 */

import { castDraft, produce } from "immer";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import type {
  DriverDevice,
  LightStatePatch,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import { contractError } from "../boundary.js";
import {
  abandonPending,
  beginApply as beginApplyModel,
  initialEntry,
  settleApply as settleApplyModel,
  settlePoll as settlePollModel,
  type BeginApply,
  type DeviceEntry,
  type ReadOutcome,
} from "../model/device.js";
import { toDeviceDescriptors } from "../registry.js";

/** Where a set of devices came from. Matches `toDeviceDescriptors`. */
export type DeviceOrigin = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly connectionId: string;
};

export type DevicesState = {
  byId: Record<string, DeviceEntry>;
  /** Display order. Stable across re-listing; new devices append. */
  order: string[];
};

export type DevicesActions = {
  /**
   * Reconcile one connection's device list.
   *
   * Devices that persist keep their state, status and revision — a re-list is
   * not a reason to forget that a light is on. Devices that vanish are removed.
   */
  sync(origin: DeviceOrigin, devices: readonly DriverDevice[]): void;
  /** Forget everything from one connection, e.g. on disconnect. */
  removeConnection(pluginId: string, connectionId: string): void;
  /**
   * Record a local intent optimistically.
   *
   * Returns the revision and the **normalised** patch to send to the driver.
   * `Err` leaves the store untouched, so a rejected intent cannot strand a
   * device in `pending`.
   */
  beginApply(id: string, patch: LightStatePatch): Result<BeginApply>;
  settleApply(id: string, revision: number, outcome: ReadOutcome): void;
  settlePoll(id: string, revision: number, outcome: ReadOutcome): void;
  /** Give up on an in-flight write that will never settle. */
  abandon(id: string, error: PluginError): void;
};

export type DevicesStore = DevicesState & DevicesActions;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Would replacing this descriptor change anything a component renders?
 *
 * `toDeviceDescriptors` builds fresh objects on every call, so without this
 * every re-list would replace every entry and re-render every card — exactly
 * the behaviour the granular selectors exist to avoid. Compared field by field
 * rather than with `JSON.stringify`, which is both slower and sensitive to key
 * order.
 */
function sameDescriptor(a: DeviceEntry["descriptor"], b: DeviceEntry["descriptor"]) {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.model === b.model &&
    a.driverId === b.driverId &&
    a.supports.brightness === b.supports.brightness &&
    a.supports.color === b.supports.color &&
    a.supports.ct?.minK === b.supports.ct?.minK &&
    a.supports.ct?.maxK === b.supports.ct?.maxK
  );
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

export function createDevicesStore(): StoreApi<DevicesStore> {
  return createStore<DevicesStore>()((set, get) => {
    /**
     * Replace one entry.
     *
     * No "did it change?" guard, deliberately. The model returns the **identical
     * object** when it drops a stale result, and Immer's proxy ignores an
     * assignment of a value already `===` what is there — so `produce` returns
     * the same state, Zustand's `Object.is` check sees no change, and no
     * subscriber is notified. An explicit early return here was tried and is
     * redundant: mutating it away changed no observable behaviour, which is what
     * a dead branch looks like. The property is asserted in
     * `__tests__/useDevices.test.tsx`, so this dependency on Immer's behaviour is
     * pinned rather than assumed.
     */
    const replace = (id: string, next: DeviceEntry): void => {
      set((state) =>
        produce(state, (draft) => {
          draft.byId[id] = castDraft(next);
        }),
      );
    };

    return {
      byId: {},
      order: [],

      sync: (origin, devices) => {
        const descriptors = toDeviceDescriptors(origin, devices);
        const listed = new Set(descriptors.map((descriptor) => descriptor.id));

        set((state) =>
          produce(state, (draft) => {
            for (const descriptor of descriptors) {
              const existing = draft.byId[descriptor.id];
              if (!existing) {
                draft.byId[descriptor.id] = castDraft(initialEntry(descriptor));
                continue;
              }
              // Only touch the entry when something actually changed, or the
              // whole list re-renders on every re-list.
              if (!sameDescriptor(existing.descriptor, descriptor)) {
                existing.descriptor = castDraft(descriptor);
              }
            }

            // Devices this connection no longer reports. Scoped to the
            // connection: another plugin's devices are none of this call's
            // business, and a Hue re-list must not drop the Key Light.
            for (const [id, entry] of Object.entries(draft.byId)) {
              const fromHere =
                entry.descriptor.pluginId === origin.pluginId &&
                entry.descriptor.connectionId === origin.connectionId;
              if (fromHere && !listed.has(id)) delete draft.byId[id];
            }

            // Existing devices keep their positions; new ones append in the
            // order the driver listed them. Re-listing must not reshuffle the UI
            // under the user's cursor.
            const survivors = draft.order.filter((id) => draft.byId[id] !== undefined);
            const known = new Set(survivors);
            const added = descriptors
              .map((descriptor) => descriptor.id)
              .filter((id) => !known.has(id));
            const next = [...survivors, ...added];
            if (!sameOrder(draft.order, next)) draft.order = next;
          }),
        );
      },

      removeConnection: (pluginId, connectionId) => {
        set((state) =>
          produce(state, (draft) => {
            for (const [id, entry] of Object.entries(draft.byId)) {
              if (
                entry.descriptor.pluginId === pluginId &&
                entry.descriptor.connectionId === connectionId
              ) {
                delete draft.byId[id];
              }
            }
            const next = draft.order.filter((id) => draft.byId[id] !== undefined);
            if (!sameOrder(draft.order, next)) draft.order = next;
          }),
        );
      },

      beginApply: (id, patch) => {
        const entry = get().byId[id];
        if (!entry) {
          return {
            ok: false,
            error: contractError(`unknown device ${JSON.stringify(id)}`),
          };
        }
        const begun = beginApplyModel(entry, patch);
        if (!begun.ok) return begun;
        replace(id, begun.value.entry);
        return begun;
      },

      // The three settle actions share a shape: read the current entry from
      // `get()` — a finished, frozen object rather than a draft — hand it to the
      // model, and write back only if the model produced something new. Reading
      // outside `produce` keeps draft proxies out of the model entirely.
      settleApply: (id, revision, outcome) => {
        const entry = get().byId[id];
        if (!entry) return;
        replace(id, settleApplyModel(entry, revision, outcome));
      },

      settlePoll: (id, revision, outcome) => {
        const entry = get().byId[id];
        if (!entry) return;
        replace(id, settlePollModel(entry, revision, outcome));
      },

      abandon: (id, error) => {
        const entry = get().byId[id];
        if (!entry) return;
        replace(id, abandonPending(entry, error));
      },
    };
  });
}

/** The app's single store. Tests should use `createDevicesStore()` instead. */
export const devicesStore = createDevicesStore();

/* -------------------------------------------------------------------------- */
/* React bindings                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Subscribe to a slice of the store.
 *
 * Prefer the narrow hooks below. A component selecting the whole `byId` map
 * re-renders whenever any device changes, which is precisely what this design
 * is arranged to avoid.
 */
export function useDevices<T>(selector: (state: DevicesStore) => T): T {
  return useStore(devicesStore, selector);
}

/** The display order. Reference-stable while the set of devices is unchanged. */
export function useDeviceIds(): readonly string[] {
  return useDevices((state) => state.order);
}

/** One device. Changes only when that device changes. */
export function useDevice(id: string): DeviceEntry | undefined {
  return useDevices((state) => state.byId[id]);
}

/**
 * The actions, **without subscribing**.
 *
 * Deliberately not a hook. Actions are created once and never change, so a
 * component that only dispatches has nothing to subscribe to — and a
 * `useDevices((state) => state)` selector would re-render it on every state
 * change anywhere, which is the opposite of what this module is arranged to do.
 */
export function deviceActions(): DevicesActions {
  return devicesStore.getState();
}
