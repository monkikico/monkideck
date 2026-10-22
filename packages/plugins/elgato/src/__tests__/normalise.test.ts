/**
 * Unit conversion between the device and the contract.
 *
 * The round trip that matters is **mired → Kelvin → mired**, because that is the
 * path a colour-temperature setting takes: the device reports mired, the host
 * stores and clamps Kelvin, and the next write converts back. It is tested
 * exhaustively over the hardware's whole range rather than at the endpoints — a
 * conversion right at 143 and 344 and wrong between them is a plausible bug.
 */

import { describe, expect, it } from "vitest";

import type { DeviceSupports } from "@monkideck/plugin-api";

import type { WireLight } from "../api.js";
import {
  applyPatchToWire,
  kelvinToDeviceMired,
  kelvinToMired,
  miredToKelvin,
  toLightState,
} from "../normalise.js";
import { KEY_LIGHT_CT, KEY_LIGHT_MIRED } from "../variants.js";

const TUNABLE: DeviceSupports = {
  brightness: true,
  color: false,
  ct: { ...KEY_LIGHT_CT },
};
const COLOUR: DeviceSupports = { brightness: true, color: true };

function state(light: WireLight, supports: DeviceSupports = TUNABLE) {
  const result = toLightState(light, supports);
  if (!result.ok) throw new Error(`expected Ok, got ${result.error.message}`);
  return result.value;
}

/* -------------------------------------------------------------------------- */
/* Scalars                                                                    */
/* -------------------------------------------------------------------------- */

