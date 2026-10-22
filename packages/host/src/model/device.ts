/**
 * The optimistic-apply state machine, as pure functions on one device.
 *
 * No Zustand here, and no React. `store/useDevices.ts` is a thin shell around
 * these; everything interesting is testable by calling a function and looking at
 * what came back. That split is the reason the reconciliation rules below can be
 * exercised exhaustively instead of through a rendered component.
 *
 * # The problem: three actors write to one device's state
 *
 * The user drags a slider, an `applyState` call returns, and a poll lands — all
 * asynchronously, all with different latencies, all claiming to know the
 * device's state. Without an ordering rule the last one to arrive wins, which is
 * visibly wrong: the slider snaps back to where it was two seconds ago because a
 * poll issued before the drag finally returned.
 *
 * # The rule: a monotonic revision, bumped by local intent only
 *
 * Every local intent — every `beginApply` — increments `revision`. Anything that
 * arrives from the device carries the revision it was **issued at**, and is
 * accepted only if that still matches. Two distinct races follow, and they need
 * two distinct checks:
 *
 * | Race                                                        | Caught by            |
 * | ----------------------------------------------------------- | -------------------- |
 * | Read issued *before* the user acted, returning after         | `revision` mismatch  |
 * | Read issued *after* the user acted, returning before the write settles | `pendingRevision` set |
 *
 * The second is the one the plan's criterion names, and the revision check alone
 * does not catch it: such a poll carries the *current* revision and would
 * otherwise overwrite the optimistic value with a pre-write reading.
 *
 * # Why `confirmed` and `reconciled-different` are separate resting states
 *
 * Both mean "the write completed", so a single `idle` would be simpler. They are
 * kept apart because the UI has to say something different: a confirmed write
 * needs no comment, while a device that answered with a *different* value has
 * silently overridden the user and the control is about to jump. Telling those
 * apart is the whole reason `applyState` returns the device's own state rather
 * than `void`.
 *
 * "Different", crucially, is judged with `units.ts` tolerances rather than by
 * equality — see `sameLightState`.
 */

