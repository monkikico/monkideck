/**
 * Choosing between white and colour on a device that does both.
 *
 * `LightColor` is a discriminated union: a light is in colour-temperature mode
 * or in colour mode, never both. A device that supports both therefore needs a
 * *choice* in the UI, not two sliders side by side — two sliders would suggest
 * the light is in both modes at once, which is the exact ambiguity the union
 * was chosen to remove.
 *
 * # Switching modes has to send a value
 *
 * There is no "colour mode, no colour". So the switch is itself an intent, and
 * it needs something to send. The rule, in order:
 *
 * 1. The last value seen for that mode on **this device** — if the light was at
 *    3000 K before the user tried a colour, going back to white should return
 *    to 3000 K rather than jumping to the middle of the range.
 * 2. Failing that, a documented default.
 *
 * The remembered values are seeded from the device's own state, so a light that
 * has only ever been white already has its white value on the first switch.
 */

import type { DeviceSupports, LightColor } from "@monkideck/plugin-api";

export type ColorMode = "ct" | "hsv";

/**
 * The starting colour when nothing has been seen in colour mode.
 *
 * Warm amber: unmistakably a colour, so the switch visibly did something, but
 * adjacent to warm white rather than a shock in a room someone is sitting in.
 */
export const DEFAULT_HSV = { h: 30, s: 0.6 } as const;

/** Which modes this device can actually be in. */
export function availableModes(supports: DeviceSupports): readonly ColorMode[] {
  const modes: ColorMode[] = [];
  if (supports.ct) modes.push("ct");
  if (supports.color) modes.push("hsv");
  return modes;
}

/**
 * Midpoint of the advertised range, rounded to the slider's step.
 *
 * Rounded so that the value the switch sends is one the slider can also
 * produce: an unrounded midpoint sits between two stops, and the first nudge of
 * the slider would jump rather than step.
 */
export function defaultKelvin(range: { minK: number; maxK: number }): number {
  const midpoint = (range.minK + range.maxK) / 2;
  return Math.round(midpoint / 50) * 50;
}

export type RememberedColors = {
  readonly ct?: number;
  readonly hsv?: { readonly h: number; readonly s: number };
};

/** Fold one observed state into what is remembered per mode. */
export function remember(
  previous: RememberedColors,
  color: LightColor | undefined,
): RememberedColors {
  if (!color) return previous;
  if (color.mode === "ct") {
    return previous.ct === color.kelvin ? previous : { ...previous, ct: color.kelvin };
  }
  const same = previous.hsv?.h === color.h && previous.hsv.s === color.s;
  return same ? previous : { ...previous, hsv: { h: color.h, s: color.s } };
}

/**
 * The colour to send when switching into `mode`.
 *
 * `v` is the device's current brightness rather than 1. On these devices HSV's
 * value and `LightState.brightness` are the same dimmer — the Hue driver
 * reports `v: brightness` — so sending 1 here would silently drive the light to
 * full whenever the user picked a colour.
 */
export function colorForMode(
  mode: ColorMode,
  supports: DeviceSupports,
  remembered: RememberedColors,
  brightness: number,
): LightColor | undefined {
  if (mode === "ct") {
    if (!supports.ct) return undefined;
    return { mode: "ct", kelvin: remembered.ct ?? defaultKelvin(supports.ct) };
  }
  if (!supports.color) return undefined;
  const { h, s } = remembered.hsv ?? DEFAULT_HSV;
  return { mode: "hsv", h, s, v: brightness };
}
