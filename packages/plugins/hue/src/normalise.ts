/**
 * Between a CLIP v2 light resource and the contract's `LightState`.
 *
 * The contract is normalised — `brightness` 0–1, colour temperature in absolute
 * Kelvin, colour as HSV — and the bridge is not: percentages, **mirek**, and CIE
 * xy. Converting here, in the driver, is what `state.ts` asks for and the reason
 * it chose Kelvin: mirek is reciprocal, so a slider built on it runs backwards.
 *
 * # Capability is read, not guessed
 *
 * The Elgato driver has a `variants.ts` full of product-name matching, because a
 * Key Light does not say what it can do. A bridge does: a white-only bulb has no
 * `color` object, an on/off plug has no `dimming`, and a colour-temperature
 * range arrives as `mirek_schema`. So `profileOf` reads the resource instead of
 * consulting a table, and hardware released after this file was written is
 * handled correctly with no change.
 *
 * # `LightProfile` exists so the driver can cache capability without caching state
 *
 * Writing a patch needs to know things about a light that never change — does it
 * dim, how dim can it go, which mirek range, which gamut. Reading its `on` and
 * `brightness` is state, and state belongs to the host; a driver-side copy would
 * be a second source of truth to keep in step.
 *
 * Those two things arrive in the same JSON object, so keeping the object would
 * quietly mean keeping both. `profileOf` splits them at the boundary: what the
 * driver caches is a `LightProfile`, which structurally cannot hold `on` or
 * `brightness`. `toWirePatch` takes the profile, not the resource, so there is no
 * path by which stale state could reach a write.
 *
 * # Why this file does not import the host's `units.ts`
 *
 * It cannot: a plugin may import `@monkideck/plugin-api` and nothing else, and
 * the contract deliberately exports one runtime value so that runtime-loaded
 * plugins never have to agree on whose copy of a helper they are running. So
 * `1e6 / x` appears here as well as in the host. That is a duplicated formula,
 * not a duplicated decision — the host's copy answers a different question
 * ("are these two Kelvin values the same setting?").
 */

