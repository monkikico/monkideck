/**
 * CIE xy ↔ hue/saturation, and the gamut that makes the conversion meaningful.
 *
 * The contract is explicit that **the host never sees xy** (`state.ts`): xy is
 * uninterpretable without knowing which primaries a particular bulb has, and a
 * bulb's primaries are the bulb's business. So the conversion lives here, in the
 * driver that knows its own hardware, and the host sees hue and saturation.
 *
 * # The working space is sRGB, and that is a decision, not a default
 *
 * Turning xy into a hue angle requires choosing an RGB working space; different
 * choices put the same xy at different angles. A wide-gamut space would clip
 * fewer of the bulb's colours, which sounds like the better answer.
 *
 * It is not, because of which round-trip has to be tight. The values on this
 * boundary come from and go to a **colour picker rendered in a browser**, which
 * is sRGB by construction. Choosing sRGB makes `hsv → xy → hsv` exact to float
 * precision for every colour the UI can actually produce — the path a user
 * exercises every time they drag the picker and watch the state come back.
 * Choosing a wider space would trade that for fidelity in colours the UI has no
 * way to express.
 *
 * # Philips' own published matrices are not a matched pair
 *
 * The conversion guide on the Hue developer site gives an RGB→XYZ matrix and an
 * XYZ→RGB matrix that are **not inverses of each other** — inverting the first
 * gives 1.6118 where the second says 1.4628. Code that copies both round-trips
 * with a visible drift, and the drift is worst for saturated colours, which is
 * where anyone would notice it last. The pair below is the standard sRGB D65
 * pair, and `__tests__/color.test.ts` asserts the two multiply to the identity
 * rather than trusting that they do.
 *
 * # Value is the dimmer, not the colour
 *
 * `LightColor`'s HSV carries a `v`, but a Hue light keeps chromaticity
 * (`color.xy`) and brightness (`dimming.brightness`) in separate fields. So this
 * file deals only in hue and saturation, at a fixed value of 1, and
 * `normalise.ts` attaches `v` from the dimmer. Mixing them here would mean a
 * conversion whose output depended on the brightness slider.
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type Point = { readonly x: number; readonly y: number };

/** A bulb's three primaries, as the bridge reports them. */
export type Gamut = {
  readonly red: Point;
  readonly green: Point;
  readonly blue: Point;
};

/** Chromaticity with no brightness component. */
export type HueSaturation = { readonly h: number; readonly s: number };

/**
 * Philips gamut C — the widest of the three published triangles, covering the
 * modern colour-and-ambiance bulbs.
 *
 * Used **only** when the bridge does not report a gamut, which happens for
 * `gamut_type: "other"` and on older firmware. The widest triangle is the right
 * fallback because clamping is what a too-small triangle does to colours the
 * bulb could have shown, and a too-large one merely lets the bulb do its own
 * clamping — which it does anyway, and better, because it knows the truth.
 */
export const GAMUT_C: Gamut = {
  red: { x: 0.6915, y: 0.3038 },
  green: { x: 0.17, y: 0.7 },
  blue: { x: 0.1532, y: 0.0475 },
};

/* -------------------------------------------------------------------------- */
/* sRGB companding                                                            */
/* -------------------------------------------------------------------------- */

function toLinear(channel: number): number {
  return channel > 0.04045 ? ((channel + 0.055) / 1.055) ** 2.4 : channel / 12.92;
}

function fromLinear(channel: number): number {
  return channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
}

/**
 * Linear sRGB → CIE XYZ, D65. The one matrix in this file that is written down.
 */
export const XYZ_FROM_RGB: readonly (readonly number[])[] = [
  [0.4124564, 0.3575761, 0.1804375],
  [0.2126729, 0.7151522, 0.072175],
  [0.0193339, 0.119192, 0.9503041],
];

/** Inverse of a 3×3 matrix by its adjugate. Throws on a singular matrix. */
export function invert3(
  matrix: readonly (readonly number[])[],
): readonly (readonly number[])[] {
  const at = (row: number, column: number): number => matrix[row]?.[column] ?? 0;
  const [a, b, c] = [at(0, 0), at(0, 1), at(0, 2)];
  const [d, e, f] = [at(1, 0), at(1, 1), at(1, 2)];
  const [g, h, i] = [at(2, 0), at(2, 1), at(2, 2)];

  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
  const determinant = a * A + b * B + c * C;
  if (determinant === 0) throw new Error("colour matrix is singular");

  return [
    [A / determinant, (c * h - b * i) / determinant, (b * f - c * e) / determinant],
    [B / determinant, (a * i - c * g) / determinant, (c * d - a * f) / determinant],
    [C / determinant, (b * g - a * h) / determinant, (a * e - b * d) / determinant],
  ];
}

