import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLUGIN_API_VERSION } from "../version.js";
import type { Expect, IsSerialisable } from "../json.js";
import type { PluginError, Result } from "../errors.js";
import type { PluginManifest } from "../manifest.js";
import type { HttpRequest, HttpResponse } from "../context.js";
import type {
  DeviceDescriptor,
  DeviceRef,
  DeviceSupports,
  DriverDevice,
  LightColor,
  LightState,
  LightStatePatch,
} from "../state.js";
import type {
  ConfigField,
  ConfigSchema,
  ConfigStep,
  ConnectionConfig,
} from "../config-schema.js";
import type { ConnectOutcome } from "../driver.js";

/* -------------------------------------------------------------------------- */
/* 1. The checker checks something                                            */
/* -------------------------------------------------------------------------- */

// A serialisability assertion is only worth having if it can fail. These
// negative cases prove IsSerialisable rejects what it claims to reject — the
// same discipline as proving the lint boundary rule fires rather than assuming
// it does. If any @ts-expect-error below stops erroring, the checker has
// silently become a no-op and every positive assertion in this file is
// worthless.

// @ts-expect-error Date does not survive JSON.
type _RejectsDate = Expect<IsSerialisable<{ at: Date }>>;

// @ts-expect-error Map does not survive JSON.
type _RejectsMap = Expect<IsSerialisable<{ m: Map<string, number> }>>;

// @ts-expect-error Set does not survive JSON.
type _RejectsSet = Expect<IsSerialisable<{ s: Set<string> }>>;

// @ts-expect-error A method is behaviour, not data.
type _RejectsFn = Expect<IsSerialisable<{ go: () => void }>>;

// @ts-expect-error Error loses everything but `message` across structuredClone.
type _RejectsError = Expect<IsSerialisable<{ e: Error }>>;

// @ts-expect-error bigint throws in JSON.stringify.
type _RejectsBigint = Expect<IsSerialisable<{ n: bigint }>>;

// @ts-expect-error Nested is still rejected — the walk is recursive.
type _RejectsNested = Expect<IsSerialisable<{ a: { b: { c: Date } } }>>;

// Sanity: plain data passes, so the negatives above are not just "everything
// fails".
type _AcceptsPlain = Expect<
  IsSerialisable<{ a: string; b?: number; c: readonly boolean[] }>
>;

/* -------------------------------------------------------------------------- */
/* 2. Every payload type crosses the boundary intact                          */
/* -------------------------------------------------------------------------- */

// These are the types that actually move between host and plugin. They must all
// survive JSON, because the Tauri IPC boundary is JSON and plugins are destined
// for a Worker.
//
// Deliberately absent: PluginContext and DriverPlugin. Those are RPC surfaces
// made of methods — a driver is behaviour and cannot be serialised. Their
// arguments and results are what must cross, and those are listed here. See
// json.ts for the full reasoning.

type _Manifest = Expect<IsSerialisable<PluginManifest>>;
type _Error = Expect<IsSerialisable<PluginError>>;
type _ResultState = Expect<IsSerialisable<Result<LightState>>>;
type _ResultVoid = Expect<IsSerialisable<Result<null>>>;

type _HttpReq = Expect<IsSerialisable<HttpRequest>>;
type _HttpRes = Expect<IsSerialisable<HttpResponse>>;

type _Supports = Expect<IsSerialisable<DeviceSupports>>;
type _Color = Expect<IsSerialisable<LightColor>>;
type _State = Expect<IsSerialisable<LightState>>;
type _Patch = Expect<IsSerialisable<LightStatePatch>>;
type _DriverDevice = Expect<IsSerialisable<DriverDevice>>;
type _Descriptor = Expect<IsSerialisable<DeviceDescriptor>>;
type _Ref = Expect<IsSerialisable<DeviceRef>>;