import type {
  DeviceSupports,
  LightColor,
  LightState,
  LightStatePatch,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import type { WireLight } from "./clip-v2.js";
import {
  clampToGamut,
  hueSaturationToXy,
  readGamut,
  xyToHueSaturation,
  type Gamut,
} from "./color.js";

const MIREK_SCALE = 1_000_000;
const BRIGHTNESS_MAX = 100;

/**
 * The range every Hue colour-temperature light has reported since CLIP v2
 * shipped: 153 mirek (≈6535 K) to 500 mirek (2000 K).
 *
 * Only used when a light claims `color_temperature` but omits `mirek_schema`.
 * Reading the light's own schema is always preferred — this is the floor under a
 * payload missing a field, not a default anyone should rely on.
 */
export const DEFAULT_MIREK_RANGE = { min: 153, max: 500 } as const;

/**
 * A light with no `dimming` object has exactly one level, and it is on.
 *
 * The contract makes `brightness` required, so something has to be reported.
 * Full is the truthful answer — the light really is at its only level — and
 * `supports.brightness` being false is what stops the UI drawing a slider.
 * Reporting 0 when off would be the other option and is worse: it would make an
 * on/off plug look like a dimmer someone had turned all the way down.
 */
const UNDIMMABLE_BRIGHTNESS = 1;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function deviceError(message: string): PluginError {
  return { kind: "device", message };
}

export function mirekToKelvin(mirek: number): number {
  return Math.round(MIREK_SCALE / mirek);
}

export function kelvinToMirek(kelvin: number): number {
  return Math.round(MIREK_SCALE / kelvin);
}

/* -------------------------------------------------------------------------- */
/* What the light can do                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The unchanging half of a light resource: what it can do, never what it is
 * doing. See the header for why the split is enforced by the type.
 */
export type LightProfile = {
  readonly id: string;
  readonly name: string;
  readonly model?: string;
  readonly dimmable: boolean;
  /** Percent. The dimmest level the light accepts; 1 when it does not say. */
  readonly minDimLevel: number;
  /** Mirek bounds, absent when the light has no colour-temperature control. */
  readonly mirek?: { readonly min: number; readonly max: number };
  /** Absent when the light has no colour channel. */
  readonly gamut?: Gamut;
};

function mirekRangeOf(light: WireLight): { min: number; max: number } {
  const schema = light.color_temperature?.mirek_schema;
  const min = schema?.mirek_minimum;
  const max = schema?.mirek_maximum;
  return isNumber(min) && isNumber(max) && min > 0 && max > min
    ? { min, max }
    : { ...DEFAULT_MIREK_RANGE };
}

/**
 * Split a resource into the half worth remembering.
 *
 * `model` is threaded in from the separate device resource, which is fetched
 * best-effort — see index.ts.
 */
export function profileOf(light: WireLight, model?: string): LightProfile {
  const floor = light.dimming?.min_dim_level;
  return {
    id: light.id ?? "",
    name: light.metadata?.name ?? "Hue light",
    ...(model === undefined || model.length === 0 ? {} : { model }),
    dimmable: light.dimming !== undefined,
    minDimLevel: isNumber(floor) && floor > 0 ? floor : 1,
    ...(light.color_temperature === undefined ? {} : { mirek: mirekRangeOf(light) }),
    ...(light.color === undefined ? {} : { gamut: readGamut(light.color.gamut) }),
  };
}

/**
 * `DeviceSupports`, derived from the profile.
 *
 * The Kelvin bounds **swap** relative to the mirek bounds, because mirek is
 * reciprocal: the smallest mirek is the largest Kelvin. Getting this backwards
 * produces a range whose minimum exceeds its maximum, which the host's
 * `clampKelvin` collapses to a single value — a bug that presents as "colour
 * temperature does not move" rather than as a unit error.
 */
export function supportsFor(profile: LightProfile): DeviceSupports {
  return {
    brightness: profile.dimmable,
    color: profile.gamut !== undefined,
    ...(profile.mirek === undefined
      ? {}
      : {
          ct: {
            minK: mirekToKelvin(profile.mirek.max),
            maxK: mirekToKelvin(profile.mirek.min),
          },
        }),
  };
}

/* -------------------------------------------------------------------------- */
/* Bridge → contract                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Read a light resource as a `LightState`.
 *
 * `on` is required: a light that does not report whether it is on is not a light
 * this driver can represent, and guessing would put a lie in front of the user.
 * Everything else has a defined fallback.
 */
export function toLightState(light: WireLight): Result<LightState> {
  const on = light.on?.on;
  if (typeof on !== "boolean") {
    return { ok: false, error: deviceError("light has no boolean `on.on` field") };
  }

  const reported = light.dimming?.brightness;
  const brightness =
    light.dimming === undefined
      ? UNDIMMABLE_BRIGHTNESS
      : isNumber(reported)
        ? clamp(reported / BRIGHTNESS_MAX, 0, 1)
        : 0;

  const color = readColor(light, brightness);
  return {
    ok: true,
    value: { on, brightness, ...(color === undefined ? {} : { color }) },
  };
}

/**
 * Which colour mode the light is in.
 *
 * **Colour temperature wins when the bridge says it is valid.** This is the
 * opposite precedence to the Elgato driver, for a concrete reason: a Hue colour
 * bulb sitting at 2700 K reports *both* a `color_temperature.mirek` and the
 * `color.xy` equivalent of that white, simultaneously. `mirek_valid` is the
 * bridge's own statement of which is the real setting, so it is the
 * discriminator. Preferring xy would show a colour picker with a washed-out
 * orange selected every time someone chose a warm white.
 */
function readColor(light: WireLight, brightness: number): LightColor | undefined {
  const temperature = light.color_temperature;
  if (
    temperature?.mirek_valid === true &&
    isNumber(temperature.mirek) &&
    temperature.mirek > 0
  ) {
    return { mode: "ct", kelvin: mirekToKelvin(temperature.mirek) };
  }

  const xy = light.color?.xy;
  if (xy !== undefined && isNumber(xy.x) && isNumber(xy.y)) {
    const { h, s } = xyToHueSaturation(
      { x: xy.x, y: xy.y },
      readGamut(light.color?.gamut),
    );
    // HSV's V is the dimmer, which the bridge keeps in a separate field. See
    // color.ts: the chromaticity conversion is deliberately value-free.
    return { mode: "hsv", h, s, v: brightness };
  }

  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Contract → bridge                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The body of a `PUT /clip/v2/resource/light/<id>`.
 *
 * Genuinely partial, unlike the Elgato driver's read–modify–write: CLIP v2
 * merges what is sent and leaves absent fields untouched, which is exactly the
 * contract's own `LightStatePatch` semantics. So the patch translates one to one
 * and no GET is needed *before* writing. One is still needed after — see
 * index.ts.
 */
export type WirePatch = {
  on?: { on: boolean };
  dimming?: { brightness: number };
  color_temperature?: { mirek: number };
  color?: { xy: { x: number; y: number } };
};

/**
 * Never send `dimming.brightness: 0`.
 *
 * Zero is not "off" to a bridge — off is `on: false` — and firmware rejects a
 * dimming level of zero as out of range, so a user dragging the slider to the
 * bottom would get a failed apply rather than a dim light. The value is floored
 * at the light's own `min_dim_level` instead, which is the dimmest thing it can
 * actually do.
 *
 * The tempting alternative, translating brightness 0 into `on: false`, is wrong
 * for a reason the contract states directly: absent fields mean "leave alone". A
 * patch naming only `brightness` must not also change `on`.
 */
function dimmingFor(profile: LightProfile, brightness: number): number {
  return clamp(
    clamp(brightness, 0, 1) * BRIGHTNESS_MAX,
    profile.minDimLevel,
    BRIGHTNESS_MAX,
  );
}

/**
 * Translate a patch, refusing what this light cannot do.
 *
 * A refusal rather than a silent drop: dropping an unsupported field would make
 * `applyState` report success while the colour never changed, which is the
 * failure mode that gets reported as "the app is broken" and debugged for an
 * hour. The host normalises against `supports` before it gets here, so reaching
 * one of these is defence in depth rather than the expected path.
 */
export function toWirePatch(
  profile: LightProfile,
  patch: LightStatePatch,
): Result<WirePatch> {
  const wire: WirePatch = {};

  if (patch.on !== undefined) wire.on = { on: patch.on };

  if (patch.brightness !== undefined) {
    if (!profile.dimmable) {
      return {
        ok: false,
        error: deviceError("this light has no dimmer; it can only be on or off"),
      };
    }
    wire.dimming = { brightness: dimmingFor(profile, patch.brightness) };
  }

  if (patch.color !== undefined) {
    if (patch.color.mode === "ct") {
      if (profile.mirek === undefined) {
        return {
          ok: false,
          error: deviceError("this light has no colour-temperature control"),
        };
      }
      // Clamped in the device's own unit, last. The host already clamped in
      // Kelvin, but rounding between reciprocal units can land one step outside.
      wire.color_temperature = {
        mirek: clamp(
          kelvinToMirek(patch.color.kelvin),
          profile.mirek.min,
          profile.mirek.max,
        ),
      };
    } else {
      const gamut = profile.gamut;
      if (gamut === undefined) {
        return { ok: false, error: deviceError("this light has no colour channel") };
      }
      const xy = clampToGamut(
        hueSaturationToXy({ h: patch.color.h, s: patch.color.s }, gamut),
        gamut,
      );
      wire.color = { xy: { x: xy.x, y: xy.y } };

      // HSV's V and the dimmer are one channel. An explicit `brightness` in the
      // same patch wins, being the more specific instruction; otherwise V sets
      // it — and only if the light has a dimmer to set.
      if (patch.brightness === undefined && profile.dimmable) {
        wire.dimming = { brightness: dimmingFor(profile, patch.color.v) };
      }
    }
  }

  if (Object.keys(wire).length === 0) {
    // An empty PUT would be a round-trip that changes nothing and still counts
    // against the bridge's command budget. `contract`, because a patch with no
    // fields is the caller's mistake rather than the device's.
    return {
      ok: false,
      error: {
        kind: "contract",
        message: "applyState was called with a patch that sets nothing",
        retryable: false,
      },
    };
  }

  return { ok: true, value: wire };
}