import type {
  DeviceDescriptor,
  LightColor,
  LightState,
  LightStatePatch,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import { normalisePatch, normaliseState, type Adjustment } from "./normalise.js";
import { sameBrightness, sameHue, sameKelvin } from "./units.js";

/* -------------------------------------------------------------------------- */
/* Shape                                                                      */
/* -------------------------------------------------------------------------- */

export type DeviceStatus =
  /** Never successfully read. The UI shows controls disabled. */
  | "unknown"
  /** Resting, and the last state came from the device. */
  | "idle"
  /** A write is in flight; `state` is what we asked for, not what is confirmed. */
  | "pending"
  /** The write completed and the device agreed. */
  | "confirmed"
  /** The write completed and the device reported something else. */
  | "reconciled-different"
  /** Unreachable. Distinct from `faulted` because it is expected and transient. */
  | "offline"
  /** The driver misbehaved, or the device refused. */
  | "faulted";

export type DeviceEntry = {
  readonly descriptor: DeviceDescriptor;
  readonly status: DeviceStatus;
  /** Best current belief. Optimistic while `status` is `pending`. */
  readonly state?: LightState;
  /** Monotonic, bumped by local intent only. Never by anything the device says. */
  readonly revision: number;
  /** Set while a write is in flight, to the revision it was issued at. */
  readonly pendingRevision?: number;
  /** Why it is `offline` or `faulted`. Kept so the UI can branch on `kind`. */
  readonly error?: PluginError;
  /** What the model changed on the way through. Never an error; see normalise.ts. */
  readonly adjustments: readonly Adjustment[];
};

/** What came back from `readState` or `applyState`. `state` is untrusted. */
export type ReadOutcome =
  | { readonly kind: "state"; readonly state: unknown }
  | { readonly kind: "failed"; readonly error: PluginError };

export function initialEntry(descriptor: DeviceDescriptor): DeviceEntry {
  return { descriptor, status: "unknown", revision: 0, adjustments: [] };
}

/**
 * Build an entry, omitting the optional fields that are absent.
 *
 * Every transition below wants to say "and clear the error", which the obvious
 * `{ ...entry, error: undefined }` cannot express: under
 * `exactOptionalPropertyTypes`, an optional field is either present with a value
 * or absent, and an explicit `undefined` is neither. That distinction is not
 * pedantry here — an `error: undefined` key would survive `JSON.stringify` as
 * nothing but would fail the host's own boundary walk, and `"error" in entry`
 * would answer `true` for a device with no error.
 *
 * So the transitions pass `undefined` to *this* function, whose parameter type
 * permits it, and it decides presence. Same shape as `toManifest` in
 * manifest-schema.ts, for the same reason.
 */
function makeEntry(fields: {
  readonly descriptor: DeviceDescriptor;
  readonly status: DeviceStatus;
  readonly revision: number;
  readonly adjustments: readonly Adjustment[];
  readonly state?: LightState | undefined;
  readonly pendingRevision?: number | undefined;
  readonly error?: PluginError | undefined;
}): DeviceEntry {
  return {
    descriptor: fields.descriptor,
    status: fields.status,
    revision: fields.revision,
    adjustments: fields.adjustments,
    ...(fields.state === undefined ? {} : { state: fields.state }),
    ...(fields.pendingRevision === undefined
      ? {}
      : { pendingRevision: fields.pendingRevision }),
    ...(fields.error === undefined ? {} : { error: fields.error }),
  };
}

/* -------------------------------------------------------------------------- */
/* State algebra                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Apply a patch to a state. Absent patch fields mean "leave alone".
 *
 * The `undefined` base is reachable only when the UI acts on a device whose
 * first read has not landed — rare, but real when a connection has just been
 * added. `{ on: false, brightness: 1 }` is the neutral base: nothing is invented
 * about colour, which stays absent until the device reports some.
 */
export function mergePatch(
  state: LightState | undefined,
  patch: LightStatePatch,
): LightState {
  const base: LightState = state ?? { on: false, brightness: 1 };
  const color: LightColor | undefined = patch.color ?? base.color;
  return {
    on: patch.on ?? base.on,
    brightness: patch.brightness ?? base.brightness,
    ...(color === undefined ? {} : { color }),
  };
}

function sameColor(a: LightColor | undefined, b: LightColor | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.mode === "ct" && b.mode === "ct") return sameKelvin(a.kelvin, b.kelvin);
  if (a.mode === "hsv" && b.mode === "hsv") {
    return sameHue(a.h, b.h) && sameBrightness(a.s, b.s) && sameBrightness(a.v, b.v);
  }
  return false;
}

/**
 * Do these two states describe the same device setting?
 *
 * **Not deep equality.** Devices quantise: ask an Elgato for 7000 K and it
 * answers 6993 K, because mired 143 is the nearest thing it can represent. With
 * `===` that reads as "the device disagreed" on every write forever, and
 * `confirmed` becomes unreachable. The tolerances come from `units.ts` and are
 * expressed in the devices' own integer units.
 */
export function sameLightState(a: LightState, b: LightState): boolean {
  return (
    a.on === b.on &&
    sameBrightness(a.brightness, b.brightness) &&
    sameColor(a.color, b.color)
  );
}

/**
 * Which status an error implies.
 *
 * Only `transport` means "offline" — the request did not complete, and the
 * coordinator should back off and retry. Everything else is a state the device
 * or the driver put us in, and retrying it just burns the rate limit. The error
 * itself is kept on the entry, so the UI can still distinguish `auth`
 * ("re-pair") from `device` ("show the message") without a status per kind.
 */
export function statusForError(error: PluginError): DeviceStatus {
  return error.kind === "transport" ? "offline" : "faulted";
}

/* -------------------------------------------------------------------------- */
/* Transitions                                                                */
/* -------------------------------------------------------------------------- */

export type BeginApply = {
  readonly entry: DeviceEntry;
  /** Pass back to `settleApply`, and to `settlePoll` for reads issued after. */
  readonly revision: number;
  /** Normalised and clamped. **Send this to the driver, not the caller's patch.** */
  readonly patch: LightStatePatch;
};

