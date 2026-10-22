/**
 * The fault-or-adjust decision.
 *
 * `reconcile.test.ts` exercises this file through the state machine; these tests
 * pin down the boundary itself, because it is where untrusted plugin data is
 * decided on. The rule under test throughout: **unusable is an error, impossible
 * is an adjustment.** Getting that backwards produces either an app that faults
 * a light because it drifted a percent, or one that silently accepts nonsense.
 */

import { describe, expect, it } from "vitest";

import type { DeviceSupports, LightStatePatch } from "@monkideck/plugin-api";

import { normalisePatch, normaliseState } from "../normalise.js";
import { ELGATO_MIRED_RANGE, MIRED_SCALE, miredRangeToKelvin } from "../units.js";

const CT = miredRangeToKelvin(ELGATO_MIRED_RANGE); // 2907–6993 K

const TUNABLE: DeviceSupports = { brightness: true, color: false, ct: CT };
const COLOUR: DeviceSupports = { brightness: true, color: true, ct: CT };
const DIMMER: DeviceSupports = { brightness: true, color: false };
const SWITCH: DeviceSupports = { brightness: false, color: false };

function stateProblem(raw: unknown, supports: DeviceSupports = TUNABLE): string {
  const result = normaliseState(raw, supports);
  if (result.ok)
    throw new Error(`expected an error, got ${JSON.stringify(result.value)}`);
  expect(result.error.kind).toBe("contract");
  return result.error.message;
}

function stateValue(raw: unknown, supports: DeviceSupports = TUNABLE) {
  const result = normaliseState(raw, supports);
  if (!result.ok) throw new Error(`expected Ok, got ${result.error.message}`);
  return result.value;
}

/* -------------------------------------------------------------------------- */
/* Unusable → error                                                           */
/* -------------------------------------------------------------------------- */

