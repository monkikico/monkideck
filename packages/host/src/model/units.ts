/**
 * Unit conversion and the tolerance that falls out of it.
 *
 * # Why the host has a mired conversion at all
 *
 * `LightState` is Kelvin, and **drivers own the conversion** from whatever their
 * device speaks — that is settled in `state.ts` and is not re-litigated here. A
 * driver cannot import this module anyway: plugins may only import
 * `@monkideck/plugin-api`, which exports exactly one runtime value on purpose
 * (see its `version.ts`).
 *
 * So why does this file exist? Because the host needs the *consequence* of the
 * conversion, which is a question no driver can answer:
 *
 * > Two Kelvin values differ. Did the device disagree with us, or is it simply
 * > unable to represent the difference?
 *
 * Devices speak in **integer mired** (Elgato) or **integer mirek** (Hue) — the
 * same unit, `1e6 / kelvin`, under two names. That unit is reciprocal, so its
 * steps are wildly uneven in Kelvin: one step is about **4 K** at the warm end
 * and about **49 K** at the cold end. Ask an Elgato for 7000 K and it will
 * answer 6993 K, because mired 143 is the closest thing it has.
 *
 * A naive equality check therefore reports "the device disagreed" on **every
 * single write**, permanently, and the reconciliation state machine never
 * reaches `confirmed`. That is the bug this file exists to prevent, and it is
 * why `sameKelvin` lives next to the conversion rather than in the store.
 *
 * # The tolerance is expressed in the device's own unit
 *
 * `sameKelvin` does not take an epsilon in Kelvin, because there is no single
 * correct epsilon — 25 K is generous at 2000 K and too tight at 7000 K. It
 * compares the two values **as integer mired** and allows a difference of one
 * step. That is exactly "the device cannot represent anything between these",
 * needs no floating-point slack, and stays correct across the whole range.
 *
 * The same reasoning gives `sameBrightness`: both devices take integer 0–100,
 * so agreement is a difference of at most one percentage point, compared as
 * integers rather than as floats with a hand-picked epsilon.
 */

/** `mired = 1e6 / kelvin`. Hue calls the same unit "mirek". */
export const MIRED_SCALE = 1_000_000;

/** Device brightness is integer 0–100, so one step is 1% of the 0–1 range. */
export const BRIGHTNESS_STEPS = 100;

/** A colour-temperature range in Kelvin, matching `DeviceSupports["ct"]`. */
export type KelvinRange = { readonly minK: number; readonly maxK: number };

/** A range as a device reports it, in mired/mirek. */
export type MiredRange = { readonly min: number; readonly max: number };

/**
 * The two launch devices' advertised ranges, for tests and documentation.
 *
 * Not used for clamping at runtime — clamping reads `supports.ct`, which the
 * driver fills in from what the hardware actually reported. A Key Light Air has
 * a different range from a Key Light, and hardcoding either here would silently
 * clamp the other one wrong.
 */
export const ELGATO_MIRED_RANGE: MiredRange = { min: 143, max: 344 };
export const HUE_MIREK_RANGE: MiredRange = { min: 153, max: 500 };

/**
 * Clamp, tolerating garbage.
 *
 * A non-finite input returns `min`. `normalise.ts` rejects non-finite numbers
 * before they reach here, so this branch should be unreachable — but a total
 * function cannot leak `NaN` into the store, where it would render as an empty
 * slider with no error anywhere.
 */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Integer Kelvin from mired.
 *
 * Rounded, because 1 K is far below both perceptual and device resolution, and
 * an integer keeps stored state and log lines readable. Returns 0 for input
 * that names no colour temperature.
 */
export function miredToKelvin(mired: number): number {
  if (!Number.isFinite(mired) || mired <= 0) return 0;
  return Math.round(MIRED_SCALE / mired);
}

/** Integer mired from Kelvin. Returns 0 for input that names no temperature. */
export function kelvinToMired(kelvin: number): number {
  if (!Number.isFinite(kelvin) || kelvin <= 0) return 0;
  return Math.round(MIRED_SCALE / kelvin);
}

/**
 * Convert a device's mired range into the Kelvin range `supports.ct` wants.
 *
 * **The bounds swap.** The unit is reciprocal, so the *smallest* mired is the
 * *largest* Kelvin. Elgato's 143–344 mired is 2907–6993 K, not 6993–2907 K.
 * This is a one-line function because getting it wrong produces a slider that
 * runs backwards and a clamp that rejects every valid value — a bug worth a
 * named function and a test rather than an inline expression in two drivers.
 */
export function miredRangeToKelvin(range: MiredRange): KelvinRange {
  return {
    minK: miredToKelvin(range.max),
    maxK: miredToKelvin(range.min),
  };
}

/** 0–1. Out-of-range values are clamped, never rejected. */
export function clampBrightness(value: number): number {
  return clamp(value, 0, 1);
}

/** Clamped to what the device says it can do. */
export function clampKelvin(kelvin: number, range: KelvinRange): number {
  return Math.round(clamp(kelvin, range.minK, range.maxK));
}

/**
 * Wrap a hue into 0–360.
 *
 * **Wrapped, not clamped**, because hue is an angle: 370° is 10°, and clamping
 * it to 360° would turn a small rotation past the top of the wheel into a jump
 * back to red. Every other quantity here clamps; this one must not.
 */
export function wrapHue(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  return ((degrees % 360) + 360) % 360;
}

/**
 * How many Kelvin one integer mired step spans near `kelvin`.
 *
 * `d(1e6/m)/dm = -1e6/m²`, and `m = 1e6/K`, so the step is `K² / 1e6`. About
 * 4 K at 2000 K and 49 K at 7000 K.
 *
 * Exported because the UI needs it too: a Kelvin slider with a fixed step of 1
 * offers dozens of positions that all mean the same thing to the device.
 */
export function kelvinStepAt(kelvin: number): number {
  if (!Number.isFinite(kelvin) || kelvin <= 0) return 0;
  return (kelvin * kelvin) / MIRED_SCALE;
}

/**
 * Do these two Kelvin values name the same device setting?
 *
 * Compared as integer mired, allowing one step. See the header: an epsilon in
 * Kelvin cannot be right at both ends of the range, and this comparison needs
 * no epsilon at all.
 */
export function sameKelvin(a: number, b: number): boolean {
  const miredA = kelvinToMired(a);
  const miredB = kelvinToMired(b);
  if (miredA === 0 || miredB === 0) return false;
  return Math.abs(miredA - miredB) <= 1;
}

/**
 * Do these two hues name the same angle?
 *
 * **Compared cyclically**, so 359.5° and 0.5° are one degree apart rather than
 * 359. A linear comparison would report a light sitting just past red as
 * maximally disagreeing with itself on every poll.
 */
export function sameHue(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const difference = Math.abs(wrapHue(a) - wrapHue(b));
  return Math.min(difference, 360 - difference) <= 1;
}

/** As `sameKelvin`, in the integer 0–100 both devices actually accept. */
export function sameBrightness(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return (
    Math.abs(Math.round(a * BRIGHTNESS_STEPS) - Math.round(b * BRIGHTNESS_STEPS)) <= 1
  );
}
