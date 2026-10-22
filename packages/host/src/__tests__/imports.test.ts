/**
 * Structural enforcement of the host's import boundary.
 *
 * # Why this exists alongside the ESLint rule
 *
 * The ESLint rule lists plugin packages by name, which means it stops covering
 * a plugin the moment someone adds one and forgets to update the config — and it
 * stops covering it *silently*, which is the worst property a boundary rule can
 * have. The natural fix, an extglob (`@monkideck/plugin-!(api)`), was tried and
 * matched nothing at all: ESLint's matcher does not support extglob, so the rule
 * read as strict and enforced zero.
 *
 * This is the same split already used for `plugin-api`'s zero-dependency rule
 * (task 3), and for the same underlying reason: ESLint is good at named
 * boundaries and unreliable at expressing "everything except this one thing".
 * Reading the sources is precise, needs no maintenance, and cannot quietly
 * degrade — if the regex stops matching, the tests that assert it *does* match
 * fail.
 *
 * # Task 8 added an exception, so the exception is tested too
 *
 * `transport/tauri-transport.ts` is allowed to import `@tauri-apps/api`. An
 * exception is a hole in a boundary, so three things are asserted about it: it
 * applies to that exact path, that file really does still need it, and no other
 * file in the repo outside `apps/desktop` has taken the same liberty. The last
 * of those is the plan's acceptance criterion and is the only one a
 * host-directory-only walk could not check.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const HOST_SRC = join(import.meta.dirname, "..");
const REPO_ROOT = join(HOST_SRC, "..", "..", "..");

/** The single file permitted to import `@tauri-apps/*`. */
const TAURI_ADAPTER = join(HOST_SRC, "transport", "tauri-transport.ts");

/** Matches `import ... from "x"`, `export ... from "x"`, and `import("x")`. */
const SPECIFIER =
  /(?:^\s*(?:import|export)[^'"]*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/gm;

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Tests legitimately import plugin-fake — proving a real plugin loads is
      // the point of the loader suite — so they are outside this boundary.
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
  });
}

function specifiersOf(file: string): readonly string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(SPECIFIER)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  );
}

const FILES = sourceFiles(HOST_SRC);

/** Every (file, specifier) pair in the host's non-test sources. */
const IMPORTS: readonly { file: string; specifier: string }[] = FILES.flatMap((file) =>
  specifiersOf(file).map((specifier) => ({ file, specifier })),
);

const FORBIDDEN: readonly {
  readonly label: string;
  readonly test: RegExp;
  /** Absolute paths exempt from this one rule. */
  readonly allowedIn?: readonly string[];
}[] = [
  {
    label:
      "a specific plugin package (the host discovers plugins, it does not import them)",
    test: /^@monkideck\/plugin-(?!api$)/,
  },
  { label: "a plugin's source directory", test: /(?:^|\/)plugins\// },
  {
    label: "the UI (the host must not depend on the view layer)",
    test: /^@monkideck\/ui/,
  },
  { label: "the desktop app", test: /^@monkideck\/desktop/ },
  {
    label: "Tauri (permitted only in the one adapter file)",
    test: /^@tauri-apps\//,
    allowedIn: [TAURI_ADAPTER],
  },
  { label: "a Node built-in (the host runs in the webview)", test: /^node:/ },
];

describe("host import boundary", () => {
  it("finds the host sources", () => {
    // Guards against the whole suite passing because the walk found nothing.
    expect(FILES.length).toBeGreaterThanOrEqual(14);
    expect(IMPORTS.length).toBeGreaterThan(0);
  });

  it.each(FORBIDDEN)("imports nothing matching $label", ({ test, allowedIn }) => {
    const exempt = allowedIn ?? [];
    const offenders = IMPORTS.filter(
      (entry) => test.test(entry.specifier) && !exempt.includes(entry.file),
    );
    expect(offenders).toEqual([]);
  });

  it("imports only its declared dependencies from outside itself", () => {
    // Spelled out rather than read from package.json: the point is to notice a
    // *new* dependency arriving, and deriving the expectation from the manifest
    // that the dependency was just added to would notice nothing. `react` is a
    // peer and must stay transitive — it arrives through zustand's React
    // binding, and importing it directly here would put the host in the view
    // layer.
    const external = [
      ...new Set(
        IMPORTS.filter((entry) => entry.file !== TAURI_ADAPTER)
          .map((entry) => entry.specifier)
          .filter((specifier) => !specifier.startsWith(".")),
      ),
    ].sort();
    expect(external).toEqual([
      "@monkideck/plugin-api",
      "immer",
      "zod",
      "zustand",
      "zustand/vanilla",
    ]);
  });

  describe("the rules are live, not decorative", () => {
    // Each rule is checked against a specifier it must reject, so a regex that
    // stops matching fails here rather than silently approving everything.
    it.each([
      ["@monkideck/plugin-fake", 0],
      ["@monkideck/plugin-hue", 0],
      ["../../plugins/fake/src/index.js", 1],
      ["@monkideck/ui/button", 2],
      ["@monkideck/desktop", 3],
      ["@tauri-apps/api/core", 4],
      ["node:fs", 5],
    ])("rejects %o", (specifier, ruleIndex) => {
      expect(FORBIDDEN[ruleIndex]?.test.test(specifier)).toBe(true);
    });

    it.each(["@monkideck/plugin-api", "zod", "./loader.js", "../registry.js"])(
      "admits %o",
      (specifier) => {
        expect(FORBIDDEN.some((rule) => rule.test.test(specifier))).toBe(false);
      },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The Tauri exception                                                        */
/* -------------------------------------------------------------------------- */

/** Directories walked for the repo-wide check. */
const SCANNED_ROOTS = ["apps", "packages"];

/** Excluded wholesale: the desktop app is *supposed* to import Tauri. */
const TAURI_ALLOWED_TREE = join(REPO_ROOT, "apps", "desktop");

function allSources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") return [];
      return allSources(path);
    }
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("the Tauri adapter is the only way into the shell", () => {
  const scanned = SCANNED_ROOTS.flatMap((root) =>
    allSources(join(REPO_ROOT, root)),
  ).filter((file) => !file.startsWith(TAURI_ALLOWED_TREE));

  it("scanned a plausible number of files", () => {
    // Same guard as above: a walk that silently returns nothing would make every
    // assertion below vacuously true.
    expect(scanned.length).toBeGreaterThanOrEqual(20);
    expect(scanned).toContain(TAURI_ADAPTER);
  });

  it("is the only file outside apps/desktop importing @tauri-apps", () => {
    const importers = scanned.filter((file) =>
      specifiersOf(file).some((specifier) => specifier.startsWith("@tauri-apps/")),
    );
    expect(importers).toEqual([TAURI_ADAPTER]);
  });

  it("still actually imports Tauri", () => {
    // An exemption for a file that no longer needs one is a hole nobody is
    // watching. If this fails, delete the exception rather than the test.
    const external = specifiersOf(TAURI_ADAPTER).filter(
      (specifier) => !specifier.startsWith("."),
    );
    expect(external).toContain("@tauri-apps/api/core");
  });

  it("imports nothing else beyond the contract", () => {
    const external = [
      ...new Set(
        specifiersOf(TAURI_ADAPTER).filter((specifier) => !specifier.startsWith(".")),
      ),
    ].sort();
    expect(external).toEqual(["@monkideck/plugin-api", "@tauri-apps/api/core"]);
  });
});
