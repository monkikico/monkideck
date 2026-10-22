/**
 * Variant detection.
 *
 * The property under test throughout: **evidence beats the product name.** The
 * name is a lookup against a table that cannot know about hardware released
 * after it was written; the light payload is what the device is doing right now.
 * The plan's risk note for this task is precisely that these name shapes drift,
 * so the table is a hint and the payload decides.
 */

import { describe, expect, it } from "vitest";

import {
  KEY_LIGHT_CT,
  describeVariant,
  evidenceFrom,
  guessVariant,
  supportsFor,
} from "../variants.js";

const CT_ONLY = { brightness: true, color: false, ct: { ...KEY_LIGHT_CT } };

describe("guessVariant", () => {
  it.each([
    ["Elgato Key Light", "Key Light", false],
    ["Elgato Key Light Air", "Key Light Air", false],
    ["Elgato Key Light Mini", "Key Light Mini", false],
    ["Elgato Light Strip", "Light Strip", true],
    ["Elgato Ring Light", "Ring Light", false],
  ])("reads %o as %s", (productName, label, color) => {
    expect(guessVariant(productName)).toEqual({ label, color });
  });

  it("matches the most specific name first", () => {
    // "Key Light Mini" contains "key light", so order in the table is load-
    // bearing: a naive list would label every Mini a plain Key Light.
    expect(guessVariant("Elgato Key Light Mini")?.label).toBe("Key Light Mini");
    expect(guessVariant("Elgato Key Light Air")?.label).toBe("Key Light Air");
  });

  it("ignores case and any brand prefix", () => {
    expect(guessVariant("KEY LIGHT")?.label).toBe("Key Light");
    expect(guessVariant("Corsair Elgato Key Light Air 2")?.label).toBe("Key Light Air");
  });

  it.each([undefined, "", "Studio Panel 2", 42 as unknown as string])(
    "returns undefined for %o",
    (productName) => {
      expect(guessVariant(productName)).toBeUndefined();
    },
  );
});

describe("evidenceFrom", () => {
  it("sees a temperature light", () => {
    expect(evidenceFrom([{ temperature: 213 }])).toEqual({
      hasTemperature: true,
      hasHueSaturation: false,
    });
  });

  it("needs both hue and saturation before claiming colour", () => {
    // One without the other is a partial payload, not a colour device.
    expect(evidenceFrom([{ hue: 120 }]).hasHueSaturation).toBe(false);
    expect(evidenceFrom([{ saturation: 100 }]).hasHueSaturation).toBe(false);
    expect(evidenceFrom([{ hue: 120, saturation: 100 }]).hasHueSaturation).toBe(true);
  });

  it("sees nothing in an empty or bare payload", () => {
    expect(evidenceFrom([])).toEqual({
      hasTemperature: false,
      hasHueSaturation: false,
    });
    expect(evidenceFrom([{}])).toEqual({
      hasTemperature: false,
      hasHueSaturation: false,
    });
  });
});

describe("supportsFor", () => {
  const strip = { label: "Light Strip", color: true };
  const keyLight = { label: "Key Light", color: false };

  it("gives a Key Light brightness and colour temperature", () => {
    expect(
      supportsFor(keyLight, { hasTemperature: true, hasHueSaturation: false }),
    ).toEqual(CT_ONLY);
  });

  it("gives a Light Strip colour, and no ct range it has not evidenced", () => {
    // Over-promising makes the UI draw a control the device will refuse.
    expect(
      supportsFor(strip, { hasTemperature: false, hasHueSaturation: true }),
    ).toEqual({ brightness: true, color: true });
  });

  it("gives a colour device a ct range once it reports one", () => {
    expect(
      supportsFor(strip, { hasTemperature: true, hasHueSaturation: true }),
    ).toEqual({
      brightness: true,
      color: true,
      ct: { ...KEY_LIGHT_CT },
    });
  });

  describe("evidence beats the name", () => {
    it("denies colour to a Light Strip that is reporting temperature", () => {
      expect(
        supportsFor(strip, { hasTemperature: true, hasHueSaturation: false }),
      ).toEqual(CT_ONLY);
    });

    it("grants colour to an unrecognised product that reports hue and saturation", () => {
      // The case the lookup table can never cover: hardware nobody has seen.
      expect(
        supportsFor(undefined, { hasTemperature: false, hasHueSaturation: true }),
      ).toEqual({ brightness: true, color: true });
    });
  });

  describe("the conservative fallback", () => {
    it.each([
      [
        "an unknown product reporting temperature",
        { hasTemperature: true, hasHueSaturation: false },
      ],
      [
        "an unknown product reporting nothing",
        { hasTemperature: false, hasHueSaturation: false },
      ],
    ])("gives %s brightness and colour temperature only", (_label, evidence) => {
      // The plan's explicit instruction: treat unknown variants as brightness +
      // CT. Under-promising costs a control; over-promising costs a broken one.
      expect(supportsFor(undefined, evidence)).toEqual(CT_ONLY);
    });
  });

  it("always reports brightness", () => {
    // Every product in the family dims, and one that somehow did not would
    // refuse the write, which the host already surfaces.
    for (const guess of [undefined, strip, keyLight]) {
      for (const hasTemperature of [true, false]) {
        for (const hasHueSaturation of [true, false]) {
          expect(
            supportsFor(guess, { hasTemperature, hasHueSaturation }).brightness,
          ).toBe(true);
        }
      }
    }
  });
});

describe("describeVariant", () => {
  it("prefers the recognised label", () => {
    expect(
      describeVariant({ label: "Key Light Air", color: false }, "Elgato Key Light Air"),
    ).toBe("Key Light Air");
  });

  it("falls back to the product name it does not recognise", () => {
    // Better than "Unknown": it tells the reader what the device called itself,
    // which is the first thing anyone adding a variant needs.
    expect(describeVariant(undefined, "Elgato Studio Panel 2")).toBe(
      "Elgato Studio Panel 2",
    );
  });

  it.each([undefined, "", "   "])("falls back again for %o", (productName) => {
    expect(describeVariant(undefined, productName)).toBe("Elgato light");
  });
});

describe("the colour-temperature range", () => {
  it("is the documented mired range, converted", () => {
    // 143–344 mired. Documented, **not measured against hardware** — plan task
    // 15 owns confirming it, and the fixtures README says so too.
    expect(KEY_LIGHT_CT).toEqual({ minK: 2907, maxK: 6993 });
    expect(Math.round(1_000_000 / 344)).toBe(KEY_LIGHT_CT.minK);
    expect(Math.round(1_000_000 / 143)).toBe(KEY_LIGHT_CT.maxK);
  });

  it("is copied, not shared, so one device cannot mutate another's", () => {
    const a = supportsFor(undefined, { hasTemperature: true, hasHueSaturation: false });
    const b = supportsFor(undefined, { hasTemperature: true, hasHueSaturation: false });
    expect(a.ct).not.toBe(b.ct);
    expect(a.ct).not.toBe(KEY_LIGHT_CT);
  });
});
