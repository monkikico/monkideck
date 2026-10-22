/**
 * **Every** plugin reaches the world only through `ctx`.
 *
 * # Why this exists when ESLint already has a rule
 *
 * `eslint.config.js` sets `no-restricted-globals` for `fetch`, `setInterval`,
 * `setTimeout`, `localStorage` and `sessionStorage` across `packages/plugins`.
 * That rule matches **bare identifiers only**. Every one of these slips past it:
 *
 * ```ts
 * globalThis.fetch(url);
 * window.setInterval(poll, 1000);
 * const f = globalThis["fetch"];
 * ```
 *
 * None of those are hypothetical contortions — the `globalThis.` form is how you
 * write it in code that has to run in more than one environment, so it is the
 * spelling most likely to arrive by accident. Reading the source catches all of
 * them and needs no allowlist to maintain.
 *
 * This is the same ESLint-plus-structural-test split the repo already uses for
 * `plugin-api`'s zero-dependency rule and the host's Tauri boundary: ESLint for
 * fast editor feedback on the common spelling, a source read for the property
 * itself.
 *
 * # One file for all plugins, not one per plugin
 *
 * This started inside the Elgato package. Adding the Hue driver would have meant
 * a second copy — and a rule table that exists twice is a rule table that drifts,
 * silently, in whichever copy someone forgets. The rule is not a property of one
 * driver anyway; it is a property of *being a plugin*.
 *
 * So it lives above the plugin packages and walks all of them. A plugin added
 * tomorrow is covered the moment its directory exists, which is the coverage
 * model a boundary check should have.
 *
 * # Comments are stripped first
 *
 * The first version of this scanned raw text and immediately failed on a
 * driver's own doc comment, which *names* the globals it promises not to call. A
 * boundary test that punishes documentation gets the documentation deleted, so
 * the scan runs over code only.
 *
 * The stripper lives in `@monkideck/test-utils` because `packages/ui` needs the
 * same thing for its own boundary test, and a security-relevant helper that
 * exists twice will eventually differ in one place. Its tests live with it.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "@monkideck/test-utils";

const PLUGINS = join(import.meta.dirname, "..");

/* -------------------------------------------------------------------------- */
/* Stripping comments                                                         */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* The sources                                                                */
/* -------------------------------------------------------------------------- */

type Source = {
  readonly plugin: string;
  readonly file: string;
  readonly raw: string;
  readonly code: string;
};

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Tests legitimately use node:fs to read fixtures and the host's mock
      // transport to stand in for IPC. The boundary is about shipped code.
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every plugin directory that ships TypeScript, discovered rather than listed. */
const PLUGIN_NAMES: readonly string[] = readdirSync(PLUGINS, { withFileTypes: true })
  .filter(
    (entry) => entry.isDirectory() && existsSync(join(PLUGINS, entry.name, "src")),
  )
  .map((entry) => entry.name)
  .sort();

const SOURCES: readonly Source[] = PLUGIN_NAMES.flatMap((plugin) =>
  sourceFiles(join(PLUGINS, plugin, "src")).map((file) => {
    const raw = readFileSync(file, "utf8");
    return { plugin, file, raw, code: stripComments(raw) };
  }),
);

