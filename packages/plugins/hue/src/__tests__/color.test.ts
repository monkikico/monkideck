/**
 * The colour maths. Pure functions, no transport, no fixtures.
 *
 * The assertion that matters most is the first one: that the two matrices are
 * mutual inverses. Philips' own published conversion guide gives a pair that is
 * **not**, and code that copies both from the documentation round-trips with a
 * drift that is largest for saturated colours — where it is least likely to be
 * noticed and most likely to be blamed on the bulb.
 */

import { describe, expect, it } from "vitest";

import {
  GAMUT_C,
  RGB_FROM_XYZ,
  XYZ_FROM_RGB,
  clampToGamut,
  hsvToRgb,
  hueSaturationToXy,
  invert3,
  readGamut,
  rgbToHsv,
  wrapHue,
  xyToHueSaturation,
  type Gamut,
  type Point,
} from "../color.js";

/* -------------------------------------------------------------------------- */
/* The matrices                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The published sRGB D65 XYZ→RGB matrix.
 *
 * Kept in the test rather than in the source, because its job is to be an
 * *external reference*: `color.ts` derives its inverse from the forward matrix,
 * and comparing the derived one against this catches a typo in the forward
 * matrix that self-consistency never could.
 */
const PUBLISHED_RGB_FROM_XYZ = [
  [3.2404542, -1.5371385, -0.4985314],
  [-0.969266, 1.8760108, 0.041556],
  [0.0556434, -0.2040259, 1.0572252],
];

describe("invert3", () => {
  it("inverts the identity to itself", () => {
    const identity = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    expect(invert3(identity)).toEqual(identity);
  });

  it("inverts a matrix with a known inverse", () => {
    // Diagonal, so the inverse is the reciprocals — checkable by inspection.
    const inverted = invert3([
      [2, 0, 0],
      [0, 4, 0],
      [0, 0, 8],
    ]);
    expect(inverted[0]).toEqual([0.5, 0, 0]);
    expect(inverted[1]?.[1]).toBeCloseTo(0.25, 12);
    expect(inverted[2]?.[2]).toBeCloseTo(0.125, 12);
  });

  it("refuses a singular matrix instead of returning infinities", () => {
    // Two identical rows: silently returning Infinity would poison every colour
    // downstream with NaN, far from the cause.
    expect(() =>
      invert3([
        [1, 2, 3],
        [1, 2, 3],
        [4, 5, 6],
      ]),
    ).toThrow(/singular/);
  });
});

describe("the sRGB matrices", () => {
  it("are exact mutual inverses", () => {
    // Multiply them and expect the identity. Exact — to float precision, not to
    // the 7 digits a transcribed pair would give — because one is derived from
    // the other. Transcribing both leaves a 1.4e-7 residual, which is enough to
    // stop a colour round-tripping to itself.
    for (let row = 0; row < 3; row += 1) {
      for (let column = 0; column < 3; column += 1) {
        let total = 0;
        for (let k = 0; k < 3; k += 1) {
          total += (XYZ_FROM_RGB[row]?.[k] ?? 0) * (RGB_FROM_XYZ[k]?.[column] ?? 0);
        }
        expect(total).toBeCloseTo(row === column ? 1 : 0, 14);
      }
    }
  });

  it("derive an inverse that matches the published sRGB table", () => {
    // The check the identity assertion cannot make: a typo in the forward matrix
    // would still invert perfectly, and only a comparison against something
    // external notices that the numbers stopped being sRGB.
    for (let row = 0; row < 3; row += 1) {
      for (let column = 0; column < 3; column += 1) {
        // Five decimal places, not more: the published pair are each rounded to
        // seven significant digits independently, so they agree with each
        // other's exact inverse only to about 1e-6. That is the residual this
        // file avoids by deriving. A typo worth catching moves a coefficient by
        // 1e-2 or more, so the looser bound costs nothing.
        expect(RGB_FROM_XYZ[row]?.[column]).toBeCloseTo(
          PUBLISHED_RGB_FROM_XYZ[row]?.[column] ?? 0,
          5,
        );
      }
    }
  });

  it("put white at the D65 point", () => {
    // r = g = b = 1 must land on the standard white point, or "saturation zero"
    // would be a tinted white and every neutral would look wrong.
    const white = hueSaturationToXy({ h: 0, s: 0 }, GAMUT_C);
    expect(white.x).toBeCloseTo(0.3127, 3);
    expect(white.y).toBeCloseTo(0.329, 3);
  });
});

