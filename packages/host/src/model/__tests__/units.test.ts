/**
 * Unit conversion, and the tolerance the reconciliation machine depends on.
 *
 * The round trips are tested **exhaustively** over both devices' ranges rather
 * than at the four boundary values the plan names. There are only 358 integer
 * mired values between them, so sampling buys nothing, and a conversion that is
 * correct at the endpoints and wrong in the middle is a plausible bug — a sign
 * error or an off-by-one in rounding would show at neither boundary.
 */

import { describe, expect, it } from "vitest";

import {
  BRIGHTNESS_STEPS,
  ELGATO_MIRED_RANGE,
  HUE_MIREK_RANGE,
  MIRED_SCALE,
  clamp,
  clampBrightness,
  clampKelvin,
  kelvinStepAt,
  kelvinToMired,
  miredRangeToKelvin,
  miredToKelvin,
  sameBrightness,
  sameHue,
  sameKelvin,
  wrapHue,
} from "../units.js";

/** The union of both devices' ranges: Hue's coldest to Hue's warmest. */
const MIN_MIRED = Math.min(ELGATO_MIRED_RANGE.min, HUE_MIREK_RANGE.min);
const MAX_MIRED = Math.max(ELGATO_MIRED_RANGE.max, HUE_MIREK_RANGE.max);

describe("the advertised ranges convert to the Kelvin the datasheets quote", () => {
  it.each([
    ["Elgato coldest", ELGATO_MIRED_RANGE.min, 6993],
    ["Elgato warmest", ELGATO_MIRED_RANGE.max, 2907],
    ["Hue coldest", HUE_MIREK_RANGE.min, 6536],
    ["Hue warmest", HUE_MIREK_RANGE.max, 2000],
  ])("%s", (_label, mired, kelvin) => {
    expect(miredToKelvin(mired)).toBe(kelvin);
  });

  it("swaps the bounds, because the unit is reciprocal", () => {
    // The bug this guards: `{ minK: miredToKelvin(range.min) }` reads naturally
    // and is backwards, producing a slider that runs the wrong way and a clamp
    // that rejects every valid value.
    expect(miredRangeToKelvin(ELGATO_MIRED_RANGE)).toEqual({
      minK: 2907,
      maxK: 6993,
    });
    expect(miredRangeToKelvin(HUE_MIREK_RANGE)).toEqual({ minK: 2000, maxK: 6536 });
  });
});

describe("mired → Kelvin → mired", () => {
  it("is lossless across both devices' whole ranges", () => {
    // Exact, not approximate. Rounding Kelvin to an integer costs at most 0.5 K,
    // which is at most ~0.01 mired even at the cold end, so the original integer
    // always comes back.
    for (let mired = MIN_MIRED; mired <= MAX_MIRED; mired += 1) {
      const kelvin = miredToKelvin(mired);
      expect(kelvinToMired(kelvin), `mired ${mired} → ${kelvin} K → ?`).toBe(mired);
    }
  });

  it("covered the range it claims to", () => {
    // Guards against the loop above being vacuous if the constants change.
    expect(MIN_MIRED).toBe(143);
    expect(MAX_MIRED).toBe(500);
  });
});

describe("Kelvin → mired → Kelvin", () => {
  /**
   * The documented tolerance.
   *
   * Rounding to an integer mired moves at most half a mired, which is half a
   * Kelvin *step* — and a step is `K²/1e6`, so about 4 K at 2000 K and 49 K at
   * 7000 K. Rounding the Kelvin back adds at most another 0.5.
   */
  const tolerance = (kelvin: number) => kelvinStepAt(kelvin) / 2 + 0.5;

  it("stays inside half a device step, across both ranges", () => {
    for (let kelvin = 2000; kelvin <= 6993; kelvin += 1) {
      const back = miredToKelvin(kelvinToMired(kelvin));
      expect(
        Math.abs(back - kelvin),
        `${kelvin} K → mired → ${back} K`,
      ).toBeLessThanOrEqual(tolerance(kelvin));
    }
  });

  it("is not a vacuous tolerance — the loss is real and large at the cold end", () => {
    // If the round trip were exact, the assertion above would pass no matter how
    // the tolerance were written. It is not exact: mired is a coarse unit up
    // here, and this records how coarse.
    let worst = 0;
    for (let kelvin = 2000; kelvin <= 6993; kelvin += 1) {
      worst = Math.max(worst, Math.abs(miredToKelvin(kelvinToMired(kelvin)) - kelvin));
    }
    expect(worst).toBeGreaterThan(10);
    expect(worst).toBeLessThan(30);
  });
});

describe("conversion refuses input that names no temperature", () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("%p", (bad) => {
    expect(miredToKelvin(bad)).toBe(0);
    expect(kelvinToMired(bad)).toBe(0);
    expect(kelvinStepAt(bad)).toBe(0);
  });

  it("relates the two units by the documented constant", () => {
    expect(miredToKelvin(MIRED_SCALE / 4000)).toBe(4000);
  });
});

