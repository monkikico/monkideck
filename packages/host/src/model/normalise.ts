/**
 * Turning what a driver said into something the store can hold.
 *
 * # Two different failures, two different answers
 *
 * A driver can hand back a `LightState` that is wrong in two quite different
 * ways, and conflating them produces either a brittle app or a silent one:
 *
 * 1. **Unusable** — `on` is not a boolean, `brightness` is a string, `color`
 *    has a mode nobody defined. Nothing sensible can be salvaged, so this
 *    returns `Err` with kind `contract` and the caller faults the device. This
 *    is invariant 11: a plugin's code runs, but a plugin's data is never
 *    trusted.
 *
 * 2. **Out of range, or impossible for this device** — brightness 1.4, 9000 K
 *    on a light that tops out at 6993 K, a colour on a Key Light that has no
 *    colour channel. The value is meaningful, just not achievable, so it is
 *    **clamped or dropped** rather than rejected. That is the plan's third
 *    acceptance criterion, and it matters because the alternative is a device
 *    that stops responding entirely because one field drifted a percent.
 *
 * Adjustments in case 2 are returned as human-readable strings rather than
 * swallowed. A driver that reports colour on a monochrome light has a bug worth
 * seeing; it is just not a bug worth making the light unusable over. The store
 * keeps them on the device so the UI can surface them without faulting anything.
 *
 * # Clamping happens here, not in the UI and not in the driver
 *
 * In the UI it would be advice — a second UI, or a keyboard-driven input, would
 * bypass it. In the driver it would be duplicated per plugin and each copy would
 * drift. Here it is on the one path every value takes, in both directions:
 * inbound patches from the UI and outbound state from the device.
 */

import type {
  DeviceSupports,
  LightColor,
  LightState,
  LightStatePatch,
  Result,
} from "@monkideck/plugin-api";

import { contractError } from "../boundary.js";
import { clampBrightness, clampKelvin, wrapHue } from "./units.js";

/** A value that was changed on its way through, described for a human. */
export type Adjustment = string;

export type NormalisedState = {
  readonly state: LightState;
  readonly adjustments: readonly Adjustment[];
};

export type NormalisedPatch = {
  readonly patch: LightStatePatch;
  readonly adjustments: readonly Adjustment[];
};

/* -------------------------------------------------------------------------- */
/* Field readers                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Was this value **impossible**, as opposed to merely imprecise?
 *
 * Only an impossible value is worth an adjustment. The distinction matters
 * because `clampKelvin` both clamps *and* rounds, and a driver that computes
 * Kelvin from mired reports `1e6 / 143 = 6993.006993…` — perfectly in range, and
 * rounded to 6993 on the way through. Reporting that as "clamped" would be both
 * wrong and relentless: an adjustment on every poll of every light, which buries
 * the real ones.
 *
 * So the test is not "did the number change" but "did the range change it".
 * `outsideUnit` is exact because clamping to 0–1 does no rounding; `wasClamped`
 * compares integers, so it is exact too.
 */
function outsideUnit(value: number): boolean {
  return value < 0 || value > 1;
}

/** True only if the range moved the value, not if rounding did. */
function wasClamped(value: number, clamped: number): boolean {
  return Math.round(value) !== clamped;
}

function describe(value: unknown): string {
  return typeof value === "number" ? String(value) : JSON.stringify(value);
}

/* -------------------------------------------------------------------------- */
/* Colour                                                                     */
/* -------------------------------------------------------------------------- */

type ColorOutcome =
  | { readonly kind: "ok"; readonly color: LightColor }
  /** Meaningful but impossible here — the field is left off the result. */
  | { readonly kind: "dropped" }
  | { readonly kind: "error"; readonly message: string };

function normaliseColor(
  raw: unknown,
  supports: DeviceSupports,
  adjustments: Adjustment[],
  where: string,
): ColorOutcome {
  if (typeof raw !== "object" || raw === null) {
    return {
      kind: "error",
      message: `${where}.color is ${describe(raw)}, not an object`,
    };
  }
  const candidate = raw as Record<string, unknown>;

  if (candidate.mode === "ct") {
    const kelvin = candidate.kelvin;
    if (typeof kelvin !== "number" || !Number.isFinite(kelvin)) {
      return {
        kind: "error",
        message: `${where}.color.kelvin is ${describe(kelvin)}, not a finite number`,
      };
    }
    if (supports.ct === undefined) {
      adjustments.push(
        `${where}.color dropped: this device reports no colour-temperature range`,
      );
      return { kind: "dropped" };
    }
    const clamped = clampKelvin(kelvin, supports.ct);
    if (wasClamped(kelvin, clamped)) {
      adjustments.push(
        `${where}.color.kelvin ${kelvin} clamped to ${clamped} (device range ${supports.ct.minK}–${supports.ct.maxK} K)`,
      );
    }
    return { kind: "ok", color: { mode: "ct", kelvin: clamped } };
  }

  if (candidate.mode === "hsv") {
    const { h, s, v } = candidate;
    for (const [name, value] of [
      ["h", h],
      ["s", s],
      ["v", v],
    ] as const) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return {
          kind: "error",
          message: `${where}.color.${name} is ${describe(value)}, not a finite number`,
        };
      }
    }
    if (!supports.color) {
      adjustments.push(`${where}.color dropped: this device has no colour channel`);
      return { kind: "dropped" };
    }
    // Hue wraps, saturation and value clamp. See `wrapHue` for why the two
    // differ.
    const wrapped = wrapHue(h as number);
    if ((h as number) < 0 || (h as number) >= 360) {
      adjustments.push(`${where}.color.h ${String(h)} wrapped to ${wrapped}`);
    }
    const saturation = clampBrightness(s as number);
    if (outsideUnit(s as number)) {
      adjustments.push(`${where}.color.s ${String(s)} clamped to ${saturation}`);
    }
    const value = clampBrightness(v as number);
    if (outsideUnit(v as number)) {
      adjustments.push(`${where}.color.v ${String(v)} clamped to ${value}`);
    }
    return { kind: "ok", color: { mode: "hsv", h: wrapped, s: saturation, v: value } };
  }

  return {
    kind: "error",
    message: `${where}.color.mode is ${describe(candidate.mode)}, expected "ct" or "hsv"`,
  };
}

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Validate and clamp a `LightState` a driver returned.
 *
 * `raw` is `unknown` because that is the truth — it crossed the plugin boundary.
 */