/**
 * Record a local intent and move to `pending`.
 *
 * The patch is normalised **before** the optimistic write, so a request for
 * 9000 K on a 6993 K light shows the slider settling at 6993 immediately rather
 * than displaying 9000 and jumping when the device answers.
 *
 * Returns `Err` when the patch is unusable or has nothing this device can do —
 * the entry is left untouched, so a rejected intent cannot strand a device in
 * `pending` with no write in flight.
 */
export function beginApply(
  entry: DeviceEntry,
  patch: LightStatePatch,
): Result<BeginApply> {
  const normalised = normalisePatch(patch, entry.descriptor.supports);
  if (!normalised.ok) return normalised;

  const revision = entry.revision + 1;
  return {
    ok: true,
    value: {
      revision,
      patch: normalised.value.patch,
      entry: makeEntry({
        descriptor: entry.descriptor,
        status: "pending",
        state: mergePatch(entry.state, normalised.value.patch),
        revision,
        pendingRevision: revision,
        adjustments: normalised.value.adjustments,
        // Cleared: a new intent supersedes the previous failure, and leaving a
        // stale error would keep an offline badge on a device that just worked.
        error: undefined,
      }),
    },
  };
}

/**
 * Settle a write issued at `revision`.
 *
 * A stale revision is ignored **entirely**, including its `pendingRevision`:
 * a newer intent is in flight and owns that field now. Clearing it here would
 * let the next poll overwrite the newer optimistic value.
 */
export function settleApply(
  entry: DeviceEntry,
  revision: number,
  outcome: ReadOutcome,
): DeviceEntry {
  if (revision !== entry.revision) return entry;

  if (outcome.kind === "failed") {
    return makeEntry({
      ...entry,
      status: statusForError(outcome.error),
      error: outcome.error,
      pendingRevision: undefined,
    });
  }

  const normalised = normaliseState(
    outcome.state,
    entry.descriptor.supports,
    "applied",
  );
  if (!normalised.ok) {
    return makeEntry({
      ...entry,
      status: "faulted",
      error: normalised.error,
      pendingRevision: undefined,
    });
  }

  const confirmed =
    entry.state !== undefined && sameLightState(entry.state, normalised.value.state);

  return makeEntry({
    ...entry,
    // The device's own view wins either way — it is the one that is true. The
    // status is what tells the UI whether the user's request survived.
    state: normalised.value.state,
    status: confirmed ? "confirmed" : "reconciled-different",
    error: undefined,
    pendingRevision: undefined,
    adjustments: [...entry.adjustments, ...normalised.value.adjustments],
  });
}

/**
 * Settle a read issued at `revision`.
 *
 * Dropped in two cases, and both are the plan's "a poll landing mid-flight does
 * not clobber a newer optimistic value":
 *
 * 1. `revision` is stale — the user acted after this read was issued.
 * 2. A write is in flight — this read may predate it even at the same revision,
 *    and the write's own return value is the authoritative answer.
 */
export function settlePoll(
  entry: DeviceEntry,
  revision: number,
  outcome: ReadOutcome,
): DeviceEntry {
  if (revision !== entry.revision) return entry;
  if (entry.pendingRevision !== undefined) return entry;

  if (outcome.kind === "failed") {
    return makeEntry({
      ...entry,
      status: statusForError(outcome.error),
      error: outcome.error,
    });
  }

  const normalised = normaliseState(outcome.state, entry.descriptor.supports, "polled");
  if (!normalised.ok) {
    return makeEntry({ ...entry, status: "faulted", error: normalised.error });
  }

  return makeEntry({
    ...entry,
    state: normalised.value.state,
    status: "idle",
    error: undefined,
    adjustments: normalised.value.adjustments,
  });
}

/**
 * Abandon an in-flight write without a result.
 *
 * Needed when a connection drops or a plugin is unloaded mid-apply: the promise
 * will never settle, and a device left `pending` forever shows a spinner that
 * never stops and refuses every later poll.
 */
export function abandonPending(entry: DeviceEntry, error: PluginError): DeviceEntry {
  if (entry.pendingRevision === undefined) return entry;
  return makeEntry({
    ...entry,
    status: statusForError(error),
    error,
    pendingRevision: undefined,
  });
}
