/**
 * Wire ↔ contract, against the fixtures.
 *
 * The fixtures carry three deliberately different lights — a colour bulb, a
 * white-ambiance bulb with a *narrower* mirek range, and an on/off plug — so
 * that "capability is read, not guessed" is exercised rather than asserted.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { WireLight } from "../clip-v2.js";
import { readLights } from "../clip-v2.js";
import {
  DEFAULT_MIREK_RANGE,
  kelvinToMirek,
  mirekToKelvin,
  profileOf,
  supportsFor,
  toLightState,
  toWirePatch,
  type LightProfile,
} from "../normalise.js";

const FIXTURES = join(import.meta.dirname, "fixtures");
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

function lightsFrom(name: string): readonly WireLight[] {
  const parsed = readLights(fixture(name));
  if (!parsed.ok) throw new Error(`${name} did not parse: ${parsed.error.message}`);
  return parsed.value;
}

const LIGHTS = lightsFrom("lights");
const COLOUR_BULB = LIGHTS[0] as WireLight;
const AMBIANCE_BULB = LIGHTS[1] as WireLight;
const PLUG = LIGHTS[2] as WireLight;
const IN_COLOUR_MODE = lightsFrom("light-colour-mode")[0] as WireLight;

/* -------------------------------------------------------------------------- */
/* Units                                                                      */
/* -------------------------------------------------------------------------- */

