/**
 * The view layer must not know which plugins exist.
 *
 * `DeviceDescriptor.supports` exists so the UI can ask a device what it can do
 * instead of asking which driver produced it. The moment `pluginId === "hue"`
 * appears in a component, the plugin list is compiled into the view and adding
 * a driver means editing the panel — which is the coupling the whole plugin
 * architecture is arranged to avoid.
 *
 * # Why this test reads the plugins directory
 *
 * Because the forbidden strings are not a list to maintain here: they are
 * whatever ids the shipped plugins declare. Reading the manifests means a
 * plugin added next month is covered on the day it lands, with no edit to this
 * file — the same discipline as the plugin boundary suite.
 *
 * # Why it matches whole string literals
 *
 * `"hue"` is a plugin id *and* a colour axis. `ColorPicker` has a `hue` slider,
 * a `--mk-slider--hue` class and an `aria-label="Hue"`, and none of those is
 * the failure this is looking for. A substring search would flag all three and
 * be turned off within a week. Matching a complete literal —
 * `"hue"`, `'hue'`, `` `hue` `` — catches the realistic mistake,
 * `if (pluginId === "hue")`, and nothing else.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "@monkideck/test-utils";

/** Repo root, from `packages/ui/src/__tests__`. */
const ROOT = join(import.meta.dirname, "..", "..", "..", "..");

const VIEW_TREES = [
  join(ROOT, "packages", "ui", "src"),
  join(ROOT, "apps", "desktop", "src"),
];

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Tests import real plugins to get a real schema; the rule is about
      // shipped code, as it is in the plugin boundary suite.
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

type Source = { readonly file: string; readonly code: string };

const SOURCES: readonly Source[] = VIEW_TREES.flatMap((tree) =>
  sourceFiles(tree).map((file) => ({
    file: file.slice(ROOT.length + 1).replaceAll("\\", "/"),
    code: stripComments(readFileSync(file, "utf8")),
  })),
);

function pluginIds(): readonly string[] {
  const plugins = join(ROOT, "packages", "plugins");
  return readdirSync(plugins, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const manifest = join(plugins, entry.name, "manifest.json");
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
        const id = (parsed as { id?: unknown }).id;
        return typeof id === "string" ? [id] : [];
      } catch {
        return [];
      }
    });
}

const IDS = pluginIds();

/** A complete string literal equal to `value`, in any of JS's three quotes. */
function literalPattern(value: string): RegExp {
  const escaped = value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(String.raw`(["'\`])${escaped}\1`);
}

describe("the view layer", () => {
  it("was walked, and there are plugin ids to look for", () => {
    expect(SOURCES.length).toBeGreaterThanOrEqual(10);
    expect(IDS.length).toBeGreaterThanOrEqual(3);
    // Both trees, not just the one this test happens to live in.
    expect(SOURCES.some((source) => source.file.startsWith("packages/ui/"))).toBe(true);
    expect(SOURCES.some((source) => source.file.startsWith("apps/desktop/"))).toBe(
      true,
    );
  });

  it.each(IDS)("contains no %o string literal", (id) => {
    const pattern = literalPattern(id);
    const offenders = SOURCES.filter((source) => pattern.test(source.code)).map(
      (source) => source.file,
    );
    expect(offenders).toEqual([]);
  });

  it("keeps `pluginId` out of the component package entirely", () => {
    // Stricter than the app, and deliberately: the app has to name plugin ids
    // as *values* to look a driver up in the registry, while a component never
    // legitimately needs to know one exists.
    const offenders = SOURCES.filter(
      (source) =>
        source.file.startsWith("packages/ui/") && /\bpluginId\b/.test(source.code),
    ).map((source) => source.file);
    expect(offenders).toEqual([]);
  });
});

describe("the rule is live, not decorative", () => {
  it("matches the mistake it exists for", () => {
    const rule = literalPattern("hue");
    expect(rule.test(stripComments('if (pluginId === "hue") return null;'))).toBe(true);
    expect(rule.test(stripComments("if (pluginId === 'hue') return null;"))).toBe(true);
  });

  it.each([
    "const hue = useSliderDraft(h, commit);",
    '<Slider.Thumb aria-label="Hue" />',
    'className="mk-slider mk-slider--hue"',
    "const { h } = color; // hue in degrees",
  ])("admits %o", (snippet) => {
    expect(literalPattern("hue").test(stripComments(snippet))).toBe(false);
  });

  it("ignores a plugin id that appears only in a comment", () => {
    expect(
      literalPattern("hue").test(
        stripComments('// never branch on "hue"\nconst a = 1;'),
      ),
    ).toBe(false);
  });
});
