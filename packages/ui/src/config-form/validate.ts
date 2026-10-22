/**
 * Validation for host-rendered config forms, and the split that keeps secrets
 * out of the config object.
 *
 * # This validation is a courtesy, not a gate
 *
 * The real check is in the driver. Both shipped drivers re-validate their
 * address in `connect` and return `contract` if it is wrong, precisely because
 * the form's rules are *declared by the plugin* and therefore cannot be the
 * thing that enforces them. Getting this backwards would be a security mistake:
 * a plugin that shipped a permissive pattern would appear to have been
 * validated.
 *
 * So everything here fails **open** — a pattern that will not compile lets the
 * value through rather than trapping the user in a form they cannot submit,
 * because the driver is going to check it again in a moment either way.
 *
 * # A plugin-supplied regular expression is untrusted input
 *
 * `ConfigField.pattern` is a serialised regex the host compiles and runs. That
 * is a real trust boundary, and it has two failure modes:
 *
 * 1. **It does not compile.** Caught, reported once as a plugin problem, and
 *    the field is left unvalidated.
 * 2. **It backtracks catastrophically.** `(a+)+$` against a long string will
 *    hang the webview, and JavaScript offers no way to time out a regex.
 *    Mitigated by capping the length of what is tested — blow-up is
 *    superlinear in *input* length, so a 512-character ceiling bounds it — and
 *    by capping the pattern itself.
 *
 * Neither is a complete defence, and in v0 it does not need to be: plugins are
 * in-repo and reviewed, so a hostile pattern implies a hostile plugin already
 * in the tree. When plugins become runtime-loadable this needs revisiting, and
 * the answer then is to run the match in a worker with a deadline.
 *
 * # Anchors are not added
 *
 * A pattern without `^`/`$` matches a substring, which is usually not what its
 * author meant. Adding anchors here would silently change the rule a plugin
 * declared and make its `patternMessage` a lie. Left alone deliberately.
 */

import type { ConfigField, ConfigFormStep, JsonValue } from "@monkideck/plugin-api";

/** Long enough for any real field; short enough to bound regex backtracking. */
export const MAX_VALIDATED_LENGTH = 512;

/** A pattern longer than this is a mistake, not a rule. */
export const MAX_PATTERN_LENGTH = 512;

/* -------------------------------------------------------------------------- */
/* Patterns                                                                   */
/* -------------------------------------------------------------------------- */

