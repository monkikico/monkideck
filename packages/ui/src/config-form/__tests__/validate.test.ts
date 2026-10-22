/**
 * Validation, the secret split, and the clamped `awaitAction` timings.
 *
 * Pure functions, no rendering. The two that matter most are `splitValues` —
 * the single place a secret could leak into the config object — and
 * `compilePattern`, which compiles a regular expression supplied by a plugin.
 */

import { describe, expect, it } from "vitest";
import type { ConfigField, ConfigFormStep } from "@monkideck/plugin-api";

import {
  MAX_AWAIT_TIMEOUT_MS,
  MAX_PATTERN_LENGTH,
  MAX_POLL_INTERVAL_MS,
  MAX_VALIDATED_LENGTH,
  MIN_AWAIT_TIMEOUT_MS,
  MIN_POLL_INTERVAL_MS,
  clampAwaitTimings,
  compilePattern,
  splitValues,
  validateField,
  validateStep,
} from "../validate";

const text = (extra: Partial<Extract<ConfigField, { kind: "text" }>> = {}) =>
  ({ kind: "text", key: "ip", label: "IP address", ...extra }) as ConfigField;

const number = (extra: Partial<Extract<ConfigField, { kind: "number" }>> = {}) =>
  ({ kind: "number", key: "count", label: "Count", ...extra }) as ConfigField;

const secret = () =>
  ({ kind: "secret", key: "token", label: "API token" }) as ConfigField;

const stepWith = (fields: readonly ConfigField[]): ConfigFormStep => ({
  kind: "form",
  title: "Step",
  fields,
});

/* -------------------------------------------------------------------------- */
/* Patterns                                                                   */
/* -------------------------------------------------------------------------- */