/**
 * CIE XYZ → linear sRGB, **derived** rather than transcribed.
 *
 * The published sRGB inverse is a familiar table and copying it would read more
 * plainly. It would also reintroduce, in a milder form, exactly the defect this
 * file's header describes in Philips' guide: two independently rounded 7-digit
 * matrices are inverses only to about 1.4e-7, which is enough to stop a colour
 * round-tripping to itself. Deriving the second from the first makes the pair
 * exact by construction, so there is no residual to budget for and no way for a
 * future edit to leave them disagreeing.
 *
 * `__tests__/color.test.ts` still checks the derived matrix against the
 * published one — a typo in the forward matrix above would produce an inverse
 * that no longer resembles the well-known table, which is the failure a
 * self-consistent pair cannot catch on its own.
 */
export const RGB_FROM_XYZ: readonly (readonly number[])[] = invert3(XYZ_FROM_RGB);

function apply(
  matrix: readonly (readonly number[])[],
  a: number,
  b: number,
  c: number,
): readonly [number, number, number] {
  const row = (index: number): number => {
    const values = matrix[index] ?? [];
    return (values[0] ?? 0) * a + (values[1] ?? 0) * b + (values[2] ?? 0) * c;
  };
  return [row(0), row(1), row(2)];
}

/* -------------------------------------------------------------------------- */
/* HSV ↔ RGB                                                                  */
/* -------------------------------------------------------------------------- */

export function wrapHue(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  return ((degrees % 360) + 360) % 360;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Standard HSV → RGB, all channels 0–1. */
export function hsvToRgb(
  h: number,
  s: number,
  v: number,
): readonly [number, number, number] {
  const hue = wrapHue(h) / 60;
  const saturation = clamp(s, 0, 1);
  const value = clamp(v, 0, 1);

  const chroma = value * saturation;
  const second = chroma * (1 - Math.abs((hue % 2) - 1));
  const match = value - chroma;

  const sector = Math.floor(hue) % 6;
  const triples: readonly (readonly [number, number, number])[] = [
    [chroma, second, 0],
    [second, chroma, 0],
    [0, chroma, second],
    [0, second, chroma],
    [second, 0, chroma],
    [chroma, 0, second],
  ];
  const [r, g, b] = triples[sector] ?? [0, 0, 0];
  return [r + match, g + match, b + match];
}

/** Standard RGB → HSV. Hue is 0–360, saturation and value 0–1. */
export function rgbToHsv(
  r: number,
  g: number,
  b: number,
): { readonly h: number; readonly s: number; readonly v: number } {
  const red = clamp(r, 0, 1);
  const green = clamp(g, 0, 1);
  const blue = clamp(b, 0, 1);

  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === red) h = 60 * (((green - blue) / delta) % 6);
    else if (max === green) h = 60 * ((blue - red) / delta + 2);
    else h = 60 * ((red - green) / delta + 4);
  }

  return { h: wrapHue(h), s: max === 0 ? 0 : delta / max, v: max };
}

/* -------------------------------------------------------------------------- */
/* The gamut triangle                                                         */
/* -------------------------------------------------------------------------- */

function isPoint(value: unknown): value is Point {
  if (typeof value !== "object" || value === null) return false;
  const { x, y } = value as { x?: unknown; y?: unknown };
  return (
    typeof x === "number" &&
    Number.isFinite(x) &&
    typeof y === "number" &&
    Number.isFinite(y)
  );
}

/** Twice the signed area. Zero means the three points are collinear. */
function doubleArea(gamut: Gamut): number {
  const { red, green, blue } = gamut;
  return (green.x - red.x) * (blue.y - red.y) - (blue.x - red.x) * (green.y - red.y);
}

/**
 * Read a gamut off an untrusted payload, falling back to gamut C.
 *
 * A **degenerate** triangle falls back too, and that is the case worth having a
 * guard for: three collinear points are not obviously wrong on inspection, but
 * every colour clamps onto a line, so the bulb can only ever show a handful of
 * shades and nothing in the driver looks broken. Cheaper to reject the shape
 * than to debug the symptom.
 */
