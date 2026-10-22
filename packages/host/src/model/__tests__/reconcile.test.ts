/**
 * The optimistic-apply state machine.
 *
 * Three groups matter here and the rest is bookkeeping:
 *
 * - **"the device agreed"** — which is a tolerance question, not an equality
 *   question, because devices quantise. Get this wrong and `confirmed` is
 *   unreachable.
 * - **the two clobber races** — a read issued before the user acted, and a read
 *   issued after but returning before the write settles. They need different
 *   defences and so get separate tests.
 * - **nothing strands a device in `pending`** — a rejected intent, a stale
 *   result and an abandoned write each have a defined resting place.
 */

import { describe, expect, it } from "vitest";

import type {
  DeviceDescriptor,
  LightState,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import {
  abandonPending,
  beginApply,
  initialEntry,
  mergePatch,
  sameLightState,
  settleApply,
  settlePoll,
  statusForError,
  type DeviceEntry,
} from "../device.js";
import { ELGATO_MIRED_RANGE, miredRangeToKelvin } from "../units.js";

/** 2907–6993 K, the real Key Light range. */
const ELGATO_CT = miredRangeToKelvin(ELGATO_MIRED_RANGE);

function descriptor(overrides: Partial<DeviceDescriptor> = {}): DeviceDescriptor {
  return {
    id: "elgato:conn-1:0",
    pluginId: "elgato",
    driverId: "key-light",
    connectionId: "conn-1",
    key: "0",
    name: "Key Light",
    supports: { brightness: true, color: false, ct: ELGATO_CT },
    ...overrides,
  };
}

/** A device with no colour and no colour temperature — a plain dimmer. */
const DIMMER = descriptor({
  id: "fake:conn-1:lamp",
  supports: { brightness: true, color: false },
});

const TRANSPORT: PluginError = {
  kind: "transport",
  message: "connection refused",
  retryable: true,
};
const AUTH: PluginError = { kind: "auth", message: "key rejected", retryable: false };

function ok<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected Ok, got ${result.error.kind}: ${result.error.message}`);
  }
  return result.value;
}

/** An entry that has been read once, so it has a known state and is resting. */
function readyEntry(
  state: LightState,
  on: DeviceDescriptor = descriptor(),
): DeviceEntry {
  return settlePoll(initialEntry(on), 0, { kind: "state", state });
}

const LIT: LightState = {
  on: true,
  brightness: 0.5,
  color: { mode: "ct", kelvin: 4000 },
};

/* -------------------------------------------------------------------------- */
/* Resting shape                                                              */
/* -------------------------------------------------------------------------- */

describe("a device before anything is known", () => {
  it("starts unknown, at revision zero, with nothing pending", () => {
    const entry = initialEntry(descriptor());
    expect(entry.status).toBe("unknown");
    expect(entry.revision).toBe(0);
    expect(entry.state).toBeUndefined();
    expect(entry.pendingRevision).toBeUndefined();
    expect(entry.adjustments).toEqual([]);
  });

  it("omits absent optionals rather than setting them to undefined", () => {
    // `exactOptionalPropertyTypes` means absent, and an `error: undefined` key
    // would make `"error" in entry` true for a device with no error.
    expect(Object.keys(initialEntry(descriptor())).sort()).toEqual([
      "adjustments",
      "descriptor",
      "revision",
      "status",
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* mergePatch                                                                 */
/* -------------------------------------------------------------------------- */

describe("mergePatch", () => {
  it("leaves absent fields alone", () => {
    expect(mergePatch(LIT, { brightness: 0.9 })).toEqual({
      on: true,
      brightness: 0.9,
      color: { mode: "ct", kelvin: 4000 },
    });
  });

  it("replaces colour wholesale rather than merging the union members", () => {
    // Merging a `ct` patch into an `hsv` state field by field would produce a
    // half-built union member, which is exactly what the discriminated union in
    // state.ts exists to make unrepresentable.
    const hsv: LightState = {
      on: true,
      brightness: 1,
      color: { mode: "hsv", h: 10, s: 1, v: 1 },
    };
    expect(mergePatch(hsv, { color: { mode: "ct", kelvin: 4000 } }).color).toEqual({
      mode: "ct",
      kelvin: 4000,
    });
  });

  it("invents a neutral base when nothing has been read yet", () => {
    // Reachable when the user acts on a device whose first read has not landed.
    // Nothing is invented about colour.
    expect(mergePatch(undefined, { on: true })).toEqual({ on: true, brightness: 1 });
  });
});

/* -------------------------------------------------------------------------- */
/* Agreement                                                                  */
/* -------------------------------------------------------------------------- */

describe("sameLightState is a tolerance question, not an equality question", () => {
  it("accepts a Kelvin the device rounded to its nearest representable step", () => {
    // The whole reason this function exists: `===` here would make `confirmed`
    // unreachable for every colour-temperature write.
    const asked: LightState = {
      on: true,
      brightness: 0.5,
      color: { mode: "ct", kelvin: 6993 },
    };
    const answered: LightState = {
      on: true,
      brightness: 0.5,
      color: { mode: "ct", kelvin: 7042 },
    };
    expect(sameLightState(asked, answered)).toBe(true);
  });

  it("accepts brightness rounded to the integer percent devices accept", () => {
    expect(
      sameLightState({ on: true, brightness: 0.6 }, { on: true, brightness: 0.605 }),
    ).toBe(true);
  });

  it("still notices a real disagreement", () => {
    expect(
      sameLightState({ on: true, brightness: 0.8 }, { on: true, brightness: 0.5 }),
    ).toBe(false);
    expect(
      sameLightState({ on: true, brightness: 0.5 }, { on: false, brightness: 0.5 }),
    ).toBe(false);
  });

  it("treats a missing colour as different from a present one", () => {
    expect(sameLightState({ on: true, brightness: 1 }, LIT)).toBe(false);
  });

  it("treats different colour modes as different", () => {
    const hsv: LightState = {
      on: true,
      brightness: 0.5,
      color: { mode: "hsv", h: 0, s: 1, v: 1 },
    };
    expect(sameLightState(LIT, hsv)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* idle → pending → confirmed                                                 */
/* -------------------------------------------------------------------------- */

describe("beginApply", () => {
  it("moves to pending, bumps the revision, and writes optimistically", () => {
    const before = readyEntry(LIT);
    const { entry, revision, patch } = ok(beginApply(before, { brightness: 0.9 }));

    expect(entry.status).toBe("pending");
    expect(revision).toBe(before.revision + 1);
    expect(entry.revision).toBe(revision);
    expect(entry.pendingRevision).toBe(revision);
    // Shown immediately, before the device has said anything.
    expect(entry.state?.brightness).toBe(0.9);
    expect(patch).toEqual({ brightness: 0.9 });
  });

  it("clamps before the optimistic write, so the control does not jump later", () => {
    const before = readyEntry(LIT);
    const { entry, patch } = ok(
      beginApply(before, { color: { mode: "ct", kelvin: 9000 } }),
    );

    // The slider settles at 6993 straight away rather than showing 9000 and
    // snapping back when the device answers.
    expect(entry.state?.color).toEqual({ mode: "ct", kelvin: 6993 });
    expect(patch.color).toEqual({ mode: "ct", kelvin: 6993 });
    expect(entry.adjustments).toHaveLength(1);
    expect(entry.adjustments[0]).toContain("clamped to 6993");
  });

  it("clears a previous error, so a working device loses its offline badge", () => {
    const offline = settlePoll(readyEntry(LIT), 0, {
      kind: "failed",
      error: TRANSPORT,
    });
    expect(offline.status).toBe("offline");

    const { entry } = ok(beginApply(offline, { on: false }));
    expect(entry.error).toBeUndefined();
    expect(entry.status).toBe("pending");
  });

  it("refuses a patch with nothing this device can do, leaving the entry untouched", () => {
    const before = readyEntry({ on: true, brightness: 0.5 }, DIMMER);
    const result = beginApply(before, { color: { mode: "ct", kelvin: 4000 } });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("contract");
    // A rejected intent must not strand the device in `pending` with no write
    // in flight — which is why beginApply returns a new entry rather than
    // mutating.
    expect(before.status).toBe("idle");
    expect(before.pendingRevision).toBeUndefined();
  });

  it("refuses an unusable patch", () => {
    const result = beginApply(readyEntry(LIT), { brightness: Number.NaN });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("not a finite number");
  });
});

describe("settleApply", () => {
  it("confirms when the device agrees", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));
    const settled = settleApply(entry, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.9 },
    });

    expect(settled.status).toBe("confirmed");
    expect(settled.pendingRevision).toBeUndefined();
    expect(settled.state?.brightness).toBe(0.9);
  });

  it("confirms when the device quantised our value", () => {
    // Asked for 7000 K (clamped to 6993), device answers 7042 — one mired step
    // away, so it agreed.
    const { entry, revision } = ok(
      beginApply(readyEntry(LIT), { color: { mode: "ct", kelvin: 7000 } }),
    );
    const settled = settleApply(entry, revision, {
      kind: "state",
      state: { ...LIT, color: { mode: "ct", kelvin: 7042 } },
    });
    expect(settled.status).toBe("confirmed");
  });

  it("reports reconciled-different when the device really disagreed", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));
    const settled = settleApply(entry, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.2 },
    });

    expect(settled.status).toBe("reconciled-different");
    // The device's own view wins — it is the one that is true.
    expect(settled.state?.brightness).toBe(0.2);
    expect(settled.pendingRevision).toBeUndefined();
  });

  it("goes offline on a transport failure and faulted on anything else", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { on: false }));

    expect(
      settleApply(entry, revision, { kind: "failed", error: TRANSPORT }).status,
    ).toBe("offline");
    expect(settleApply(entry, revision, { kind: "failed", error: AUTH }).status).toBe(
      "faulted",
    );
    // The error is kept, so the UI can still say "re-pair" rather than only
    // "something went wrong".
    expect(settleApply(entry, revision, { kind: "failed", error: AUTH }).error).toEqual(
      AUTH,
    );
  });

  it("faults on a state the driver could not have meant", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { on: false }));
    const settled = settleApply(entry, revision, {
      kind: "state",
      state: { on: "yes", brightness: 0.5 },
    });

    expect(settled.status).toBe("faulted");
    expect(settled.error?.kind).toBe("contract");
    expect(settled.pendingRevision).toBeUndefined();
  });

  it("clears pending even when it fails, so nothing spins forever", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { on: false }));
    for (const outcome of [
      { kind: "failed", error: TRANSPORT } as const,
      { kind: "state", state: "nonsense" } as const,
    ]) {
      expect(settleApply(entry, revision, outcome).pendingRevision).toBeUndefined();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The races                                                                  */
/* -------------------------------------------------------------------------- */

describe("a stale write result is ignored", () => {
  it("does not settle a device whose user has already asked for something newer", () => {
    const first = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));
    const second = ok(beginApply(first.entry, { brightness: 0.2 }));

    // The first request finally returns, carrying what the device did with 0.9.
    const settled = settleApply(second.entry, first.revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.9 },
    });

    expect(settled).toBe(second.entry);
    expect(settled.status).toBe("pending");
    // Still 0.2: the newer intent is what the user is looking at.
    expect(settled.state?.brightness).toBe(0.2);
    // And still pending at the *newer* revision — clearing it here would let
    // the next poll overwrite the newer optimistic value.
    expect(settled.pendingRevision).toBe(second.revision);
  });
});

describe("a poll landing mid-flight does not clobber a newer optimistic value", () => {
  it("drops a read issued before the user acted", () => {
    const before = readyEntry(LIT);
    const pollRevision = before.revision; // captured when the poll was issued
    const { entry } = ok(beginApply(before, { brightness: 0.9 }));

    const settled = settlePoll(entry, pollRevision, {
      kind: "state",
      state: { ...LIT, brightness: 0.5 },
    });

    expect(settled).toBe(entry);
    expect(settled.state?.brightness).toBe(0.9);
  });

  it("drops a read issued after the user acted but returning before the write settles", () => {
    // The case the revision check alone cannot catch: this poll carries the
    // *current* revision, and without the pending check it would overwrite the
    // optimistic value with a pre-write reading.
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));

    const settled = settlePoll(entry, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.5 },
    });

    expect(settled).toBe(entry);
    expect(settled.status).toBe("pending");
    expect(settled.state?.brightness).toBe(0.9);
  });

  it("drops a read issued before a write that has since completed", () => {
    // The case that isolates the revision check. Once the write has settled,
    // `pendingRevision` is clear, so the pending check cannot help — only the
    // revision tells this old reading apart from a current one. Without it, a
    // poll from before the drag overwrites the value the user just set.
    const before = readyEntry(LIT);
    const pollRevision = before.revision;
    const { entry, revision } = ok(beginApply(before, { brightness: 0.9 }));
    const confirmed = settleApply(entry, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.9 },
    });
    expect(confirmed.pendingRevision).toBeUndefined();

    const settled = settlePoll(confirmed, pollRevision, {
      kind: "state",
      state: { ...LIT, brightness: 0.5 },
    });

    expect(settled).toBe(confirmed);
    expect(settled.state?.brightness).toBe(0.9);
  });

  it("drops a failed read mid-flight too, leaving the write to report", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));
    expect(settlePoll(entry, revision, { kind: "failed", error: TRANSPORT })).toBe(
      entry,
    );
  });

  it("accepts a read once the write has settled", () => {
    const { entry, revision } = ok(beginApply(readyEntry(LIT), { brightness: 0.9 }));
    const confirmed = settleApply(entry, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.9 },
    });

    const polled = settlePoll(confirmed, revision, {
      kind: "state",
      state: { ...LIT, brightness: 0.4 },
    });

    expect(polled.status).toBe("idle");
    expect(polled.state?.brightness).toBe(0.4);
  });
});

describe("settlePoll otherwise behaves like a read", () => {
  it("moves an unknown device to idle", () => {
    const polled = settlePoll(initialEntry(descriptor()), 0, {
      kind: "state",
      state: LIT,
    });
    expect(polled.status).toBe("idle");
    expect(polled.state).toEqual(LIT);
  });

  it("clamps what the device reported", () => {
    const polled = settlePoll(initialEntry(descriptor()), 0, {
      kind: "state",
      state: { on: true, brightness: 1.4 },
    });
    expect(polled.state?.brightness).toBe(1);
    expect(polled.adjustments[0]).toContain("clamped to 1");
  });

  it("drops a colour the device says it cannot produce, without faulting", () => {
    // A driver bug worth seeing, but not one worth making the light unusable
    // over — so it is an adjustment rather than an error.
    const polled = settlePoll(initialEntry(DIMMER), 0, {
      kind: "state",
      state: { on: true, brightness: 0.5, color: { mode: "ct", kelvin: 4000 } },
    });
    expect(polled.status).toBe("idle");
    expect(polled.state?.color).toBeUndefined();
    expect(polled.adjustments[0]).toContain("no colour-temperature range");
  });

  it("faults on a state it cannot read at all", () => {
    const polled = settlePoll(initialEntry(descriptor()), 0, {
      kind: "state",
      state: null,
    });
    expect(polled.status).toBe("faulted");
    expect(polled.error?.kind).toBe("contract");
  });
});

/* -------------------------------------------------------------------------- */
/* Abandoning                                                                 */
/* -------------------------------------------------------------------------- */

describe("abandonPending", () => {
  it("releases a write that will never settle", () => {
    const { entry } = ok(beginApply(readyEntry(LIT), { on: false }));
    const abandoned = abandonPending(entry, TRANSPORT);

    expect(abandoned.pendingRevision).toBeUndefined();
    expect(abandoned.status).toBe("offline");
    // And a poll is accepted again, which is the point — a device stuck pending
    // refuses every later read.
    expect(
      settlePoll(abandoned, abandoned.revision, { kind: "state", state: LIT }).status,
    ).toBe("idle");
  });

  it("does nothing when there is no write in flight", () => {
    const resting = readyEntry(LIT);
    expect(abandonPending(resting, TRANSPORT)).toBe(resting);
  });
});

describe("statusForError", () => {
  it("treats only transport failures as offline", () => {
    expect(statusForError(TRANSPORT)).toBe("offline");
    for (const kind of ["auth", "device", "capability-denied", "contract"] as const) {
      // Retrying any of these just burns the device's rate limit.
      expect(statusForError({ kind, message: "x" })).toBe("faulted");
    }
  });
});