describe("compilePattern", () => {
  it("compiles a usable pattern", () => {
    expect(compilePattern("^\\d+$")?.test("42")).toBe(true);
  });

  it("returns null rather than throwing on a pattern that will not compile", () => {
    // A plugin's bug must not take the form down. The driver validates again.
    expect(compilePattern("(unclosed")).toBeNull();
    expect(compilePattern("[")).toBeNull();
  });

  it("returns null for an empty or absurdly long pattern", () => {
    expect(compilePattern("")).toBeNull();
    expect(compilePattern("a".repeat(MAX_PATTERN_LENGTH + 1))).toBeNull();
  });

  it("compiles without the global flag", () => {
    // `g` makes a regex stateful through `lastIndex`, so the same input would
    // validate differently every other call — a bug that shows up as "the form
    // randomly rejects my address".
    const compiled = compilePattern("^a$");
    expect(compiled?.global).toBe(false);
    expect(compiled?.test("a")).toBe(true);
    expect(compiled?.test("a")).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Fields                                                                     */
/* -------------------------------------------------------------------------- */

describe("validateField", () => {
  it("requires a value only when the field says so", () => {
    expect(validateField(text({ required: true }), "")).toMatch(/required/);
    expect(validateField(text(), "")).toBeNull();
    // Whitespace is not a value.
    expect(validateField(text({ required: true }), "   ")).toMatch(/required/);
  });

  it("applies a pattern and prefers the plugin's own message", () => {
    const field = text({
      pattern: "^\\d+$",
      patternMessage: "Digits only, please.",
    });
    expect(validateField(field, "42")).toBeNull();
    expect(validateField(field, "4x")).toBe("Digits only, please.");
  });

  it("falls back to a generic message when the plugin supplied none", () => {
    // `patternMessage` is documented as required alongside `pattern`, but the
    // type makes it optional, so the host cannot assume it is there.
    expect(validateField(text({ pattern: "^\\d+$" }), "x")).toMatch(/expected format/);
  });

  it("fails open when the pattern will not compile", () => {
    // Trapping the user in a form they cannot submit, because of a bug in a
    // plugin, is worse than letting the driver reject the value in a moment.
    expect(validateField(text({ pattern: "(unclosed" }), "anything")).toBeNull();
  });

  it("refuses to run a pattern against an over-long value", () => {
    // The ReDoS bound: backtracking blow-up is superlinear in input length, so
    // capping the input caps the damage a hostile pattern can do.
    const long = "a".repeat(MAX_VALIDATED_LENGTH + 1);
    expect(validateField(text({ pattern: "^a+$" }), long)).toMatch(/longer than/);
  });

  it("checks numeric bounds", () => {
    const field = number({ min: 1, max: 3 });
    expect(validateField(field, "2")).toBeNull();
    expect(validateField(field, "0")).toMatch(/at least 1/);
    expect(validateField(field, "4")).toMatch(/at most 3/);
    expect(validateField(field, "two")).toMatch(/must be a number/);
  });

  it("leaves an empty optional number alone", () => {
    expect(validateField(number({ min: 1 }), "")).toBeNull();
  });

  it("does not apply a pattern to a secret", () => {
    // `pattern` is only on the text variant; a secret has no format the host
    // could know, and rejecting a credential for shape would be guesswork.
    expect(validateField(secret(), "anything at all")).toBeNull();
  });
});

describe("validateStep", () => {
  it("reports every problem, in field order", () => {
    const problems = validateStep(
      stepWith([
        text({ key: "a", label: "A", required: true }),
        number({ key: "b", label: "B", min: 5 }),
      ]),
      { a: "", b: "1" },
    );
    expect(problems.map((one) => one.key)).toEqual(["a", "b"]);
  });

  it("is empty when everything is acceptable", () => {
    expect(validateStep(stepWith([text()]), { ip: "192.0.2.1" })).toEqual([]);
  });

  it("treats a missing key as an empty value", () => {
    expect(validateStep(stepWith([text({ required: true })]), {})).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* The secret split                                                           */
/* -------------------------------------------------------------------------- */

describe("splitValues", () => {
  it("keeps a secret out of the config object entirely", () => {
    // The contract's promise, kept here or nowhere: this is the only place a
    // form's inputs become a config object.
    const split = splitValues(stepWith([text(), secret()]), {
      ip: "192.0.2.1",
      token: "s3cr3t-value",
    });

    expect(split.values).toEqual({ ip: "192.0.2.1" });
    expect(split.secrets).toEqual({ token: "s3cr3t-value" });
    expect(JSON.stringify(split.values)).not.toContain("s3cr3t-value");
    expect(Object.keys(split.values)).not.toContain("token");
  });

  it("types a number as a number, not as its text", () => {
    const split = splitValues(stepWith([number()]), { count: "3" });
    expect(split.values).toEqual({ count: 3 });
    expect(typeof split.values.count).toBe("number");
  });

  it("omits an empty optional field rather than sending an empty string", () => {
    // A driver checking `config.x === undefined` and one checking `config.x`
    // would otherwise disagree about whether the user filled it in.
    const split = splitValues(stepWith([text({ key: "a", label: "A" })]), { a: "  " });
    expect("a" in split.values).toBe(false);
  });

  it("trims, so a pasted address with a trailing space still works", () => {
    const split = splitValues(stepWith([text()]), { ip: " 192.0.2.1 " });
    expect(split.values).toEqual({ ip: "192.0.2.1" });
  });

  it("ignores a key the step did not declare", () => {
    // Stale state from a previous step must not become part of this one's
    // config; the schema is the authority on what a step collects.
    const split = splitValues(stepWith([text()]), { ip: "192.0.2.1", stray: "x" });
    expect(split.values).toEqual({ ip: "192.0.2.1" });
  });

  it("does not emit NaN for an unparseable number", () => {
    // Validation catches this first; a NaN reaching a driver would be far
    // harder to trace than a missing key.
    const split = splitValues(stepWith([number()]), { count: "two" });
    expect("count" in split.values).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* awaitAction timings                                                        */
/* -------------------------------------------------------------------------- */

describe("clampAwaitTimings", () => {
  it("passes sensible values through", () => {
    expect(clampAwaitTimings({ pollIntervalMs: 2000, timeoutMs: 60_000 })).toEqual({
      pollIntervalMs: 2000,
      timeoutMs: 60_000,
    });
  });

  it("raises a poll interval that would hammer the device", () => {
    // The Hue bridge tolerates roughly ten commands per second in total, and a
    // pairing poll should not be spending that budget.
    expect(
      clampAwaitTimings({ pollIntervalMs: 10, timeoutMs: 60_000 }).pollIntervalMs,
    ).toBe(MIN_POLL_INTERVAL_MS);
  });

  it("caps a poll interval so slow it looks broken", () => {
    expect(
      clampAwaitTimings({ pollIntervalMs: 120_000, timeoutMs: 300_000 }).pollIntervalMs,
    ).toBe(MAX_POLL_INTERVAL_MS);
  });

  it("caps a timeout, because a pairing flow may not hang indefinitely", () => {
    expect(
      clampAwaitTimings({ pollIntervalMs: 2000, timeoutMs: 999_999_999 }).timeoutMs,
    ).toBe(MAX_AWAIT_TIMEOUT_MS);
  });

  it("never lets the timeout be shorter than one poll", () => {
    // Otherwise the loop gives up before it has asked even once.
    const timings = clampAwaitTimings({ pollIntervalMs: 10_000, timeoutMs: 1 });
    expect(timings.timeoutMs).toBeGreaterThanOrEqual(timings.pollIntervalMs);
  });

  it("survives values that are not numbers at all", () => {
    // The schema is untrusted input; `NaN` here would make the progress bar
    // render `NaN%` and the poll loop spin.
    const timings = clampAwaitTimings({
      pollIntervalMs: Number.NaN,
      timeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(timings.pollIntervalMs).toBe(MIN_POLL_INTERVAL_MS);
    expect(timings.timeoutMs).toBe(MIN_AWAIT_TIMEOUT_MS);
  });
});