export function readGamut(raw: unknown): Gamut {
  if (typeof raw !== "object" || raw === null) return GAMUT_C;
  const { red, green, blue } = raw as {
    red?: unknown;
    green?: unknown;
    blue?: unknown;
  };
  if (!isPoint(red) || !isPoint(green) || !isPoint(blue)) return GAMUT_C;

  const gamut: Gamut = {
    red: { x: red.x, y: red.y },
    green: { x: green.x, y: green.y },
    blue: { x: blue.x, y: blue.y },
  };
  return Math.abs(doubleArea(gamut)) < 1e-6 ? GAMUT_C : gamut;
}

function closestOnSegment(a: Point, b: Point, p: Point): Point {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lengthSquared = abx * abx + aby * aby;
  if (lengthSquared === 0) return a;
  const t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lengthSquared, 0, 1);
  return { x: a.x + abx * t, y: a.y + aby * t };
}

function distanceSquared(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function insideGamut(point: Point, gamut: Gamut): boolean {
  const { red, green, blue } = gamut;
  const cross = (a: Point, b: Point): number =>
    (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
  const ab = cross(red, green);
  const bc = cross(green, blue);
  const ca = cross(blue, red);
  // Zero counts as inside, so a point exactly on an edge is not nudged.
  const negative = ab < 0 || bc < 0 || ca < 0;
  const positive = ab > 0 || bc > 0 || ca > 0;
  return !(negative && positive);
}

/**
 * The nearest colour this bulb can actually produce.
 *
 * A saturated sRGB blue sits outside every Hue gamut, so asking for it
 * unclamped means the bridge substitutes something of its own choosing and the
 * state that comes back does not resemble what was sent. Clamping here means the
 * driver knows what it asked for.
 */
export function clampToGamut(point: Point, gamut: Gamut): Point {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return gamut.red;
  if (insideGamut(point, gamut)) return point;

  const { red, green, blue } = gamut;
  const candidates = [
    closestOnSegment(red, green, point),
    closestOnSegment(green, blue, point),
    closestOnSegment(blue, red, point),
  ];
  let best = candidates[0] as Point;
  let bestDistance = distanceSquared(best, point);
  for (const candidate of candidates.slice(1)) {
    const distance = distanceSquared(candidate, point);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* The conversions                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Hue and saturation → the xy the bridge wants, clamped to what the bulb can do.
 *
 * Value is fixed at 1: chromaticity is independent of the dimmer, and the dimmer
 * is a separate field on the wire.
 */
export function hueSaturationToXy(hs: HueSaturation, gamut: Gamut): Point {
  const [r, g, b] = hsvToRgb(hs.h, hs.s, 1);
  const [X, Y, Z] = apply(XYZ_FROM_RGB, toLinear(r), toLinear(g), toLinear(b));
  const sum = X + Y + Z;
  // Only reachable for pure black, which cannot happen with value fixed at 1.
  if (sum <= 0) return clampToGamut(GAMUT_C.red, gamut);
  return clampToGamut({ x: X / sum, y: Y / sum }, gamut);
}

/**
 * The bridge's xy → hue and saturation.
 *
 * The point is clamped into the gamut first, which also removes the degenerate
 * `y = 0` case that would divide by zero — every real gamut triangle sits well
 * above it.
 *
 * Out-of-sRGB colours produce a negative channel — gamut C's green is greener
 * than sRGB can express — and **`rgbToHsv` is what clamps those to zero**, at
 * the end. An explicit `Math.max(channel, 0)` here reads as the obvious place to
 * do it and was written that way first; mutation testing showed it changed
 * nothing, because a negative survives the normalisation and the gamma curve as
 * a negative and is clamped anyway. Dead code that looks load-bearing is worse
 * than no code, so it is gone and this note replaces it. `rgbToHsv`'s own tests
 * pin the clamp that does the work.
 */
export function xyToHueSaturation(point: Point, gamut: Gamut): HueSaturation {
  const inGamut = clampToGamut(point, gamut);
  if (inGamut.y <= 0) return { h: 0, s: 0 };

  const X = inGamut.x / inGamut.y;
  const Y = 1;
  const Z = (1 - inGamut.x - inGamut.y) / inGamut.y;

  const linear = apply(RGB_FROM_XYZ, X, Y, Z);
  const peak = Math.max(...linear);
  // Normalised to the brightest channel: this is chromaticity, so the overall
  // level is meaningless and only the ratios carry the colour.
  const scaled = peak > 0 ? linear.map((channel) => channel / peak) : [0, 0, 0];

  const { h, s } = rgbToHsv(
    fromLinear(scaled[0] ?? 0),
    fromLinear(scaled[1] ?? 0),
    fromLinear(scaled[2] ?? 0),
  );
  return { h, s };
}