type _Field = Expect<IsSerialisable<ConfigField>>;
type _Step = Expect<IsSerialisable<ConfigStep>>;
type _Schema = Expect<IsSerialisable<ConfigSchema>>;
type _Config = Expect<IsSerialisable<ConnectionConfig>>;

type _Outcome = Expect<IsSerialisable<ConnectOutcome>>;

/* -------------------------------------------------------------------------- */
/* 3. The colour union cannot represent an impossible light                   */
/* -------------------------------------------------------------------------- */

// The original sketch had optional `kelvin` and `hsv` side by side, which makes
// "in both modes at once" representable and leaves applyState with no defined
// answer for which wins. The union removes the question.

// @ts-expect-error A light is in ct mode or hsv mode, never both.
const _impossible: LightColor = { mode: "ct", kelvin: 4000, h: 1, s: 1, v: 1 };

// @ts-expect-error ct mode requires kelvin.
const _incomplete: LightColor = { mode: "ct" };

/* -------------------------------------------------------------------------- */
/* 4. Runtime surface                                                         */
/* -------------------------------------------------------------------------- */

describe("plugin-api", () => {
  it("exports exactly one runtime value, the API version", async () => {
    const mod = await import("../index.js");
    const runtimeExports = Object.keys(mod);

    // Types erase, so anything left here is real emitted code. Keeping this at
    // one is what makes "no behaviour in the contract" checkable rather than
    // aspirational — a helper function added later fails this test.
    expect(runtimeExports).toEqual(["PLUGIN_API_VERSION"]);
  });

  it("declares a MAJOR.MINOR version", () => {
    expect(PLUGIN_API_VERSION).toMatch(/^\d+\.\d+$/);
  });

  it("is pre-1.0, so the contract may still break", () => {
    const [major] = PLUGIN_API_VERSION.split(".");
    expect(major).toBe("0");
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Zero dependencies, enforced structurally                                */
/* -------------------------------------------------------------------------- */

// ESLint cannot express this cleanly: it normalises an import source before
// pattern-matching, so "./json.js" is tested as "json.js" and any pattern broad
// enough to catch bare specifiers also catches the package's own relative
// imports. Reading the sources is precise, and it cannot be satisfied by
// accident.

const SRC_DIR = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sourceFiles(full);
    }
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

describe("zero dependencies", () => {
  it("declares no dependencies in package.json", () => {
    const pkg: unknown = JSON.parse(
      readFileSync(join(SRC_DIR, "..", "package.json"), "utf8"),
    );
    const deps = (pkg as { dependencies?: object }).dependencies;
    const peers = (pkg as { peerDependencies?: object }).peerDependencies;

    expect(deps ?? {}).toEqual({});
    expect(peers ?? {}).toEqual({});
  });

  it("imports nothing that is not relative", () => {
    const files = sourceFiles(SRC_DIR);
    // Guard against the walker silently finding nothing and the test passing
    // vacuously — the failure mode that makes structural checks untrustworthy.
    expect(files.length).toBeGreaterThanOrEqual(7);

    const offenders: string[] = [];
    const importRe = /^\s*(?:import|export)[^'"]*from\s*["']([^"']+)["']/gm;

    for (const file of files) {
      const src = readFileSync(file, "utf8");
      for (const [, specifier] of src.matchAll(importRe)) {
        if (specifier && !specifier.startsWith(".")) {
          offenders.push(`${file.replace(SRC_DIR, "")} -> ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("Result", () => {
  // Not testing behaviour — there is none — but pinning the shape, because
  // every driver constructs these as plain literals and a change here silently
  // breaks all of them.
  it("is constructible as plain object literals", () => {
    const ok: Result<LightState> = {
      ok: true,
      value: { on: true, brightness: 0.5 },
    };
    const err: Result<LightState> = {
      ok: false,
      error: { kind: "transport", message: "unreachable", retryable: true },
    };

    expect(ok.ok ? ok.value.brightness : null).toBe(0.5);
    expect(err.ok ? null : err.error.kind).toBe("transport");
  });
});