describe("mirek and Kelvin", () => {
  it("are reciprocal", () => {
    expect(mirekToKelvin(500)).toBe(2000);
    expect(mirekToKelvin(153)).toBe(6536);
    expect(kelvinToMirek(2000)).toBe(500);
    expect(kelvinToMirek(6536)).toBe(153);
  });

  it("round-trip within a step across the whole range", () => {
    // Rounding twice through a reciprocal unit cannot be exact; one mirek is the
    // most it may cost, and that is what the host's tolerance is sized for.
    for (let mirek = 153; mirek <= 500; mirek += 1) {
      expect(Math.abs(kelvinToMirek(mirekToKelvin(mirek)) - mirek)).toBeLessThanOrEqual(
        1,
      );
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Capability                                                                 */
/* -------------------------------------------------------------------------- */

describe("profileOf", () => {
  it("reads a colour bulb", () => {
    const profile = profileOf(COLOUR_BULB, "Hue color lamp");
    expect(profile.id).toBe("11111111-2222-3333-4444-555555555551");
    expect(profile.name).toBe("Desk lamp");
    expect(profile.model).toBe("Hue color lamp");
    expect(profile.dimmable).toBe(true);
    expect(profile.minDimLevel).toBe(0.2);
    expect(profile.mirek).toEqual({ min: 153, max: 500 });
    expect(profile.gamut?.red).toEqual({ x: 0.6915, y: 0.3038 });
  });

  it("reads a white-ambiance bulb, including its narrower range", () => {
    const profile = profileOf(AMBIANCE_BULB);
    expect(profile.dimmable).toBe(true);
    expect(profile.gamut).toBeUndefined();
    // 454, not 500. A per-light read is the whole point; a constant here would
    // let the driver ask this bulb for a 2000 K it cannot produce.
    expect(profile.mirek).toEqual({ min: 153, max: 454 });
  });

  it("reads an on/off plug as having nothing but a switch", () => {
    const profile = profileOf(PLUG);
    expect(profile.dimmable).toBe(false);
    expect(profile.mirek).toBeUndefined();
    expect(profile.gamut).toBeUndefined();
  });

  it("omits an absent or empty model rather than storing one", () => {
    // `exactOptionalPropertyTypes` makes `model: undefined` a type error, so the
    // key has to be absent — and an empty string would render as a blank line
    // in the UI, which is worse than no model at all.
    expect("model" in profileOf(PLUG)).toBe(false);
    expect("model" in profileOf(PLUG, "")).toBe(false);
  });

  it("falls back when the mirek schema is missing or nonsensical", () => {
    const noSchema: WireLight = { id: "x", color_temperature: { mirek: 300 } };
    expect(profileOf(noSchema).mirek).toEqual(DEFAULT_MIREK_RANGE);

    const inverted: WireLight = {
      id: "x",
      color_temperature: { mirek_schema: { mirek_minimum: 500, mirek_maximum: 153 } },
    };
    // min > max would produce a range the clamp collapses to one value.
    expect(profileOf(inverted).mirek).toEqual(DEFAULT_MIREK_RANGE);
  });

  it("defaults min_dim_level rather than allowing zero", () => {
    // Zero is the value that must never reach the bridge; a light that reports
    // it, or omits it, gets 1% instead.
    expect(profileOf({ id: "x", dimming: { brightness: 50 } }).minDimLevel).toBe(1);
    expect(
      profileOf({ id: "x", dimming: { brightness: 50, min_dim_level: 0 } }).minDimLevel,
    ).toBe(1);
  });
});

describe("supportsFor", () => {
  it("swaps the bounds when converting mirek to Kelvin", () => {
    // The bug this guards against reads as "colour temperature does not move"
    // rather than as a unit error, because the host collapses an inverted range.
    const supports = supportsFor(profileOf(COLOUR_BULB));
    expect(supports.ct).toEqual({ minK: 2000, maxK: 6536 });
    expect(supports.ct?.minK).toBeLessThan(supports.ct?.maxK ?? 0);
  });

  it("gives each light its own range", () => {
    expect(supportsFor(profileOf(AMBIANCE_BULB)).ct).toEqual({
      minK: 2203,
      maxK: 6536,
    });
  });

  it("reports what each light actually has", () => {
    expect(supportsFor(profileOf(COLOUR_BULB))).toEqual({
      brightness: true,
      color: true,
      ct: { minK: 2000, maxK: 6536 },
    });
    expect(supportsFor(profileOf(AMBIANCE_BULB))).toEqual({
      brightness: true,
      color: false,
      ct: { minK: 2203, maxK: 6536 },
    });
    expect(supportsFor(profileOf(PLUG))).toEqual({ brightness: false, color: false });
  });
});

/* -------------------------------------------------------------------------- */
/* Bridge → contract                                                          */
/* -------------------------------------------------------------------------- */

describe("toLightState", () => {
  const stateOf = (light: WireLight) => {
    const state = toLightState(light);
    if (!state.ok) throw new Error(state.error.message);
    return state.value;
  };

  it("reads a colour bulb sitting at a colour temperature", () => {
    const state = stateOf(COLOUR_BULB);
    expect(state.on).toBe(true);
    expect(state.brightness).toBeCloseTo(0.627, 9);
    // mirek 366 → 2732 K. Colour temperature wins even though `color.xy` is also
    // present, because `mirek_valid` is the bridge's own statement of the mode.
    expect(state.color).toEqual({ mode: "ct", kelvin: 2732 });
  });

  it("reads the same bulb in colour mode as HSV", () => {
    const state = stateOf(IN_COLOUR_MODE);
    expect(state.color?.mode).toBe("hsv");
    if (state.color?.mode !== "hsv") return;
    // xy (0.1723, 0.0653) is a blue.
    expect(state.color.h).toBeGreaterThan(210);
    expect(state.color.h).toBeLessThan(270);
    expect(state.color.s).toBeGreaterThan(0.8);
    // V mirrors the dimmer, which is the light's only brightness channel.
    expect(state.color.v).toBeCloseTo(0.4, 9);
    expect(state.brightness).toBeCloseTo(0.4, 9);
  });

  it("reports an undimmable light as being at its only level", () => {
    const state = stateOf(PLUG);
    expect(state.on).toBe(true);
    expect(state.brightness).toBe(1);
    expect(state.color).toBeUndefined();
  });

  it("reads an off light without inventing a brightness", () => {
    const state = stateOf(AMBIANCE_BULB);
    expect(state.on).toBe(false);
    // Off at 100%: the bridge really does keep the level while the light is off,
    // and reporting 0 would lose the level the user set.
    expect(state.brightness).toBe(1);
  });

  it("refuses a light with no `on` state", () => {
    const missing = toLightState({ id: "x", dimming: { brightness: 50 } });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.kind).toBe("device");
  });

  it("treats a dimmer with no reading as zero rather than as full", () => {
    // A dimmer that has forgotten its level is a device fault; reporting full
    // would be the version of the guess that turns a light on unexpectedly.
    const state = stateOf({ id: "x", on: { on: true }, dimming: {} });
    expect(state.brightness).toBe(0);
  });

  it("ignores an invalid mirek and falls through to colour", () => {
    const state = stateOf({
      id: "x",
      on: { on: true },
      dimming: { brightness: 50 },
      color_temperature: { mirek: 0, mirek_valid: true },
      color: { xy: { x: 0.4, y: 0.4 } },
    });
    // mirek 0 would be a division by zero, i.e. an infinite Kelvin.
    expect(state.color?.mode).toBe("hsv");
  });
});

/* -------------------------------------------------------------------------- */
/* Contract → bridge                                                          */
/* -------------------------------------------------------------------------- */

describe("toWirePatch", () => {
  const colour = profileOf(COLOUR_BULB);
  const ambiance = profileOf(AMBIANCE_BULB);
  const plug = profileOf(PLUG);

  const patchOf = (profile: LightProfile, patch: Parameters<typeof toWirePatch>[1]) => {
    const wire = toWirePatch(profile, patch);
    if (!wire.ok) throw new Error(wire.error.message);
    return wire.value;
  };

  it("sends only what the patch names", () => {
    expect(patchOf(colour, { on: true })).toEqual({ on: { on: true } });
    expect(patchOf(colour, { on: false })).toEqual({ on: { on: false } });
  });

  it("scales brightness to a percentage", () => {
    expect(patchOf(colour, { brightness: 0.5 })).toEqual({
      dimming: { brightness: 50 },
    });
    expect(patchOf(colour, { brightness: 1 })).toEqual({
      dimming: { brightness: 100 },
    });
  });

  it("never sends a dimming level of zero", () => {
    // The bridge rejects zero as out of range, so a slider dragged to the bottom
    // would fail the apply instead of dimming the light.
    expect(patchOf(colour, { brightness: 0 })).toEqual({
      dimming: { brightness: 0.2 },
    });
    // And a light with no declared floor gets 1%.
    expect(
      patchOf(profileOf({ id: "x", dimming: { brightness: 5 } }), { brightness: 0 }),
    ).toEqual({ dimming: { brightness: 1 } });
  });

  it("does not turn a brightness of zero into an off command", () => {
    // Absent fields mean "leave alone". A patch naming only brightness must not
    // reach in and change `on` as well.
    expect("on" in patchOf(colour, { brightness: 0 })).toBe(false);
  });

  it("clamps colour temperature into the light's own range", () => {
    // 1500 K is 667 mirek, past this bulb's 500.
    expect(patchOf(colour, { color: { mode: "ct", kelvin: 1500 } })).toEqual({
      color_temperature: { mirek: 500 },
    });
    // The ambiance bulb stops at 454, so the same request clamps differently.
    expect(patchOf(ambiance, { color: { mode: "ct", kelvin: 1500 } })).toEqual({
      color_temperature: { mirek: 454 },
    });
    // And 10000 K is 100 mirek, below both minimums.
    expect(patchOf(colour, { color: { mode: "ct", kelvin: 10_000 } })).toEqual({
      color_temperature: { mirek: 153 },
    });
  });

  it("sends a colour as xy, never as hue and saturation", () => {
    // The contract is explicit that the host never sees xy; the reverse also
    // holds, in that the bridge never sees HSV.
    const wire = patchOf(colour, { color: { mode: "hsv", h: 120, s: 1, v: 0.8 } });
    expect(wire.color?.xy.x).toBeGreaterThan(0);
    expect(wire.color?.xy.y).toBeGreaterThan(0);
    expect(JSON.stringify(wire)).not.toContain("hue");
    // V drives the dimmer, since the bulb has one brightness channel.
    expect(wire.dimming).toEqual({ brightness: 80 });
  });

  it("lets an explicit brightness win over the colour's value", () => {
    const wire = patchOf(colour, {
      brightness: 0.25,
      color: { mode: "hsv", h: 120, s: 1, v: 0.8 },
    });
    expect(wire.dimming).toEqual({ brightness: 25 });
  });

  it("sends exactly one colour mode", () => {
    const ct = patchOf(colour, { color: { mode: "ct", kelvin: 3000 } });
    expect(ct.color).toBeUndefined();
    const hsv = patchOf(colour, { color: { mode: "hsv", h: 0, s: 1, v: 1 } });
    expect(hsv.color_temperature).toBeUndefined();
  });

  it.each([
    ["a dimmer", plug, { brightness: 0.5 }],
    ["colour-temperature control", plug, { color: { mode: "ct", kelvin: 3000 } }],
    ["a colour channel", ambiance, { color: { mode: "hsv", h: 0, s: 1, v: 1 } }],
  ] as const)("refuses a patch needing %s the light lacks", (_what, profile, patch) => {
    const wire = toWirePatch(profile, patch);
    expect(wire.ok).toBe(false);
    if (!wire.ok) expect(wire.error.kind).toBe("device");
  });

  it("still switches a light that cannot dim", () => {
    // The refusals above must not make an on/off plug unusable.
    expect(patchOf(plug, { on: true })).toEqual({ on: { on: true } });
  });

  it("refuses a patch that sets nothing", () => {
    const wire = toWirePatch(colour, {});
    expect(wire.ok).toBe(false);
    if (!wire.ok) expect(wire.error.kind).toBe("contract");
  });

  it("does not set a dimmer from a colour's value when the light has none", () => {
    // A colour-capable light with no dimming object is unlikely, but the guard
    // is what stops `dimming` appearing in a payload the bridge would reject.
    const noDimmer = profileOf({
      id: "x",
      color: { xy: { x: 0.4, y: 0.4 }, gamut_type: "C" },
    });
    const wire = patchOf(noDimmer, { color: { mode: "hsv", h: 0, s: 1, v: 0.5 } });
    expect(wire.dimming).toBeUndefined();
    expect(wire.color).toBeDefined();
  });
});