/** Matches `import ... from "x"`, `export ... from "x"`, and `import("x")`. */
const SPECIFIER =
  /(?:^\s*(?:import|export)[^'"]*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/gm;

/**
 * Each rule is a capability a plugin must go through `ctx` for.
 *
 * `\b` before the name rather than a start anchor, so `globalThis.fetch` and
 * `window.setInterval` fail alongside the bare identifier — which is the whole
 * gap this file exists to close.
 */
const FORBIDDEN: readonly { readonly label: string; readonly test: RegExp }[] = [
  { label: "fetch (use ctx.http.request)", test: /\bfetch\s*[(?[]/ },
  { label: "XMLHttpRequest (use ctx.http.request)", test: /\bXMLHttpRequest\b/ },
  { label: "WebSocket (use ctx.http.request)", test: /\bWebSocket\b/ },
  {
    label: "EventSource (v0 polls; the host owns scheduling)",
    test: /\bEventSource\b/,
  },
  { label: "setInterval (polling is host-owned)", test: /\bsetInterval\b/ },
  { label: "setTimeout (timing is host-owned)", test: /\bsetTimeout\b/ },
  {
    label: "queueMicrotask or requestAnimationFrame",
    test: /\b(?:queueMicrotask|requestAnimationFrame)\b/,
  },
  {
    label: "localStorage or sessionStorage (use ctx.store)",
    test: /\b(?:local|session)Storage\b/,
  },
  { label: "indexedDB (use ctx.store)", test: /\bindexedDB\b/ },
  {
    label: "document or navigator (a plugin has no DOM)",
    test: /\b(?:document|navigator)\s*\./,
  },
  { label: "process (a plugin has no Node environment)", test: /\bprocess\s*\./ },
  { label: "eval or the Function constructor", test: /\beval\s*\(|\bnew\s+Function\b/ },
];

describe("every plugin's shipped sources", () => {
  it("were found", () => {
    // Guards against every assertion below passing because the walk found
    // nothing — the failure mode a source-reading test must rule out first.
    expect(PLUGIN_NAMES.length).toBeGreaterThanOrEqual(3);
    expect(SOURCES.length).toBeGreaterThanOrEqual(6);
    for (const plugin of PLUGIN_NAMES) {
      expect(
        SOURCES.filter((source) => source.plugin === plugin).length,
        `${plugin} contributed no sources to the scan`,
      ).toBeGreaterThan(0);
    }
    expect(SOURCES.some((source) => source.code.includes("applyState"))).toBe(true);
  });

  it.each(FORBIDDEN)("contain no $label", ({ test }) => {
    const offenders = SOURCES.filter((source) => test.test(source.code)).map(
      (source) => source.file,
    );
    expect(offenders).toEqual([]);
  });

  it("import nothing but the contract and each other", () => {
    // Not `@monkideck/host`, which is a devDependency for the tests only. A
    // plugin that imported the host would defeat the contract's whole purpose.
    for (const plugin of PLUGIN_NAMES) {
      const external = [
        ...new Set(
          SOURCES.filter((source) => source.plugin === plugin).flatMap((source) =>
            [...source.code.matchAll(SPECIFIER)].flatMap((match) =>
              match[1] && !match[1].startsWith(".") ? [match[1]] : [],
            ),
          ),
        ),
      ].sort();
      expect(external, `${plugin} imports more than the contract`).toEqual([
        "@monkideck/plugin-api",
      ]);
    }
  });

  it("import only types from the contract", () => {
    // The contract exports exactly one runtime value, and no driver needs it. A
    // value import would mean the plugin and the host must agree at runtime on
    // which copy of the contract they are running.
    for (const source of SOURCES) {
      for (const match of source.code.matchAll(SPECIFIER)) {
        if (match[1] !== "@monkideck/plugin-api") continue;
        expect(match[0], `${source.file} imports a value from the contract`).toContain(
          "import type",
        );
      }
    }
  });

  it("still document the rule they follow", () => {
    // The comment that broke the first version of this test. Its presence is
    // worth asserting: stripping comments must not become a reason to stop
    // writing them.
    expect(SOURCES.some((source) => source.raw.includes("setInterval"))).toBe(true);
  });
});

describe("the rules are live, not decorative", () => {
  // Each rule is checked against source it must reject, so a regex that stops
  // matching fails here rather than silently approving everything.
  it.each([
    ["const r = await fetch(url);", 0],
    ["globalThis.fetch(url);", 0],
    ["window.fetch(url);", 0],
    ["const x = new XMLHttpRequest();", 1],
    ["new WebSocket(url);", 2],
    ["new EventSource(url);", 3],
    ["globalThis.setInterval(poll, 1000);", 4],
    ["setTimeout(() => 1, 5);", 5],
    ["queueMicrotask(fn);", 6],
    ["window.localStorage.setItem('a', 'b');", 7],
    ["indexedDB.open('db');", 8],
    ["navigator.onLine;", 9],
    ["process.env.HOME;", 10],
    ["new Function('return 1');", 11],
  ])("rejects %o", (snippet, ruleIndex) => {
    expect(FORBIDDEN[ruleIndex]?.test.test(snippet)).toBe(true);
  });

  it.each([
    "const lights = await getJson(ctx, url);",
    "return ctx.http.request({ method: 'GET', url });",
    "ctx.log('info', 'connected');",
    // `documentation` must not trip the `document` rule, nor `processed` the
    // `process` one — which is what the `\\s*\\.` in both is for.
    "const documentation = 1;",
    "const processed = lights.map(toLightState);",
  ])("admits %o", (snippet) => {
    expect(FORBIDDEN.some((rule) => rule.test.test(snippet))).toBe(false);
  });

  it("admits a comment that names a forbidden global, once stripped", () => {
    // End to end: the exact shape that broke the first version.
    const source =
      "// Polling is host-owned; this driver never calls setInterval.\nconst a = 1;";
    expect(FORBIDDEN.some((rule) => rule.test.test(source))).toBe(true);
    expect(FORBIDDEN.some((rule) => rule.test.test(stripComments(source)))).toBe(false);
  });
});
