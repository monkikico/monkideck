/**
 * The theme is one stylesheet and three exported functions, so it is tested as
 * both: a source read for the invariant that makes light and dark one
 * definition, and behaviour tests for the switch itself.
 *
 * A computed-style test would be the obvious third leg and is deliberately
 * absent: jsdom implements neither `color-scheme` nor `light-dark()`, so
 * `getComputedStyle` returns the literal `light-dark(...)` string and asserting
 * on it proves only that jsdom did not parse it. What *can* be proven here is
 * that no token can exist in one theme and not the other, which is the failure
 * a colour check would have been looking for anyway.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  THEME_PREFERENCES,
  applyThemePreference,
  isThemePreference,
  readThemePreference,
  writeThemePreference,
} from "../theme";

const CSS = readFileSync(join(import.meta.dirname, "..", "theme.css"), "utf8");

/** `--mk-name: value;` declarations, comments already excluded by the pattern. */
function declarations(): readonly { name: string; value: string }[] {
  const found: { name: string; value: string }[] = [];
  for (const match of CSS.matchAll(/^\s*(--mk-[a-z-]+):\s*([^;]+);/gm)) {
    found.push({ name: match[1] ?? "", value: (match[2] ?? "").trim() });
  }
  return found;
}

const looksLikeColor = (value: string) =>
  value.includes("#") || /\b(?:rgb|hsl|oklch)\(/.test(value);

describe("the token stylesheet", () => {
  it("was found and parsed", () => {
    // The guard every source-reading test needs first: a regex that matched
    // nothing would make every assertion below pass.
    expect(declarations().length).toBeGreaterThanOrEqual(15);
  });

  it("defines every colour with light-dark(), so no token has one theme", () => {
    const single = declarations()
      .filter((token) => looksLikeColor(token.value))
      .filter((token) => !token.value.startsWith("light-dark("))
      .map((token) => token.name);
    expect(single).toEqual([]);
  });

  it("switches theme by color-scheme rather than by redefining tokens", () => {
    // `light-dark()` resolves against `color-scheme`, so the override rules are
    // the whole switch. A token redefined under `[data-mk-theme]` would be a
    // second palette that the first one could silently disagree with.
    expect(CSS).toMatch(
      /:root\[data-mk-theme="dark"\]\s*\{\s*color-scheme: dark;\s*\}/,
    );
    expect(CSS).toMatch(
      /:root\[data-mk-theme="light"\]\s*\{\s*color-scheme: light;\s*\}/,
    );
    const overrides = CSS.slice(CSS.indexOf('[data-mk-theme="light"]'));
    expect(overrides).not.toMatch(/--mk-[a-z-]+:/);
  });

  it("declares the base color-scheme, or light-dark() has nothing to read", () => {
    expect(CSS).toMatch(/:root\s*\{[^}]*color-scheme:\s*light dark;/);
  });
});

describe("applyThemePreference", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-mk-theme");
  });

  it.each(["light", "dark"] as const)("stamps %s on the root", (preference) => {
    applyThemePreference(document.documentElement, preference);
    expect(document.documentElement.getAttribute("data-mk-theme")).toBe(preference);
  });

  it("removes the attribute for system rather than writing it", () => {
    // The CSS has no `[data-mk-theme="system"]` rule and should not need one:
    // with no attribute, the stylesheet's own `color-scheme: light dark` applies
    // and the OS decides. Writing "system" would silently do nothing.
    applyThemePreference(document.documentElement, "dark");
    applyThemePreference(document.documentElement, "system");
    expect(document.documentElement.hasAttribute("data-mk-theme")).toBe(false);
  });
});

describe("the stored preference", () => {
  /**
   * A stub rather than jsdom's own storage.
   *
   * jsdom does not expose `localStorage` as a global in this configuration, and
   * chasing that would be testing the runner. What these tests are actually
   * about is the read/parse/fallback logic, so the dependency is supplied
   * explicitly — which also makes the "storage throws" case expressible at all.
   */
  function useStorage(storage: unknown): () => void {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      ...(typeof storage === "function"
        ? { get: storage as () => unknown }
        : { value: storage }),
    });
    return () => {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as Record<string, unknown>)["localStorage"];
    };
  }

  function memoryStorage(seed: Record<string, string> = {}) {
    const map = new Map(Object.entries(seed));
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
  }

  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("round-trips", () => {
    restore = useStorage(memoryStorage());
    writeThemePreference("dark");
    expect(readThemePreference()).toBe("dark");
  });

  it("falls back to system when nothing is stored", () => {
    restore = useStorage(memoryStorage());
    expect(readThemePreference()).toBe("system");
  });

  it("falls back to system for a value it does not recognise", () => {
    // Storage is shared with whatever else runs on this origin and survives
    // upgrades, so a stale or foreign value is a normal input, not an attack.
    restore = useStorage(memoryStorage({ "monkideck.theme": "midnight" }));
    expect(readThemePreference()).toBe("system");
  });

  it("survives storage that is absent entirely", () => {
    restore = useStorage(undefined);
    expect(readThemePreference()).toBe("system");
    expect(() => {
      writeThemePreference("dark");
    }).not.toThrow();
  });

  it("survives storage that throws on access", () => {
    // Private windows and partitioned contexts throw rather than returning
    // null. A theme preference is not worth taking the app down for.
    restore = useStorage(() => {
      throw new Error("access denied");
    });
    expect(readThemePreference()).toBe("system");
    expect(() => {
      writeThemePreference("dark");
    }).not.toThrow();
  });

  it("recognises exactly the three preferences", () => {
    expect([...THEME_PREFERENCES]).toEqual(["system", "light", "dark"]);
    for (const preference of THEME_PREFERENCES) {
      expect(isThemePreference(preference)).toBe(true);
    }
    for (const other of ["", "Dark", null, 1, undefined]) {
      expect(isThemePreference(other)).toBe(false);
    }
  });
});