describe("a state that cannot be read is an error", () => {
  it.each([
    ["not an object", null],
    ["a string", "on"],
    ["a number", 1],
  ])("%s", (_label, raw) => {
    expect(stateProblem(raw)).toContain("not an object");
  });

  it("rejects a non-boolean `on`", () => {
    expect(stateProblem({ on: 1, brightness: 0.5 })).toContain("not a boolean");
    expect(stateProblem({ brightness: 0.5 })).toContain("not a boolean");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, "0.5", null])(
    "rejects brightness %p",
    (brightness) => {
      expect(stateProblem({ on: true, brightness })).toContain("not a finite number");
    },
  );

  it("rejects a colour mode nobody defined", () => {
    expect(
      stateProblem({ on: true, brightness: 1, color: { mode: "xy", x: 0, y: 0 } }),
    ).toContain('expected "ct" or "hsv"');
  });

  it("rejects a colour whose numbers are not numbers", () => {
    expect(stateProblem({ on: true, brightness: 1, color: { mode: "ct" } })).toContain(
      "color.kelvin",
    );
    expect(
      stateProblem(
        { on: true, brightness: 1, color: { mode: "hsv", h: 0, s: 1, v: "x" } },
        COLOUR,
      ),
    ).toContain("color.v");
  });

  it("names the field and the offending value, so the driver author can find it", () => {
    // A message that says only "invalid state" costs an afternoon.
    expect(stateProblem({ on: true, brightness: "loud" })).toContain('"loud"');
    expect(stateProblem({ on: true, brightness: "loud" })).toContain(
      "state.brightness",
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Impossible → adjustment                                                    */
/* -------------------------------------------------------------------------- */

describe("a state that is merely out of range is adjusted", () => {
  it("clamps brightness rather than rejecting it", () => {
    const { state, adjustments } = stateValue({ on: true, brightness: 1.4 });
    expect(state.brightness).toBe(1);
    expect(adjustments[0]).toContain("clamped to 1");
  });

  it("clamps Kelvin to the device's own advertised range", () => {
    const { state, adjustments } = stateValue({
      on: true,
      brightness: 1,
      color: { mode: "ct", kelvin: 9000 },
    });
    expect(state.color).toEqual({ mode: "ct", kelvin: 6993 });
    expect(adjustments[0]).toContain("2907–6993 K");
  });

  it("drops colour temperature on a device that reports no range", () => {
    const { state, adjustments } = stateValue(
      { on: true, brightness: 1, color: { mode: "ct", kelvin: 4000 } },
      DIMMER,
    );
    expect(state.color).toBeUndefined();
    expect("color" in state).toBe(false);
    expect(adjustments[0]).toContain("no colour-temperature range");
  });

  it("drops colour on a device with no colour channel", () => {
    const { state, adjustments } = stateValue(
      { on: true, brightness: 1, color: { mode: "hsv", h: 10, s: 1, v: 1 } },
      TUNABLE,
    );
    expect(state.color).toBeUndefined();
    expect(adjustments[0]).toContain("no colour channel");
  });

  it("wraps hue and clamps saturation and value", () => {
    const { state, adjustments } = stateValue(
      { on: true, brightness: 1, color: { mode: "hsv", h: 370, s: 1.5, v: -0.2 } },
      COLOUR,
    );
    expect(state.color).toEqual({ mode: "hsv", h: 10, s: 1, v: 0 });
    expect(adjustments).toHaveLength(3);
    expect(adjustments[0]).toContain("wrapped to 10");
  });

  it("says nothing when nothing needed changing", () => {
    expect(stateValue({ on: true, brightness: 0.5 }).adjustments).toEqual([]);
  });

  it("does not report an in-range value as adjusted", () => {
    expect(stateValue({ on: true, brightness: 0.1 + 0.2 }).adjustments).toEqual([]);
  });

  it("rounds a fractional Kelvin without calling it an adjustment", () => {
    // A driver that computes Kelvin from mired reports `1e6 / 143`, which is
    // 6993.006993… — in range, and rounded to 6993 on the way through. Calling
    // that "clamped" would be both wrong and relentless: one adjustment per poll
    // per light, burying every real one. Only the *range* may produce an
    // adjustment, never the rounding.
    const computed = MIRED_SCALE / ELGATO_MIRED_RANGE.min;
    expect(Number.isInteger(computed)).toBe(false);

    const { state, adjustments } = stateValue({
      on: true,
      brightness: 0.5,
      color: { mode: "ct", kelvin: computed },
    });

    expect(state.color).toEqual({ mode: "ct", kelvin: 6993 });
    expect(adjustments).toEqual([]);
  });

  it("still reports a Kelvin the range really did move", () => {
    // The other half: rounding is silent, clamping is not.
    const { adjustments } = stateValue({
      on: true,
      brightness: 0.5,
      color: { mode: "ct", kelvin: 6993.5 },
    });
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0]).toContain("clamped to 6993");
  });
});

/* -------------------------------------------------------------------------- */
/* Patches                                                                    */
/* -------------------------------------------------------------------------- */

describe("normalisePatch", () => {
  it("keeps only the fields that were set", () => {
    const result = normalisePatch({ brightness: 0.5 }, TUNABLE);
    expect(result.ok && result.value.patch).toEqual({ brightness: 0.5 });
  });

  it("clamps on the way to the device as well as on the way back", () => {
    const result = normalisePatch({ brightness: 2 }, TUNABLE);
    expect(result.ok && result.value.patch.brightness).toBe(1);
  });

  it("drops brightness for a device with no dimmer", () => {
    const result = normalisePatch({ on: true, brightness: 0.5 }, SWITCH);
    expect(result.ok && result.value.patch).toEqual({ on: true });
    expect(result.ok && result.value.adjustments[0]).toContain("no dimmer");
  });

  it("refuses a patch with nothing left to apply, explaining why", () => {
    // Sending this would ask the device to do nothing and then report the result
    // as though something had happened.
    const result = normalisePatch({ color: { mode: "ct", kelvin: 4000 } }, DIMMER);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("contract");
      expect(result.error.message).toContain("nothing this device can apply");
      expect(result.error.message).toContain("no colour-temperature range");
    }
  });

  it("refuses an empty patch", () => {
    const result = normalisePatch({}, TUNABLE);
    expect(result.ok).toBe(false);
  });

  it("rejects a field that is set but unusable", () => {
    expect(normalisePatch({ brightness: Number.NaN }, TUNABLE).ok).toBe(false);
    expect(normalisePatch({ on: 1 as unknown as boolean }, TUNABLE).ok).toBe(false);
  });

  it("distinguishes an absent field from a false one", () => {
    // `on: false` is a real instruction — turn the light off — and must survive
    // the `!== undefined` check that skips absent fields.
    expect(normalisePatch({ on: false }, TUNABLE)).toEqual({
      ok: true,
      value: { patch: { on: false }, adjustments: [] },
    });
  });

  it("treats an explicit undefined as absent, not as false", () => {
    // The cast is the point. `exactOptionalPropertyTypes` makes
    // `{ on: undefined }` a compile error, so no TypeScript caller can produce
    // this — the runtime check exists for the callers the type system does not
    // reach, and it must not turn "unspecified" into "off".
    // Through `unknown`, because the two types do not overlap at all — which is
    // the compiler agreeing that this shape is unreachable from TypeScript.
    const explicit = { on: undefined, brightness: 0.5 } as unknown as LightStatePatch;
    const result = normalisePatch(explicit, TUNABLE);

    expect(result.ok).toBe(true);
    expect(result.ok && "on" in result.value.patch).toBe(false);
    expect(result.ok && result.value.patch).toEqual({ brightness: 0.5 });
  });
});