describe("clamping", () => {
  it.each([
    [-1, 0],
    [0, 0],
    [0.5, 0.5],
    [1, 1],
    [1.4, 1],
  ])("clampBrightness(%p) is %p", (input, expected) => {
    expect(clampBrightness(input)).toBe(expected);
  });

  it("clamps Kelvin into the device's own advertised range", () => {
    const range = miredRangeToKelvin(ELGATO_MIRED_RANGE);
    expect(clampKelvin(9000, range)).toBe(6993);
    expect(clampKelvin(1000, range)).toBe(2907);
    expect(clampKelvin(4000, range)).toBe(4000);
  });

  it("returns the minimum for a value that is not a number", () => {
    // Unreachable by design — normalise.ts rejects non-finite input first — but
    // a NaN reaching the store would render as an empty slider with no error
    // anywhere, so nothing here may return one.
    expect(clamp(Number.NaN, 3, 7)).toBe(3);
    expect(clampBrightness(Number.NaN)).toBe(0);
  });
});

describe("hue wraps rather than clamping", () => {
  it.each([
    [0, 0],
    [10, 10],
    [359, 359],
    [360, 0],
    [370, 10],
    [-10, 350],
    [-370, 350],
    [720, 0],
  ])("wrapHue(%p) is %p", (input, expected) => {
    expect(wrapHue(input)).toBe(expected);
  });

  it("does not clamp, which would turn a small rotation into a jump", () => {
    // The distinguishing case: clamping would give 360 (which is red anyway,
    // but by accident) and 0 — wrapping gives the right answer for the right
    // reason and keeps the axis continuous.
    expect(wrapHue(361)).toBe(1);
    expect(wrapHue(-1)).toBe(359);
  });
});

describe("kelvinStepAt", () => {
  it("matches the derivative of the reciprocal relation", () => {
    expect(kelvinStepAt(2000)).toBe(4);
    expect(kelvinStepAt(7000)).toBe(49);
  });

  it("agrees with the actual gap between adjacent mired values", () => {
    // The closed form is `K²/1e6`; this checks it against the thing it models
    // rather than against itself.
    for (const mired of [150, 250, 400, 500]) {
      const actual = miredToKelvin(mired) - miredToKelvin(mired + 1);
      expect(kelvinStepAt(miredToKelvin(mired))).toBeCloseTo(actual, 0);
    }
  });
});

describe("sameKelvin", () => {
  it("treats adjacent representable values as the same setting", () => {
    // The bug this exists to prevent: ask an Elgato for 7000 K, get 6993 K back,
    // and report a disagreement on every write forever.
    expect(sameKelvin(6993, 7042)).toBe(true);
    expect(sameKelvin(2000, 2004)).toBe(true);
  });

  it("still notices a real difference", () => {
    expect(sameKelvin(6993, 7100)).toBe(false);
    expect(sameKelvin(2000, 2010)).toBe(false);
    expect(sameKelvin(2907, 6993)).toBe(false);
  });

  it("is symmetric and reflexive across the range", () => {
    for (let mired = MIN_MIRED; mired <= MAX_MIRED; mired += 1) {
      const kelvin = miredToKelvin(mired);
      expect(sameKelvin(kelvin, kelvin)).toBe(true);
      const neighbour = miredToKelvin(mired + 1);
      expect(sameKelvin(kelvin, neighbour)).toBe(sameKelvin(neighbour, kelvin));
    }
  });

  it("refuses input that names no temperature", () => {
    expect(sameKelvin(0, 0)).toBe(false);
    expect(sameKelvin(Number.NaN, 4000)).toBe(false);
  });
});

describe("sameBrightness", () => {
  it("compares in the integer 0–100 the devices accept", () => {
    expect(BRIGHTNESS_STEPS).toBe(100);
    expect(sameBrightness(0.6, 0.605)).toBe(true);
    expect(sameBrightness(0.6, 0.61)).toBe(true);
    expect(sameBrightness(0.6, 0.62)).toBe(false);
    expect(sameBrightness(0, 1)).toBe(false);
  });

  it("survives the float arithmetic an epsilon comparison would trip on", () => {
    // 0.6 - 0.59 is 0.010000000000000009, so a naive `<= 0.01` says these
    // differ. Comparing as integers has no such edge.
    expect(sameBrightness(0.6, 0.59)).toBe(true);
    expect(sameBrightness(0.1 + 0.2, 0.3)).toBe(true);
  });

  it("refuses input that is not a number", () => {
    expect(sameBrightness(Number.NaN, 0.5)).toBe(false);
  });
});

describe("sameHue", () => {
  it("compares cyclically", () => {
    // A light sitting just past red must not report maximal disagreement with
    // itself on every poll. All of these are within one degree *the short way
    // round*, which a linear comparison would call a 359-degree gap.
    expect(sameHue(359.5, 0.5)).toBe(true);
    expect(sameHue(0, 360)).toBe(true);
    expect(sameHue(360, 1)).toBe(true);
    expect(sameHue(0.5, 359.6)).toBe(true);
  });

  it("still notices a real difference", () => {
    expect(sameHue(0, 180)).toBe(false);
    expect(sameHue(10, 20)).toBe(false);
    // Two degrees apart cyclically. Being near the wrap point does not make
    // everything equal — the tolerance is one degree there as everywhere else.
    expect(sameHue(359, 1)).toBe(false);
  });

  it("refuses input that is not a number", () => {
    expect(sameHue(Number.NaN, 10)).toBe(false);
  });
});