export function normaliseState(
  raw: unknown,
  supports: DeviceSupports,
  where = "state",
): Result<NormalisedState> {
  if (typeof raw !== "object" || raw === null) {
    return {
      ok: false,
      error: contractError(`${where} is ${describe(raw)}, not an object`),
    };
  }
  const candidate = raw as Record<string, unknown>;
  const adjustments: Adjustment[] = [];

  if (typeof candidate.on !== "boolean") {
    return {
      ok: false,
      error: contractError(`${where}.on is ${describe(candidate.on)}, not a boolean`),
    };
  }

  const brightness = candidate.brightness;
  if (typeof brightness !== "number" || !Number.isFinite(brightness)) {
    return {
      ok: false,
      error: contractError(
        `${where}.brightness is ${describe(brightness)}, not a finite number`,
      ),
    };
  }
  const clampedBrightness = clampBrightness(brightness);
  if (outsideUnit(brightness)) {
    adjustments.push(
      `${where}.brightness ${brightness} clamped to ${clampedBrightness} (0–1)`,
    );
  }

  let color: LightColor | undefined;
  if (candidate.color !== undefined) {
    const outcome = normaliseColor(candidate.color, supports, adjustments, where);
    if (outcome.kind === "error") {
      return { ok: false, error: contractError(outcome.message) };
    }
    if (outcome.kind === "ok") color = outcome.color;
  }

  return {
    ok: true,
    value: {
      state: {
        on: candidate.on,
        brightness: clampedBrightness,
        ...(color === undefined ? {} : { color }),
      },
      adjustments,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Patch                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Validate and clamp a patch on its way *to* a device.
 *
 * Typed rather than `unknown`, because a patch originates in this app's own UI.
 * Still checked: a numeric input bound to a slider can produce `NaN`, and a
 * `NaN` reaching a device is a request nobody can interpret.
 *
 * An empty patch is an error rather than a no-op round-trip — if every field was
 * dropped as impossible, sending the result would ask the device to do nothing
 * and then report the result as though something had happened.
 */
export function normalisePatch(
  raw: LightStatePatch,
  supports: DeviceSupports,
  where = "patch",
): Result<NormalisedPatch> {
  const adjustments: Adjustment[] = [];
  const patch: {
    on?: boolean;
    brightness?: number;
    color?: LightColor;
  } = {};

  if (raw.on !== undefined) {
    if (typeof raw.on !== "boolean") {
      return {
        ok: false,
        error: contractError(`${where}.on is ${describe(raw.on)}, not a boolean`),
      };
    }
    patch.on = raw.on;
  }

  if (raw.brightness !== undefined) {
    if (typeof raw.brightness !== "number" || !Number.isFinite(raw.brightness)) {
      return {
        ok: false,
        error: contractError(
          `${where}.brightness is ${describe(raw.brightness)}, not a finite number`,
        ),
      };
    }
    if (!supports.brightness) {
      adjustments.push(`${where}.brightness dropped: this device has no dimmer`);
    } else {
      const clamped = clampBrightness(raw.brightness);
      if (outsideUnit(raw.brightness)) {
        adjustments.push(
          `${where}.brightness ${raw.brightness} clamped to ${clamped} (0–1)`,
        );
      }
      patch.brightness = clamped;
    }
  }

  if (raw.color !== undefined) {
    const outcome = normaliseColor(raw.color, supports, adjustments, where);
    if (outcome.kind === "error") {
      return { ok: false, error: contractError(outcome.message) };
    }
    if (outcome.kind === "ok") patch.color = outcome.color;
  }

  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      error: contractError(
        `${where} has nothing this device can apply${
          adjustments.length === 0 ? "" : `: ${adjustments.join("; ")}`
        }`,
      ),
    };
  }

  return { ok: true, value: { patch, adjustments } };
}