/** `null` when the pattern is unusable — see the header for why that is not fatal. */
export function compilePattern(source: string): RegExp | null {
  if (source.length === 0 || source.length > MAX_PATTERN_LENGTH) return null;
  try {
    // No flags. `g` in particular would make the regex stateful across calls
    // via `lastIndex`, so the same input would validate differently every other
    // time — a bug that presents as "the form randomly rejects my address".
    return new RegExp(source);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Field validation                                                           */
/* -------------------------------------------------------------------------- */

/** The message to show beneath a field, or `null` when it is acceptable. */
export function validateField(field: ConfigField, raw: string): string | null {
  const value = raw.trim();

  if (value.length === 0) {
    return field.required === true ? `${field.label} is required` : null;
  }

  if (field.kind === "number") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return `${field.label} must be a number`;
    if (field.min !== undefined && parsed < field.min) {
      return `${field.label} must be at least ${String(field.min)}`;
    }
    if (field.max !== undefined && parsed > field.max) {
      return `${field.label} must be at most ${String(field.max)}`;
    }
    return null;
  }

  if (field.kind === "text" && field.pattern !== undefined) {
    if (value.length > MAX_VALIDATED_LENGTH) {
      return `${field.label} is longer than ${String(MAX_VALIDATED_LENGTH)} characters`;
    }
    const compiled = compilePattern(field.pattern);
    // Fails open: an unusable pattern is the plugin's bug, and the driver will
    // check the value again regardless.
    if (compiled !== null && !compiled.test(value)) {
      return field.patternMessage ?? `${field.label} is not in the expected format`;
    }
  }

  return null;
}

export type FieldProblem = { readonly key: string; readonly message: string };

/** Every problem in a step, in field order, so the first one can take focus. */
export function validateStep(
  step: ConfigFormStep,
  raw: Readonly<Record<string, string>>,
): readonly FieldProblem[] {
  return step.fields.flatMap((field) => {
    const message = validateField(field, raw[field.key] ?? "");
    return message === null ? [] : [{ key: field.key, message }];
  });
}

/* -------------------------------------------------------------------------- */
/* Splitting secrets out of the config                                        */
/* -------------------------------------------------------------------------- */

export type SplitValues = {
  /** Goes to `connect`, and may be persisted. */
  readonly values: Readonly<Record<string, JsonValue>>;
  /** Goes to `ctx.secrets` only. Never merged into `values`, never persisted. */
  readonly secrets: Readonly<Record<string, string>>;
};

/**
 * Turn raw input strings into the two things the caller needs, typed.
 *
 * **The load-bearing line is `case "secret"`.** The contract states that a
 * secret field's value is absent from `connect`'s config argument "so that a
 * plugin cannot accidentally persist it". That promise is kept here or nowhere:
 * this function is the only place where a form's inputs become a config object,
 * so a secret that leaks into `values` leaks everywhere downstream.
 *
 * An empty optional field is **omitted** rather than sent as `""`. A driver
 * checking `config.x === undefined` and one checking `config.x` would otherwise
 * disagree about whether the user filled it in.
 */
export function splitValues(
  step: ConfigFormStep,
  raw: Readonly<Record<string, string>>,
): SplitValues {
  const values: Record<string, JsonValue> = {};
  const secrets: Record<string, string> = {};

  for (const field of step.fields) {
    const value = (raw[field.key] ?? "").trim();
    if (value.length === 0) continue;

    switch (field.kind) {
      case "secret":
        secrets[field.key] = value;
        break;
      case "number": {
        const parsed = Number(value);
        // Validation runs first, so this is belt and braces — but a NaN
        // reaching a driver would be far harder to trace than a missing key.
        if (Number.isFinite(parsed)) values[field.key] = parsed;
        break;
      }
      default:
        values[field.key] = value;
    }
  }

  return { values, secrets };
}

/* -------------------------------------------------------------------------- */
/* awaitAction timings                                                        */
/* -------------------------------------------------------------------------- */

/**
 * A plugin declaring 10 ms would hammer the device it is waiting for. The Hue
 * bridge tolerates roughly ten commands per second in total, and a pairing poll
 * is not the thing that should be spending that budget.
 */
export const MIN_POLL_INTERVAL_MS = 500;
export const MAX_POLL_INTERVAL_MS = 10_000;

/** The contract's own words: "a pairing flow may not hang indefinitely". */
export const MIN_AWAIT_TIMEOUT_MS = 5_000;
export const MAX_AWAIT_TIMEOUT_MS = 300_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Clamp a plugin's declared timings into what the host will actually do.
 *
 * Exported so the coordinator that drives the polling uses the **same** numbers
 * the form displays. A progress bar counting to sixty seconds while the loop
 * gives up at thirty is worse than no progress bar.
 */
export function clampAwaitTimings(step: {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
}): { readonly pollIntervalMs: number; readonly timeoutMs: number } {
  const pollIntervalMs = Number.isFinite(step.pollIntervalMs)
    ? clamp(step.pollIntervalMs, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS)
    : MIN_POLL_INTERVAL_MS;
  const timeoutMs = Number.isFinite(step.timeoutMs)
    ? clamp(step.timeoutMs, MIN_AWAIT_TIMEOUT_MS, MAX_AWAIT_TIMEOUT_MS)
    : MIN_AWAIT_TIMEOUT_MS;
  // A timeout shorter than one poll would give up before asking once.
  return { pollIntervalMs, timeoutMs: Math.max(timeoutMs, pollIntervalMs) };
}
