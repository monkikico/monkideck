/**
 * The UI renders plugin **data**, never plugin **markup** — and never learns
 * which plugin it is rendering.
 *
 * # Why a source-reading test and not a rendering one
 *
 * You cannot prove a negative by rendering. A test that renders a schema with
 * `<script>` in a label and asserts nothing executed proves that one schema is
 * handled, not that the package has no escape hatch. The escape hatches are
 * countable and greppable — `dangerouslySetInnerHTML`, `innerHTML`,
 * `insertAdjacentHTML`, `document.write` — so reading the sources is both
 * stronger and cheaper.
 *
 * Same ESLint-plus-structural split the repo uses elsewhere: ESLint for named
 * boundaries (`packages/ui` may not import a driver), a source read for
 * "everything except".
 *
 * # The `pluginId` rule is the one to defend
 *
 * `dangerouslySetInnerHTML` is unlikely to arrive by accident. `pluginId` is
 * very likely: it is in scope everywhere a device is, and `if (pluginId ===
 * "hue")` is the shortest path past any awkward difference between drivers. The
 * moment that lands, the plugin list is hardcoded into the view layer and
 * `DeviceDescriptor.supports` — which exists precisely to prevent it — is
 * decoration.
 *
 * Comments are stripped first, so the paragraph you are reading can name the
 * thing it forbids.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "@monkideck/test-utils";

/** `packages/ui/src`. */
const SRC = join(import.meta.dirname, "..", "..");

type Source = { readonly file: string; readonly raw: string; readonly code: string };

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Tests legitimately read files and import plugins to get a real schema.
      // The boundary is about shipped code.
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const SOURCES: readonly Source[] = sourceFiles(SRC).map((file) => {
  const raw = readFileSync(file, "utf8");
  return { file, raw, code: stripComments(raw) };
});

/** Only the config-form sources, for the rules that are specific to it. */
const CONFIG_FORM = SOURCES.filter((source) => source.file.includes("config-form"));

const FORBIDDEN: readonly { readonly label: string; readonly test: RegExp }[] = [
  {
    label: "dangerouslySetInnerHTML (a plugin supplies strings, never markup)",
    test: /\bdangerouslySetInnerHTML\b/,
  },
  { label: "innerHTML or outerHTML", test: /\b(?:inner|outer)HTML\b/ },
  { label: "insertAdjacentHTML", test: /\binsertAdjacentHTML\b/ },
  { label: "document.write", test: /\bdocument\s*\.\s*write\b/ },
  { label: "eval or the Function constructor", test: /\beval\s*\(|\bnew\s+Function\b/ },
  {
    label: "injecting a stylesheet (plugin CSS would escape the design system)",
    test: /\b(?:insertRule|styleSheets|createElement\s*\(\s*["']style)/,
  },
];

describe("the UI's shipped sources", () => {
  it("were found", () => {
    // Guards against every assertion below passing because the walk found
    // nothing — the failure mode a source-reading test must rule out first.
    expect(SOURCES.length).toBeGreaterThanOrEqual(4);
    expect(CONFIG_FORM.length).toBeGreaterThanOrEqual(3);
    expect(CONFIG_FORM.some((source) => source.code.includes("ConfigForm"))).toBe(true);
  });

  it.each(FORBIDDEN)("contain no $label", ({ test }) => {
    const offenders = SOURCES.filter((source) => test.test(source.code)).map(
      (source) => source.file,
    );
    expect(offenders).toEqual([]);
  });
});

describe("the config-form renderer", () => {
  it("never references a pluginId", () => {
    // Not `DeviceDescriptor.pluginId`, not a prop, not a variable. If the
    // renderer cannot ask which plugin produced a schema, it cannot branch on it.
    const offenders = CONFIG_FORM.filter((source) =>
      /\bpluginId\b/.test(source.code),
    ).map((source) => source.file);
    expect(offenders).toEqual([]);
  });

  it("imports no driver", () => {
    // ESLint says the same thing; this catches the spellings a config glob can
    // miss, and keeps working if the config is ever reorganised.
    const specifier =
      /(?:^\s*(?:import|export)[^'"]*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/gm;
    for (const source of CONFIG_FORM) {
      for (const match of source.code.matchAll(specifier)) {
        expect(match[1], `${source.file} imports a driver`).not.toMatch(
          /plugins?[/-](?!api)/,
        );
      }
    }
  });

  it("still documents the rules it follows", () => {
    // The comments that broke the first version of this file. Their presence is
    // worth asserting: stripping must not become a reason to stop writing them.
    expect(
      SOURCES.some((source) => source.raw.includes("dangerouslySetInnerHTML")),
    ).toBe(true);
    expect(SOURCES.some((source) => source.raw.includes("pluginId"))).toBe(true);
  });
});

describe("the rules are live, not decorative", () => {
  it.each([
    ["<div dangerouslySetInnerHTML={{ __html: field.help }} />", 0],
    ["node.innerHTML = field.label;", 1],
    ['el.insertAdjacentHTML("beforeend", html);', 2],
    ['document.write("<b>");', 3],
    ['new Function("return 1");', 4],
    ["sheet.insertRule(css);", 5],
  ])("rejects %o", (snippet, ruleIndex) => {
    expect(FORBIDDEN[ruleIndex]?.test.test(snippet)).toBe(true);
  });

  it.each([
    '<p className="mk-field__help">{field.help}</p>',
    "return <span>{step.title}</span>;",
    "const id = `${idPrefix}-${field.key}`;",
    // `documented` must not trip the `document.write` rule.
    "const documented = 1;",
  ])("admits %o", (snippet) => {
    expect(FORBIDDEN.some((rule) => rule.test.test(snippet))).toBe(false);
  });

  it("admits a comment that names a forbidden construct, once stripped", () => {
    const source =
      "// A plugin supplies strings, never dangerouslySetInnerHTML.\nconst a = 1;";
    expect(FORBIDDEN.some((rule) => rule.test.test(source))).toBe(true);
    expect(FORBIDDEN.some((rule) => rule.test.test(stripComments(source)))).toBe(false);
  });

  it("catches a pluginId that arrives inside code rather than a comment", () => {
    const rule = /\bpluginId\b/;
    expect(rule.test(stripComments('if (pluginId === "hue") return null;'))).toBe(true);
    expect(rule.test(stripComments("// never branch on pluginId\nconst a = 1;"))).toBe(
      false,
    );
  });
});
