/**
 * The device model. Deliberately thin.
 *
 * This is **not** Home Assistant's capability system: no gamut mapping, no
 * effects, no groups, no scenes, no transitions. Two devices is not enough
 * evidence to design an abstraction, and the agreed trigger for revisiting is
 * device #3, at which point Home Assistant's entity/`supported_features` model
 * is the reference design.
 *
 * What is here exists because two structural facts cannot be dodged even in a
 * thin model:
 *
 * 1. A Hue bridge is **one connection producing N lights**, while an Elgato Key
 *    Light is one connection producing one. Same shape, no special-casing.
 * 2. A Key Light has **no colour channel at all**, so the UI must be able to
 *    ask what a device can do — otherwise it branches on `pluginId`, which
 *    hardcodes the plugin list into the view layer. That is the specific thing
 *    `supports` exists to prevent.
 */

import type { DriverId, PluginId } from "./manifest.js";

/**
 * What a device can actually do. Three fields, and it should stay three.
 *
 * Growing this is how a thin model quietly becomes a bad capability system.
 * If a fourth field feels necessary, that is the signal to do the real
 * refactor rather than to add a fourth field.
 */
export type DeviceSupports = {
  readonly brightness: boolean;
  /**
   * Correlated colour temperature range in Kelvin, or absent if unsupported.
   *
   * Kelvin, not mired or mirek. Devices disagree on the unit and on the
   * direction — Elgato reports mired 143–344 (about 7000K down to 2900K), Hue
   * reports mirek 153–500 — and reciprocal units invert the axis, so a slider
   * built on them runs backwards. Normalising to Kelvin in the driver puts that
   * conversion next to the device that needs it, exactly once.
   */
  readonly ct?: { readonly minK: number; readonly maxK: number };
  readonly color: boolean;
};

/**
 * Colour as a **discriminated union**, not two optional fields.
 *
 * A light is in colour-temperature mode or in colour mode; it is never in both.
 * The original sketch had optional `kelvin` and `hsv` side by side, which makes
 * "both present" representable and leaves `applyState` with no defined answer
 * for which one wins. A union removes that question rather than documenting it.
 *
 * HSV rather than CIE xy: xy requires a per-bulb gamut to interpret, and gamut
 * mapping belongs in the driver that knows its own hardware. The host never
 * sees xy.
 */
export type LightColor =
  | { readonly mode: "ct"; readonly kelvin: number }
  | {
      readonly mode: "hsv";
      /** Hue in degrees, 0–360. */
      readonly h: number;
      /** Saturation, 0–1. */
      readonly s: number;
      /** Value, 0–1. */
      readonly v: number;
    };

/**
 * Normalised, plugin-agnostic light state.
 *
 * `brightness` is 0–1, not 0–100. Both launch devices use 0–100 but disagree on
 * whether it is an integer, and a normalised float keeps the UI, the store and
 * the reconciliation logic free of per-device scaling.
 */
export type LightState = {
  readonly on: boolean;
  readonly brightness: number;
  /** Absent when the device has neither colour nor colour-temperature control. */
  readonly color?: LightColor;
};

/**
 * A partial update. Absent fields mean "leave alone", never "set to default".
 *
 * Spelled out rather than written as `Partial<LightState>` so the intent is
 * visible at the call site, and so `color` cannot be narrowed to a half-built
 * union member.
 */
export type LightStatePatch = {
  readonly on?: boolean;
  readonly brightness?: number;
  readonly color?: LightColor;
};

/**
 * A device as the **driver** sees it.
 *
 * `key` is unique within the connection and is whatever the device natively
 * calls itself — a Hue light's resource id, an Elgato light's index. Drivers do
 * not invent globally unique ids, because global uniqueness is a host concern
 * and a driver that guesses at it will eventually collide with another plugin.
 */
export type DriverDevice = {
  readonly key: string;
  readonly name: string;
  readonly model?: string;
  readonly supports: DeviceSupports;
};

/**
 * A device as the **host** sees it, with an id the UI can key on.
 *
 * The host composes `id` from `pluginId`, `connectionId` and the driver's
 * `key`, which is why `DriverDevice` and this are separate types rather than
 * one type with an optional id.
 */
export type DeviceDescriptor = {
  readonly id: string;
  readonly pluginId: PluginId;
  readonly driverId: DriverId;
  readonly connectionId: string;
  readonly key: string;
  readonly name: string;
  readonly model?: string;
  readonly supports: DeviceSupports;
};

/** Addresses one device within one connection, from the driver's point of view. */
export type DeviceRef = {
  readonly connectionId: string;
  readonly key: string;
};