/* -------------------------------------------------------------------------- */
/* HSV ↔ RGB                                                                  */
/* -------------------------------------------------------------------------- */

describe("wrapHue", () => {
  it.each([
    [0, 0],
    [359, 359],
    [360, 0],
    [361, 1],
    [-1, 359],
    [-360, 0],
    [720.5, 0.5],
  ])("wraps %d to %d", (input, expected) => {
    expect(wrapHue(input)).toBeCloseTo(expected, 9);
  });

  it("turns a non-finite hue into zero rather than propagating NaN", () => {
    // A NaN reaching the xy conversion would produce a NaN xy, which the bridge
    // would reject with a 400 that says nothing about where it came from.
    expect(wrapHue(Number.NaN)).toBe(0);
    expect(wrapHue(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("hsvToRgb", () => {
  it.each([
    [0, [1, 0, 0]],
    [60, [1, 1, 0]],
    [120, [0, 1, 0]],
    [180, [0, 1, 1]],
    [240, [0, 0, 1]],
    [300, [1, 0, 1]],
  ])("puts hue %d at the expected primary", (hue, expected) => {
    // One case per sector, so a wrong entry in the table cannot hide.
    const rgb = hsvToRgb(hue, 1, 1);
    expect(rgb[0]).toBeCloseTo(expected[0] ?? 0, 9);
    expect(rgb[1]).toBeCloseTo(expected[1] ?? 0, 9);
    expect(rgb[2]).toBeCloseTo(expected[2] ?? 0, 9);
  });

  it("makes grey when saturation is zero and black when value is zero", () => {
    expect(hsvToRgb(200, 0, 0.5)).toEqual([0.5, 0.5, 0.5]);
    expect(hsvToRgb(200, 1, 0)).toEqual([0, 0, 0]);
  });

  it("clamps out-of-range saturation and value rather than extrapolating", () => {
    expect(hsvToRgb(0, 5, 5)).toEqual([1, 0, 0]);
    expect(hsvToRgb(0, -1, -1)).toEqual([0, 0, 0]);
  });
});

describe("rgbToHsv", () => {
  it.each([
    [[1, 0, 0], 0],
    [[1, 1, 0], 60],
    [[0, 1, 0], 120],
    [[0, 1, 1], 180],
    [[0, 0, 1], 240],
    [[1, 0, 1], 300],
  ])("reads %o back as hue %d", (rgb, hue) => {
    const read = rgbToHsv(rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0);
    expect(read.h).toBeCloseTo(hue, 6);
    expect(read.s).toBeCloseTo(1, 9);
  });

  it("reports no hue for grey, and no saturation for black", () => {
    expect(rgbToHsv(0.4, 0.4, 0.4)).toEqual({ h: 0, s: 0, v: 0.4 });
    expect(rgbToHsv(0, 0, 0)).toEqual({ h: 0, s: 0, v: 0 });
  });

  it("clamps negative channels, which is what makes out-of-sRGB colours work", () => {
    // `xyToHueSaturation` relies on this rather than clamping itself — see the
    // note there. Pinning it here is what stops that reliance being spooky:
    // remove the clamp below and this fails, not something three files away.
    expect(rgbToHsv(-0.5, 1, 0)).toEqual(rgbToHsv(0, 1, 0));
    expect(rgbToHsv(1, -1, -1)).toEqual(rgbToHsv(1, 0, 0));
    // And above one, for symmetry.
    expect(rgbToHsv(5, 0, 0)).toEqual(rgbToHsv(1, 0, 0));
  });

  it("round-trips every sector through hsvToRgb", () => {
    for (let hue = 0; hue < 360; hue += 7) {
      for (const saturation of [0.25, 0.5, 1]) {
        const [r, g, b] = hsvToRgb(hue, saturation, 1);
        const read = rgbToHsv(r, g, b);
        expect(read.h).toBeCloseTo(hue, 6);
        expect(read.s).toBeCloseTo(saturation, 6);
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The gamut triangle                                                         */
/* -------------------------------------------------------------------------- */

describe("readGamut", () => {
  it("reads a well-formed gamut", () => {
    const gamut = readGamut({
      red: { x: 0.7, y: 0.29 },
      green: { x: 0.2, y: 0.68 },
      blue: { x: 0.14, y: 0.05 },
    });
    expect(gamut.red).toEqual({ x: 0.7, y: 0.29 });
    expect(gamut.blue).toEqual({ x: 0.14, y: 0.05 });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "gamut C"],
    ["a missing primary", { red: { x: 0.7, y: 0.29 }, green: { x: 0.2, y: 0.68 } }],
    [
      "a non-numeric coordinate",
      {
        red: { x: "0.7", y: 0.29 },
        green: { x: 0.2, y: 0.68 },
        blue: { x: 0.14, y: 0.05 },
      },
    ],
    [
      "a NaN coordinate",
      {
        red: { x: Number.NaN, y: 0.29 },
        green: { x: 0.2, y: 0.68 },
        blue: { x: 0.14, y: 0.05 },
      },
    ],
  ])("falls back to gamut C for %s", (_label, raw) => {
    expect(readGamut(raw)).toEqual(GAMUT_C);
  });

  it("falls back for a degenerate triangle", () => {
    // Three collinear points have no area, so every colour clamps onto a line
    // and the bulb can only show a handful of shades — with nothing in the
    // driver looking broken. Cheaper to reject the shape than debug the symptom.
    expect(
      readGamut({
        red: { x: 0.1, y: 0.1 },
        green: { x: 0.2, y: 0.2 },
        blue: { x: 0.3, y: 0.3 },
      }),
    ).toEqual(GAMUT_C);

    // Identical points are the degenerate case someone would actually type.
    expect(
      readGamut({
        red: { x: 0.3, y: 0.3 },
        green: { x: 0.3, y: 0.3 },
        blue: { x: 0.3, y: 0.3 },
      }),
    ).toEqual(GAMUT_C);
  });
});

describe("clampToGamut", () => {
  const inside: Point = { x: 0.35, y: 0.35 };

  it("leaves a point inside the triangle exactly where it is", () => {
    expect(clampToGamut(inside, GAMUT_C)).toEqual(inside);
  });

  it("leaves a point on a vertex where it is", () => {
    expect(clampToGamut(GAMUT_C.red, GAMUT_C)).toEqual(GAMUT_C.red);
    expect(clampToGamut(GAMUT_C.blue, GAMUT_C)).toEqual(GAMUT_C.blue);
  });

  it("leaves a point on an edge where it is", () => {
    // Midpoint of the red–green edge. Nudging a point that is already reachable
    // would mean the driver never asks for the colours on its own boundary.
    const edge: Point = {
      x: (GAMUT_C.red.x + GAMUT_C.green.x) / 2,
      y: (GAMUT_C.red.y + GAMUT_C.green.y) / 2,
    };
    const clamped = clampToGamut(edge, GAMUT_C);
    expect(clamped.x).toBeCloseTo(edge.x, 12);
    expect(clamped.y).toBeCloseTo(edge.y, 12);
  });

  it("pulls an outside point onto the boundary", () => {
    const far: Point = { x: 0.9, y: 0.05 };
    const clamped = clampToGamut(far, GAMUT_C);
    // On the boundary means clamping it again changes nothing.
    expect(clampToGamut(clamped, GAMUT_C).x).toBeCloseTo(clamped.x, 12);
    expect(clampToGamut(clamped, GAMUT_C).y).toBeCloseTo(clamped.y, 12);
    expect(clamped).not.toEqual(far);
  });

  it("picks the nearest boundary point, not merely a boundary point", () => {
    // Straight out past the blue vertex: nothing on the triangle can be closer
    // than the vertex itself.
    const beyondBlue: Point = { x: 0.05, y: -0.1 };
    const clamped = clampToGamut(beyondBlue, GAMUT_C);

    const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
    const best = distance(clamped, beyondBlue);
    for (const vertex of [GAMUT_C.red, GAMUT_C.green, GAMUT_C.blue]) {
      expect(best).toBeLessThanOrEqual(distance(vertex, beyondBlue) + 1e-12);
    }
    // Sampling the edges directly, so "nearest" is checked against the whole
    // boundary rather than against three convenient points.
    const corners = [GAMUT_C.red, GAMUT_C.green, GAMUT_C.blue];
    for (let index = 0; index < 3; index += 1) {
      const a = corners[index] as Point;
      const b = corners[(index + 1) % 3] as Point;
      for (let t = 0; t <= 1; t += 0.01) {
        const sample = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        expect(best).toBeLessThanOrEqual(distance(sample, beyondBlue) + 1e-12);
      }
    }
  });

  it("does not return NaN for a non-finite point", () => {
    const clamped = clampToGamut({ x: Number.NaN, y: 0.3 }, GAMUT_C);
    expect(Number.isFinite(clamped.x)).toBe(true);
    expect(Number.isFinite(clamped.y)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* The conversions                                                            */
/* -------------------------------------------------------------------------- */

describe("hue and saturation ↔ xy", () => {
  /** True when the gamut did not have to move the point. */
  const unclamped = (point: Point, gamut: Gamut): boolean => {
    const clamped = clampToGamut(point, gamut);
    return Math.abs(clamped.x - point.x) < 1e-9 && Math.abs(clamped.y - point.y) < 1e-9;
  };

  /**
   * A triangle large enough to contain the whole sRGB gamut, so converting
   * through it never clamps.
   *
   * Needed because "did this colour get clamped?" cannot be asked of
   * `hueSaturationToXy`'s *output* — the output is always in gamut, that being
   * the point of the function. Asking it that way is how the first version of
   * the round-trip test below let four saturated blues through: they were
   * clamped, the check said otherwise, and the drift was blamed on float error.
   * Converting through this gamut first gives the unclamped point to compare.
   */
  const WIDE: Gamut = {
    red: { x: 0.8, y: 0.2 },
    green: { x: 0.05, y: 0.9 },
    blue: { x: 0.05, y: 0.0 },
  };

  it("reproduces the sRGB primaries through a gamut that cannot clamp", () => {
    // Two jobs: it pins the forward conversion against externally known values,
    // and it establishes that WIDE really does leave sRGB alone — without which
    // the round-trip test below would be filtering on a lie again.
    for (const [hue, x, y] of [
      [0, 0.64, 0.33],
      [120, 0.3, 0.6],
      [240, 0.15, 0.06],
    ] as const) {
      const xy = hueSaturationToXy({ h: hue, s: 1 }, WIDE);
      expect(xy.x).toBeCloseTo(x, 3);
      expect(xy.y).toBeCloseTo(y, 3);
      expect(unclamped(xy, WIDE)).toBe(true);
    }
  });

  /**
   * Hue is an angle, so 0 and 359.999… are adjacent, not 360 apart.
   *
   * The same trap `sameHue` in the host exists for. A linear comparison here
   * reports the round-trip of red as catastrophically broken when it is correct
   * to fourteen decimal places.
   */
  const hueGap = (a: number, b: number): number => {
    const difference = Math.abs(a - b) % 360;
    return Math.min(difference, 360 - difference);
  };

  it("round-trips exactly for every colour the gamut can reach", () => {
    // The property the sRGB working space was chosen for: values on this
    // boundary come from a colour picker rendered in sRGB, so a colour the UI
    // can produce must come back unchanged.
    let checked = 0;
    let skipped = 0;
    for (let hue = 0; hue < 360; hue += 5) {
      for (const saturation of [0.2, 0.5, 0.8, 1]) {
        // The unclamped point, so "would gamut C move this?" is answerable.
        const raw = hueSaturationToXy({ h: hue, s: saturation }, WIDE);
        if (!unclamped(raw, GAMUT_C)) {
          skipped += 1;
          continue;
        }
        const xy = hueSaturationToXy({ h: hue, s: saturation }, GAMUT_C);
        expect(xy).toEqual(raw);

        const read = xyToHueSaturation(xy, GAMUT_C);
        expect(hueGap(read.h, hue)).toBeLessThan(1e-9);
        expect(read.s).toBeCloseTo(saturation, 9);
        checked += 1;
      }
    }
    // Guards against the loop skipping everything and passing vacuously.
    expect(checked).toBeGreaterThan(200);
    // And against the opposite mistake: gamut C is genuinely narrower than sRGB
    // in the blues, so a run where nothing was skipped would mean the filter had
    // stopped filtering.
    expect(skipped).toBeGreaterThan(0);
  });

  it("clamps a colour the bulb cannot reach instead of asking for it", () => {
    const unclampedBlue = hueSaturationToXy({ h: 240, s: 1 }, WIDE);

    // Gamut C's blue corner is at x 0.1532, y 0.0475, so sRGB blue falls just
    // outside it — the real case, not a contrived one. The driver must ask for
    // the nearest reachable blue rather than one the bulb will silently
    // substitute for.
    const clampedBlue = hueSaturationToXy({ h: 240, s: 1 }, GAMUT_C);
    expect(clampedBlue).not.toEqual(unclampedBlue);
    expect(unclamped(clampedBlue, GAMUT_C)).toBe(true);

    // And what comes back is still recognisably blue.
    const read = xyToHueSaturation(clampedBlue, GAMUT_C);
    expect(hueGap(read.h, 240)).toBeLessThan(15);
    expect(read.s).toBeGreaterThan(0.9);
  });

  it("returns a usable hue for a colour outside sRGB", () => {
    // Gamut C's green primary is greener than sRGB can express, so the inverse
    // matrix produces a negative channel. Clamping it to zero must still leave a
    // green a colour picker can display.
    const read = xyToHueSaturation(GAMUT_C.green, GAMUT_C);
    expect(read.h).toBeGreaterThan(90);
    expect(read.h).toBeLessThan(160);
    expect(read.s).toBeCloseTo(1, 2);
  });

  it("always answers with a finite hue in range", () => {
    for (const point of [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: -5, y: -5 },
      { x: Number.NaN, y: 0.3 },
      { x: 0.3, y: Number.NaN },
    ]) {
      const read = xyToHueSaturation(point, GAMUT_C);
      expect(Number.isFinite(read.h)).toBe(true);
      expect(read.h).toBeGreaterThanOrEqual(0);
      expect(read.h).toBeLessThan(360);
      expect(read.s).toBeGreaterThanOrEqual(0);
      expect(read.s).toBeLessThanOrEqual(1);
    }
  });

  it("keeps a produced xy inside the gamut whatever it is handed", () => {
    for (const hue of [-720, 0, 45, 200, 359.9, 1000]) {
      for (const saturation of [-1, 0, 0.5, 1, 3]) {
        const xy = hueSaturationToXy({ h: hue, s: saturation }, GAMUT_C);
        expect(unclamped(xy, GAMUT_C)).toBe(true);
      }
    }
  });

  it("honours a narrower gamut than C", () => {
    // Gamut B, the older colour bulbs. A saturated green must land inside B's
    // much smaller triangle, not inside C's.
    const gamutB: Gamut = {
      red: { x: 0.675, y: 0.322 },
      green: { x: 0.409, y: 0.518 },
      blue: { x: 0.167, y: 0.04 },
    };
    const inB = hueSaturationToXy({ h: 120, s: 1 }, gamutB);
    const inC = hueSaturationToXy({ h: 120, s: 1 }, GAMUT_C);
    expect(unclamped(inB, gamutB)).toBe(true);
    // The narrower gamut must actually change the answer, or the parameter is
    // being ignored and every bulb would be driven as though it were gamut C.
    expect(inB).not.toEqual(inC);
  });
});