describe("mired and Kelvin", () => {
  it("converts the hardware's bounds to the range supports advertises", () => {
    expect(miredToKelvin(KEY_LIGHT_MIRED.min)).toBe(KEY_LIGHT_CT.maxK);
    expect(miredToKelvin(KEY_LIGHT_MIRED.max)).toBe(KEY_LIGHT_CT.minK);
  });

  it("round-trips losslessly across the whole hardware range", () => {
    for (let mired = KEY_LIGHT_MIRED.min; mired <= KEY_LIGHT_MIRED.max; mired += 1) {
      expect(kelvinToMired(miredToKelvin(mired)), `mired ${mired}`).toBe(mired);
    }
  });

  it("clamps a Kelvin the hardware cannot reach, in the device's own unit", () => {
    // The host already clamps in Kelvin, but rounding between the two units can
    // land one step outside. Clamping last, in mired, is the only place that
    // cannot be off by a rounding.
    expect(kelvinToDeviceMired(9000)).toBe(KEY_LIGHT_MIRED.min);
    expect(kelvinToDeviceMired(1000)).toBe(KEY_LIGHT_MIRED.max);
    expect(kelvinToDeviceMired(4695)).toBe(213);
  });

  it("keeps every in-range Kelvin inside the hardware's mired bounds", () => {
    for (let kelvin = KEY_LIGHT_CT.minK; kelvin <= KEY_LIGHT_CT.maxK; kelvin += 1) {
      const mired = kelvinToDeviceMired(kelvin);
      expect(mired).toBeGreaterThanOrEqual(KEY_LIGHT_MIRED.min);
      expect(mired).toBeLessThanOrEqual(KEY_LIGHT_MIRED.max);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Device → contract                                                          */
/* -------------------------------------------------------------------------- */

describe("toLightState", () => {
  it("reads a Key Light", () => {
    expect(state({ on: 1, brightness: 34, temperature: 213 })).toEqual({
      on: true,
      brightness: 0.34,
      color: { mode: "ct", kelvin: 4695 },
    });
  });

  it("treats `on` as a number, not as truthiness", () => {
    // The device sends 0 and 1. Relying on falsiness would make 0 work by luck.
    expect(state({ on: 0, brightness: 50, temperature: 213 }).on).toBe(false);
    expect(state({ on: 1, brightness: 50, temperature: 213 }).on).toBe(true);
    // Anything that is not exactly 1 is off, rather than "probably on".
    expect(state({ on: 2, brightness: 50, temperature: 213 }).on).toBe(false);
  });

  it.each([
    ["no `on`", { brightness: 34, temperature: 213 }],
    ["a string `on`", { on: "1" as unknown as number, brightness: 34 }],
    ["no `brightness`", { on: 1, temperature: 213 }],
    ["a NaN brightness", { on: 1, brightness: Number.NaN }],
  ])("refuses a light with %s", (_label, light) => {
    const result = toLightState(light as WireLight, TUNABLE);
    expect(result.ok).toBe(false);
    // `device`, not `contract`: the device sent this, and no plugin is at fault.
    if (!result.ok) expect(result.error.kind).toBe("device");
  });

  it("reads hue and saturation from a colour device", () => {
    expect(
      state({ on: 1, brightness: 50, hue: 120, saturation: 100 }, COLOUR).color,
    ).toEqual({
      mode: "hsv",
      h: 120,
      s: 1,
      // V mirrors brightness: the device has one brightness channel, and HSV's V
      // is that channel. Inventing 1 would be a lie about the colour.
      v: 0.5,
    });
  });

  it("ignores hue and saturation on a device that says it has no colour", () => {
    // `supports` is the authority the UI renders from; a driver that reported a
    // colour the descriptor denies would make the two disagree.
    expect(
      state({ on: 1, brightness: 50, hue: 120, saturation: 100 }, TUNABLE).color,
    ).toBeUndefined();
  });

  it("omits colour entirely when the device reports none", () => {
    const result = state({ on: 1, brightness: 50 });
    expect(result.color).toBeUndefined();
    // Absent, not `undefined` — the contract's optionals are exact.
    expect("color" in result).toBe(false);
  });

  it("ignores a temperature of zero rather than dividing by it", () => {
    expect(state({ on: 1, brightness: 50, temperature: 0 }).color).toBeUndefined();
  });

  it("clamps a brightness the device should not have sent", () => {
    expect(state({ on: 1, brightness: 140, temperature: 213 }).brightness).toBe(1);
    expect(state({ on: 1, brightness: -5, temperature: 213 }).brightness).toBe(0);
  });

  it("wraps a hue the device should not have sent", () => {
    // An angle wraps; clamping would turn a small rotation past red into a jump.
    expect(
      state({ on: 1, brightness: 50, hue: 370, saturation: 50 }, COLOUR).color,
    ).toEqual({
      mode: "hsv",
      h: 10,
      s: 0.5,
      v: 0.5,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Contract → device                                                          */
/* -------------------------------------------------------------------------- */

describe("applyPatchToWire", () => {
  const current: WireLight = { on: 1, brightness: 34, temperature: 213 };

  it("leaves fields the patch did not name", () => {
    // The point of read–modify–write: a partial PUT might reset these, and no
    // hardware was available to establish that it would not.
    expect(applyPatchToWire(current, { brightness: 0.8 })).toEqual({
      on: 1,
      brightness: 80,
      temperature: 213,
    });
  });

  it("writes `on` as a number", () => {
    expect(applyPatchToWire(current, { on: false }).on).toBe(0);
    expect(applyPatchToWire(current, { on: true }).on).toBe(1);
  });

  it("rounds brightness into the integer percent the device takes", () => {
    expect(applyPatchToWire(current, { brightness: 0.505 }).brightness).toBe(51);
    expect(applyPatchToWire(current, { brightness: 0 }).brightness).toBe(0);
    expect(applyPatchToWire(current, { brightness: 1 }).brightness).toBe(100);
  });

  it("clamps a brightness outside 0–1", () => {
    expect(applyPatchToWire(current, { brightness: 4 }).brightness).toBe(100);
    expect(applyPatchToWire(current, { brightness: -1 }).brightness).toBe(0);
  });

  it("converts Kelvin to mired and clamps to the hardware", () => {
    expect(
      applyPatchToWire(current, { color: { mode: "ct", kelvin: 4695 } }).temperature,
    ).toBe(213);
    expect(
      applyPatchToWire(current, { color: { mode: "ct", kelvin: 9000 } }).temperature,
    ).toBe(KEY_LIGHT_MIRED.min);
  });

  describe("the two colour modes are mutually exclusive on the wire", () => {
    it("clears hue and saturation when temperature is set", () => {
      const colourful: WireLight = { on: 1, brightness: 50, hue: 120, saturation: 100 };
      const next = applyPatchToWire(colourful, { color: { mode: "ct", kelvin: 4000 } });
      // Leaving both would ask the device to be in two modes at once.
      expect(next.temperature).toBe(250);
      expect("hue" in next).toBe(false);
      expect("saturation" in next).toBe(false);
    });

    it("clears temperature when hue and saturation are set", () => {
      const next = applyPatchToWire(current, {
        color: { mode: "hsv", h: 200, s: 0.5, v: 0.5 },
      });
      expect(next).toMatchObject({ hue: 200, saturation: 50 });
      expect("temperature" in next).toBe(false);
    });
  });

  describe("HSV's V and the device's brightness are one channel", () => {
    it("lets V set brightness when the patch names no brightness", () => {
      expect(
        applyPatchToWire(current, { color: { mode: "hsv", h: 0, s: 1, v: 0.25 } })
          .brightness,
      ).toBe(25);
    });

    it("prefers an explicit brightness, as the more specific instruction", () => {
      expect(
        applyPatchToWire(current, {
          brightness: 0.9,
          color: { mode: "hsv", h: 0, s: 1, v: 0.25 },
        }).brightness,
      ).toBe(90);
    });
  });

  it("wraps a hue rather than clamping it", () => {
    expect(
      applyPatchToWire(current, { color: { mode: "hsv", h: 370, s: 1, v: 1 } }).hue,
    ).toBe(10);
    expect(
      applyPatchToWire(current, { color: { mode: "hsv", h: -10, s: 1, v: 1 } }).hue,
    ).toBe(350);
  });

  it("does not mutate the light it was given", () => {
    const before = { ...current };
    applyPatchToWire(current, { on: false, brightness: 1 });
    expect(current).toEqual(before);
  });

  it("changes nothing for an empty patch", () => {
    expect(applyPatchToWire(current, {})).toEqual(current);
  });
});

/* -------------------------------------------------------------------------- */
/* Round trip                                                                 */
/* -------------------------------------------------------------------------- */

describe("a value survives the round trip through the device", () => {
  it("returns the Kelvin it was given, within one device step", () => {
    // What the host's reconciliation sees: ask for a Kelvin, the device stores
    // the nearest mired, and the next read converts back. The two differ, which
    // is exactly why the host compares with a tolerance rather than `===`.
    for (const kelvin of [2907, 3000, 4000, 5000, 6500, 6993]) {
      const mired = kelvinToDeviceMired(kelvin);
      const back = miredToKelvin(mired);
      const step = (kelvin * kelvin) / 1_000_000;
      expect(
        Math.abs(back - kelvin),
        `${kelvin} K → ${mired} mired → ${back} K`,
      ).toBeLessThanOrEqual(step / 2 + 0.5);
    }
  });

  it("returns the brightness it was given, within the device's one percent", () => {
    for (let percent = 0; percent <= 100; percent += 1) {
      const wire = applyPatchToWire(
        { on: 1, brightness: 0 },
        { brightness: percent / 100 },
      );
      expect(wire.brightness).toBe(percent);
      expect(
        state({ on: 1, brightness: wire.brightness ?? -1 }).brightness,
      ).toBeCloseTo(percent / 100, 10);
    }
  });
});
