/**
 * The TypeScript half of the cross-language error contract.
 *
 * `core/tests/fixtures/error-taxonomy.json` is asserted from both sides. Rust
 * (`core/tests/error_taxonomy.rs`) asserts that `CoreError` serialises to exactly
 * those objects. This file asserts that each one is a valid `PluginError` on
 * arrival, and — the part that actually prevents drift — that the set of kinds in
 * the fixture is **exactly** the `PluginErrorKind` union.
 *
 * That last claim is proven in two halves, because neither alone is enough:
 *
 * 1. **Compile time.** `KINDS` is checked against the union in both directions,
 *    so it cannot omit a kind or invent one. A type is erased at runtime, so this
 *    is the only place the union itself can be checked.
 * 2. **Run time.** The fixture's kinds are compared against `KINDS`.
 *
 * Add a sixth kind to the contract and step 1 fails. Add one to the fixture
 * without the contract and step 2 fails. Change the wire shape in Rust and the
 * Rust test fails. There is no edit that satisfies all three by accident.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { Expect, PluginError, PluginErrorKind } from "@monkideck/plugin-api";

import { findSerialisationProblem } from "../boundary.js";

/* -------------------------------------------------------------------------- */
/* Compile-time: KINDS is exactly the union                                   */
/* -------------------------------------------------------------------------- */

const KINDS = ["transport", "auth", "device", "capability-denied", "contract"] as const;

type ListedKind = (typeof KINDS)[number];

/** Every listed value is a real kind — catches a typo or an invented kind. */
type _NoExtras = Expect<
  [Exclude<ListedKind, PluginErrorKind>] extends [never] ? true : false
>;
/** Every real kind is listed — catches a kind added to the contract but not here. */
type _NoneMissing = Expect<
  [Exclude<PluginErrorKind, ListedKind>] extends [never] ? true : false
>;

/* -------------------------------------------------------------------------- */
/* The fixture                                                                */
/* -------------------------------------------------------------------------- */

type FixtureCase = {
  readonly name: string;
  readonly note?: string;
  readonly error: unknown;
};

const FIXTURE_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "core",
  "tests",
  "fixtures",
  "error-taxonomy.json",
);

const CASES: readonly FixtureCase[] = (() => {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) {
    throw new Error(`${FIXTURE_PATH} has no cases array`);
  }
  return cases as readonly FixtureCase[];
})();

/**
 * Narrow an unknown fixture object to `PluginError`.
 *
 * Written by hand rather than with zod on purpose: zod would check the schema
 * *this file* declares, and the point is to check the shape the **contract**
 * declares. Returning the value typed as `PluginError` means the compiler
 * verifies the narrowing against the real type, so a field the contract renames
 * fails to compile here.
 */
function asPluginError(value: unknown): PluginError {
  if (typeof value !== "object" || value === null) {
    throw new Error(`not an object: ${JSON.stringify(value)}`);
  }
  const candidate = value as Record<string, unknown>;
  const kind = candidate.kind;
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) {
    throw new Error(`not one of the five kinds: ${JSON.stringify(kind)}`);
  }
  if (typeof candidate.message !== "string") {
    throw new Error(`message is not a string: ${JSON.stringify(candidate.message)}`);
  }
  return {
    kind: kind as PluginErrorKind,
    message: candidate.message,
    ...(candidate.retryable === undefined
      ? {}
      : { retryable: candidate.retryable as boolean }),
    ...(candidate.status === undefined ? {} : { status: candidate.status as number }),
    // `NonNullable`, because under `exactOptionalPropertyTypes` the indexed
    // access `PluginError["detail"]` still includes `undefined` — which is
    // exactly what an exact optional refuses to be assigned.
    ...(candidate.detail === undefined
      ? {}
      : { detail: candidate.detail as NonNullable<PluginError["detail"]> }),
  };
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe("the IPC error taxonomy", () => {
  it("finds the fixture Rust writes against", () => {
    // Guards against the whole suite passing because the path drifted and the
    // array came back empty.
    expect(CASES.length).toBeGreaterThanOrEqual(8);
  });

  it.each(CASES.map((entry) => [entry.name, entry] as const))(
    "%s arrives as a valid PluginError",
    (_name, entry) => {
      const error = asPluginError(entry.error);
      expect((KINDS as readonly string[]).includes(error.kind)).toBe(true);
      expect(error.message.length).toBeGreaterThan(0);
    },
  );

  it("covers exactly the five kinds, no more and no fewer", () => {
    const present = [
      ...new Set(CASES.map((entry) => asPluginError(entry.error).kind)),
    ].sort();
    expect(present).toEqual([...KINDS].sort());
  });

  it("carries nothing that cannot cross the plugin boundary", () => {
    // The same walk the call guard uses. An error travelling from Rust has to
    // survive being handed to a plugin, so it must satisfy the same rule — and a
    // `null` where the contract expects an absent optional would fail here.
    for (const entry of CASES) {
      expect(findSerialisationProblem(entry.error, entry.name)).toBeNull();
    }
  });

  it("never uses an explicit null for an absent optional", () => {
    // `exactOptionalPropertyTypes` means absent, not null. Asserted on both sides
    // because it is the one difference serde will happily produce.
    for (const entry of CASES) {
      for (const [key, value] of Object.entries(entry.error as object)) {
        expect(value, `${entry.name} has an explicit null at ${key}`).not.toBeNull();
      }
    }
  });

  it("marks capability-denied as never retryable", () => {
    // Load-bearing for the coordinator: a denial is always a manifest bug, so
    // retrying it burns the device's rate limit and hides the real problem.
    const denials = CASES.map((entry) => asPluginError(entry.error)).filter(
      (error) => error.kind === "capability-denied",
    );
    expect(denials.length).toBeGreaterThan(0);
    for (const denial of denials) {
      expect(denial.retryable).toBe(false);
    }
  });

  it("keeps `status` only where a device answered", () => {
    for (const entry of CASES) {
      const error = asPluginError(entry.error);
      if (error.status !== undefined) {
        expect(["device", "transport"]).toContain(error.kind);
      }
    }
  });
});
