/**
 * Between the device's units and the contract's.
 *
 * The contract is normalised — `brightness` 0–1, colour temperature in absolute
 * Kelvin — and the device is not: 0–100 integers and **mired**. Converting here,
 * in the driver, is the contract's explicit instruction and the reason
 * `state.ts` chose Kelvin: mired is reciprocal, so a slider built on it runs
 * backwards, and normalising once next to the hardware beats normalising in
 * every consumer.
 *
 * # Why this file does not import the host's `units.ts`
 *
 * It cannot. A plugin may import `@monkideck/plugin-api` and nothing else, and
 * the contract exports exactly one runtime value on purpose (see its
 * `version.ts`: the moment the contract contains logic, every runtime-loaded
 * plugin has to agree on which copy it is running). So `1e6 / x` is written out
 * again here. That is duplication of a formula, not of a decision — and the
 * host's copy exists for a different job entirely: deciding whether two Kelvin
 * values name the same device setting.
 *
 * # `on` is a number
 *
 * The device sends `0` and `1`, not `false` and `true`. Treating a JSON number
 * as truthy would make `0` false by luck rather than by intent, so it is
 * compared explicitly.
 */

import type {
  DeviceSupports,
  LightColor,
  LightState,
  LightStatePatch,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import type { WireLight } from "./api.js";
import { KEY_LIGHT_MIRED } from "./variants.js";

const MIRED_SCALE = 1_000_000;
const BRIGHTNESS_MAX = 100;
const SATURATION_MAX = 100;

/* -------------------------------------------------------------------------- */
/* Scalar conversion                                                          */
/* -------------------------------------------------------------------------- */

export function miredToKelvin(mired: number): number {
  return Math.round(MIRED_SCALE / mired);
}

export function kelvinToMired(kelvin: number): number {
  return Math.round(MIRED_SCALE / kelvin);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Clamped to what the hardware accepts.
 *
 * The host already clamps to `supports.ct`, so this is belt and braces — but the
 * host clamps in Kelvin and the device thinks in mired, and rounding between the
 * two can land one step outside. Clamping in the device's own unit, last, is the
 * only place that cannot be off by a rounding.
 */
export function kelvinToDeviceMired(kelvin: number): number {
  return clamp(kelvinToMired(kelvin), KEY_LIGHT_MIRED.min, KEY_LIGHT_MIRED.max);
}

function deviceError(message: string): PluginError {
  return { kind: "device", message };
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/* -------------------------------------------------------------------------- */
/* Device → contract                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Read one wire light as a `LightState`.
 *
 * `on` and `brightness` are required: a light that reports neither is not a
 * light this driver can represent, and inventing `off` would be a lie the UI
 * would render as fact. Colour fields are optional, because which ones appear is
 * what tells the variants apart.
 */
export function toLightState(
  light: WireLight,
  supports: DeviceSupports,
): Result<LightState> {
  if (!isNumber(light.on)) {
    return { ok: false, error: deviceError("light has no numeric `on` field") };
  }
  if (!isNumber(light.brightness)) {
    return { ok: false, error: deviceError("light has no numeric `brightness` field") };
  }

  const brightness = clamp(light.brightness / BRIGHTNESS_MAX, 0, 1);
  const color = readColor(light, supports, brightness);

  return {
    ok: true,
    value: {
      on: light.on === 1,
      brightness,
      ...(color === undefined ? {} : { color }),
    },
  };
}

function readColor(
  light: WireLight,
  supports: DeviceSupports,
  brightness: number,
): LightColor | undefined {
  // Colour mode wins when the device is reporting it: a Light Strip sends
  // hue/saturation *instead of* temperature, so their presence is the mode.
  if (supports.color && isNumber(light.hue) && isNumber(light.saturation)) {
    return {
      mode: "hsv",
      h: ((light.hue % 360) + 360) % 360,
      s: clamp(light.saturation / SATURATION_MAX, 0, 1),
      // The device has one brightness channel, and HSV's V is that channel.
      // Mirroring it is truthful about the hardware; inventing `1` would not be.
      v: brightness,
    };
  }
  if (supports.ct && isNumber(light.temperature) && light.temperature > 0) {
    return { mode: "ct", kelvin: miredToKelvin(light.temperature) };
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Contract → device                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Merge a patch onto the light as the device last reported it.
 *
 * **Read–modify–write, sending the whole light.** The device's PUT semantics for
 * a partial light object are not documented and this driver has no hardware to
 * establish them against, so it never relies on them: whatever comes back from
 * the GET is what goes out, with the patched fields replaced. One extra
 * round-trip per apply, in exchange for not silently resetting a field on
 * hardware nobody here has tested.
 *
 * > Worth revisiting in plan task 15, with a real light: if a partial PUT does
 * > merge, this becomes one request instead of two, which matters to the
 * > coordinator's rate limiting.
 *
 * The two colour modes are **mutually exclusive on the wire**, so setting one
 * clears the other. Leaving both would ask the device to be in two modes at once.
 */
export function applyPatchToWire(
  current: WireLight,
  patch: LightStatePatch,
): WireLight {
  const next: {
    on?: number;
    brightness?: number;
    temperature?: number;
    hue?: number;
    saturation?: number;
  } = { ...current };

  if (patch.on !== undefined) next.on = patch.on ? 1 : 0;

  if (patch.brightness !== undefined) {
    next.brightness = Math.round(clamp(patch.brightness, 0, 1) * BRIGHTNESS_MAX);
  }

  if (patch.color !== undefined) {
    if (patch.color.mode === "ct") {
      next.temperature = kelvinToDeviceMired(patch.color.kelvin);
      delete next.hue;
      delete next.saturation;
    } else {
      next.hue = ((patch.color.h % 360) + 360) % 360;
      next.saturation = Math.round(clamp(patch.color.s, 0, 1) * SATURATION_MAX);
      delete next.temperature;
      // HSV's V and the device's brightness are one channel. An explicit
      // `brightness` in the same patch wins, because it is the more specific
      // instruction; otherwise V sets it.
      if (patch.brightness === undefined) {
        next.brightness = Math.round(clamp(patch.color.v, 0, 1) * BRIGHTNESS_MAX);
      }
    }
  }

  return next;
}
