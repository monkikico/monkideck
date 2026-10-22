/**
 * Which Elgato this is, and therefore what it can do.
 *
 * # Two sources of evidence, and the second one wins
 *
 * `accessory-info` reports a `productName`, which is the obvious thing to switch
 * on. It is also the fragile thing to switch on: the plan's own risk note says
 * these shapes differ across products and firmware, and a product released after
 * this file was written matches nothing.
 *
 * So the name is only a **first guess**, and the light payload gets the final
 * word. A device that reports `hue`/`saturation` has a colour channel whatever it
 * calls itself; a device that reports `temperature` has colour temperature. That
 * is evidence rather than a lookup table, and it is self-correcting for hardware
 * nobody has seen yet.
 *
 * The fallback, per the plan's instruction, is **brightness and colour
 * temperature only** — the conservative choice, because a `supports` block that
 * over-promises makes the UI draw a colour picker the device will refuse.
 */

import type { DeviceSupports } from "@monkideck/plugin-api";

/**
 * The Key Light family's colour-temperature range, in Kelvin.
 *
 * Derived from the documented mired range 143–344 (`1e6 / mired`). **Not
 * measured against hardware** — plan task 15 owns confirming it. It is a
 * constant here because `accessory-info` does not report a range, so there is
 * nothing to read it from.
 *
 * Kelvin, not mired, because the contract's `LightState` is Kelvin: conversion is
 * the driver's job precisely so it happens once, here, next to the device that
 * needs it.
 */
export const KEY_LIGHT_CT = { minK: 2907, maxK: 6993 } as const;

/** Mired bounds as the device reports and accepts them. */
export const KEY_LIGHT_MIRED = { min: 143, max: 344 } as const;

/** What a product name suggests, before the light payload is consulted. */
export type VariantGuess = {
  /** Human-facing, for logs and refusal messages. */
  readonly label: string;
  readonly color: boolean;
};

/**
 * Matched on a lower-cased substring, most specific first.
 *
 * Substring rather than equality because Elgato prefixes the brand
 * ("Elgato Key Light Air") and has changed the prefix before. Order matters:
 * "key light mini" must be tested before "key light".
 */
const KNOWN: readonly { readonly needle: string; readonly variant: VariantGuess }[] = [
  { needle: "light strip", variant: { label: "Light Strip", color: true } },
  { needle: "key light mini", variant: { label: "Key Light Mini", color: false } },
  { needle: "key light air", variant: { label: "Key Light Air", color: false } },
  { needle: "key light", variant: { label: "Key Light", color: false } },
  { needle: "ring light", variant: { label: "Ring Light", color: false } },
];

/** `undefined` when the name matches nothing known. */
export function guessVariant(
  productName: string | undefined,
): VariantGuess | undefined {
  if (typeof productName !== "string") return undefined;
  const needle = productName.toLowerCase();
  return KNOWN.find((entry) => needle.includes(entry.needle))?.variant;
}

/** What the light payload itself proves, regardless of the product name. */
export type LightEvidence = {
  readonly hasTemperature: boolean;
  readonly hasHueSaturation: boolean;
};

/**
 * Read the evidence out of a light payload.
 *
 * `some`, not `every`: a multi-light device with one colour light has a colour
 * light, and `supports` is per-device anyway once the host has split them out.
 */
export function evidenceFrom(
  lights: readonly {
    readonly temperature?: number;
    readonly hue?: number;
    readonly saturation?: number;
  }[],
): LightEvidence {
  return {
    hasTemperature: lights.some((light) => typeof light.temperature === "number"),
    hasHueSaturation: lights.some(
      (light) => typeof light.hue === "number" && typeof light.saturation === "number",
    ),
  };
}

/**
 * Combine the two.
 *
 * `brightness` is `true` unconditionally: every product in the family dims, and
 * a device that somehow did not would simply refuse the write, which the host
 * already reports.
 */
export function supportsFor(
  guess: VariantGuess | undefined,
  evidence: LightEvidence,
): DeviceSupports {
  // Evidence beats the name in both directions. A Light Strip reporting only
  // `temperature` gets no colour picker; an unrecognised product reporting
  // `hue` gets one.
  const color =
    evidence.hasHueSaturation || (guess?.color === true && !evidence.hasTemperature);

  return {
    brightness: true,
    color,
    // `ct` appears when the device is actually reporting `temperature`, and as
    // the conservative default for anything that is not a colour device — which
    // is the plan's instruction for an unrecognised product.
    //
    // A colour device reporting only hue/saturation gets **no** `ct`: nothing
    // here is evidence it accepts a temperature, and over-promising makes the UI
    // draw a control the device will refuse. If it starts reporting one, `ct`
    // appears at the next `listDevices` — which is why `supports` is recomputed
    // there rather than frozen at `connect`.
    ...(evidence.hasTemperature || !color ? { ct: { ...KEY_LIGHT_CT } } : {}),
  };
}

/** Display label for a device, falling back through what the device told us. */
export function describeVariant(
  guess: VariantGuess | undefined,
  productName: string | undefined,
): string {
  if (guess) return guess.label;
  if (typeof productName === "string" && productName.trim().length > 0) {
    return productName.trim();
  }
  return "Elgato light";
}
