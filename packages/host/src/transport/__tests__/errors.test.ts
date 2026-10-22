/**
 * The IPC error mapping.
 *
 * Two properties matter and they pull in opposite directions, which is why they
 * are tested separately:
 *
 * 1. A real `CoreError` must survive **untouched** — the kind especially, since
 *    that is what the coordinator branches on. Asserted against the committed
 *    cross-language fixture rather than against hand-written objects, so this
 *    file cannot drift from what Rust actually sends.
 * 2. Anything else must become `contract` with `retryable: false`, never
 *    `transport`. See the header of `errors.ts` for why that direction is the
 *    safe one: mislabelling a defect as `transport` turns a fix-once bug into an
 *    invisible retry loop.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { PluginErrorKind } from "@monkideck/plugin-api";

import { isPluginErrorLike, toPluginError } from "../errors.js";

const FIXTURE_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "core",
  "tests",
  "fixtures",
  "error-taxonomy.json",
);

type FixtureCase = { readonly name: string; readonly error: Record<string, unknown> };

const CASES: readonly FixtureCase[] = (() => {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) throw new Error(`${FIXTURE_PATH} has no cases array`);
  return cases as readonly FixtureCase[];
})();

describe("toPluginError, on something core actually sends", () => {
  it("found the fixture", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(8);
  });

  it.each(CASES.map((entry) => [entry.name, entry] as const))(
    "passes %s through unchanged",
    (_name, entry) => {
      // Deep equality, not just the kind: a mapping layer that quietly dropped
      // `status` or `retryable` would still pass a kind-only assertion, and the
      // coordinator needs both.
      expect(toPluginError(entry.error, "http_request")).toEqual(entry.error);
    },
  );

  it("preserves every kind the taxonomy has", () => {
    const kinds = new Set(
      CASES.map((entry) => toPluginError(entry.error, "x").kind as string),
    );
    expect([...kinds].sort()).toEqual(
      ["auth", "capability-denied", "contract", "device", "transport"].sort(),
    );
  });
});

describe("toPluginError, on a well-formed error", () => {
  const base = { kind: "auth" as PluginErrorKind, message: "key rejected" };

  it("keeps the optional fields it recognises", () => {
    expect(
      toPluginError(
        { ...base, retryable: true, status: 403, detail: { attempt: 2 } },
        "x",
      ),
    ).toEqual({ ...base, retryable: true, status: 403, detail: { attempt: 2 } });
  });

  it("drops a field the contract does not have", () => {
    // Rebuilt field by field rather than spread, so a future core field cannot
    // ride along into a type that claims not to have it.
    const mapped = toPluginError({ ...base, stack: "...", cause: {} }, "x");
    expect(mapped).toEqual(base);
    expect(Object.keys(mapped).sort()).toEqual(["kind", "message"]);
  });

  it.each([
    ["a non-boolean retryable", { retryable: "yes" }],
    ["a non-integer status", { status: 4.5 }],
    ["a string status", { status: "403" }],
    ["an array detail", { detail: [1, 2] }],
    ["a null detail", { detail: null }],
    ["a string detail", { detail: "nope" }],
  ])("drops %s", (_label, extra) => {
    expect(toPluginError({ ...base, ...extra }, "x")).toEqual(base);
  });

  it("drops a detail that could not be serialised", () => {
    // A `Date` is legal JS and illegal JSON-as-data: it stringifies to a string
    // and comes back as one, so it would silently change shape. The same walk
    // the plugin boundary uses catches it.
    expect(toPluginError({ ...base, detail: { at: new Date(0) } }, "x")).toEqual(base);
  });

  it("omits an absent optional rather than setting it to undefined", () => {
    // `exactOptionalPropertyTypes` means absent, and an explicit `undefined`
    // would fail the boundary walk on the way to a plugin.
    expect(Object.keys(toPluginError(base, "x"))).toEqual(["kind", "message"]);
  });
});

describe("toPluginError, on anything else", () => {
  const cases: readonly [string, unknown][] = [
    ["a bare string", "command acl_grant not found"],
    ["an Error", new TypeError("__TAURI_INTERNALS__ is undefined")],
    ["undefined", undefined],
    ["null", null],
    ["a number", 500],
    ["an object with no kind", { message: "hi" }],
    ["an invented kind", { kind: "oops", message: "hi" }],
    ["a kind that is not a string", { kind: 1, message: "hi" }],
    ["an empty message", { kind: "auth", message: "" }],
    ["a missing message", { kind: "auth" }],
  ];

  it.each(cases)("maps %s to contract, not transport", (_label, value) => {
    const mapped = toPluginError(value, "http_request");
    expect(mapped.kind).toBe("contract");
    // The specific thing this file exists to prevent: a permanent defect
    // labelled retryable, which a coordinator would retry forever.
    expect(mapped.retryable).toBe(false);
  });

  it.each(cases)("names the failing command in the message for %s", (_label, value) => {
    expect(toPluginError(value, "store_set").message).toContain("store_set");
  });

  it("carries the original text through", () => {
    expect(toPluginError("command not found", "acl_grant").message).toContain(
      "command not found",
    );
    expect(toPluginError(new RangeError("too big"), "x").message).toContain(
      "RangeError: too big",
    );
  });

  it("does not throw on a value that cannot be stringified", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(toPluginError(circular, "x").kind).toBe("contract");
    expect(toPluginError({ big: 1n }, "x").kind).toBe("contract");
  });
});

describe("isPluginErrorLike", () => {
  it.each([
    [{ kind: "transport", message: "x" }, true],
    [{ kind: "transport", message: "x", extra: 1 }, true],
    [{ kind: "nope", message: "x" }, false],
    [{ kind: "transport", message: "" }, false],
    [{ kind: "transport" }, false],
    [{ message: "x" }, false],
    ["transport", false],
    [null, false],
    [undefined, false],
    // An array has no `kind`, so it fails on that rather than needing its own rule.
    [[], false],
  ])("says %o is %s", (value, expected) => {
    expect(isPluginErrorLike(value)).toBe(expected);
  });
});
