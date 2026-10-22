/**
 * Turning an IPC rejection back into a `PluginError`.
 *
 * # The kind must survive the trip, and only that
 *
 * `monkideck_core::CoreError` already serialises to exactly the `PluginError`
 * shape — that is what `core/tests/fixtures/error-taxonomy.json` pins down from
 * both languages — so the common case here is *not* a translation. It is a
 * check: does this rejection look like the contract, and if so, pass it through
 * unchanged so `auth` stays `auth` and the coordinator can act on it.
 *
 * The reason this needs a file at all is everything that is **not** a
 * `CoreError`. `invoke` rejects with whatever comes back, and three other things
 * can come back:
 *
 * 1. A plain string, from Tauri itself — an unknown command, an argument that
 *    failed to deserialise, or a call the app's capability file does not permit.
 * 2. A thrown `Error` from the JS side of the bridge — most often
 *    `__TAURI_INTERNALS__` being absent because the page is running in a plain
 *    browser rather than the webview.
 * 3. Anything at all, if a future command returns a bare `String` error.
 *
 * # Everything unrecognised is `contract`, never `transport`
 *
 * This is the load-bearing decision in the file, and it is about retries rather
 * than tidiness.
 *
 * `transport` means "the request did not complete, and trying again might
 * work" — the host coordinator is entitled to back off and retry it, forever if
 * the device stays offline. Every failure listed above is instead a permanent
 * defect in this app: a command name that does not exist will not start
 * existing, and a missing IPC bridge will not appear. Labelling one `transport`
 * would convert a bug that should be fixed once into a retry loop that hides it
 * and burns the device's rate limit on the way.
 *
 * `contract` is also honest about who is at fault. Unlike the other four kinds
 * it does not point at the device or the network; it says the code on one side
 * of a boundary broke its promise to the other. That is precisely what an
 * unrecognised IPC rejection is.
 *
 * The cost of being wrong in this direction is small and visible — a real
 * transport failure mislabelled `contract` shows up as an error the UI reports
 * instead of retrying. The cost in the other direction is an invisible infinite
 * retry. So the default is the one that fails loudly.
 */

import type { JsonObject, PluginError, PluginErrorKind } from "@monkideck/plugin-api";

import { findSerialisationProblem } from "../boundary.js";

const KINDS: ReadonlySet<string> = new Set<PluginErrorKind>([
  "transport",
  "auth",
  "device",
  "capability-denied",
  "contract",
]);

/**
 * Does this value carry a usable kind and message?
 *
 * Deliberately weaker than "is a valid PluginError": extra fields are tolerated
 * and dropped by `toPluginError`. A rejection with a good kind and a good
 * message is worth keeping even if something else about it is odd, because the
 * kind is the part the coordinator branches on.
 */
export function isPluginErrorLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.kind === "string" &&
    KINDS.has(candidate.kind) &&
    typeof candidate.message === "string" &&
    candidate.message.length > 0
  );
}

/** Best-effort one-line rendering of something that is not a `PluginError`. */
function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // A circular or bigint-bearing rejection. Losing the detail is fine; losing
    // the whole error because rendering it threw is not.
    return Object.prototype.toString.call(value);
  }
}

/**
 * Normalise an IPC rejection into the taxonomy.
 *
 * `context` names the call site — `"http_request"`, `"acl_grant"` — and is
 * prefixed onto wrapped messages only. A pass-through keeps core's message
 * exactly, because that message is already written for a human and may be shown
 * in the UI.
 */
export function toPluginError(value: unknown, context: string): PluginError {
  if (isPluginErrorLike(value)) {
    const source = value as Record<string, unknown>;
    // Rebuilt field by field rather than spread, so an unrecognised field on the
    // wire cannot ride along into a type that claims not to have it. Same
    // reasoning as `toManifest` in manifest-schema.ts.
    return {
      kind: source.kind as PluginErrorKind,
      message: source.message as string,
      ...(typeof source.retryable === "boolean" ? { retryable: source.retryable } : {}),
      ...(typeof source.status === "number" && Number.isInteger(source.status)
        ? { status: source.status }
        : {}),
      // Validated with the same walk the plugin boundary uses: `detail` reaches
      // logs, and a `detail` that cannot be serialised would throw there instead
      // of here, far from the cause.
      ...(typeof source.detail === "object" &&
      source.detail !== null &&
      !Array.isArray(source.detail) &&
      findSerialisationProblem(source.detail) === null
        ? { detail: source.detail as JsonObject }
        : {}),
    };
  }

  return {
    kind: "contract",
    message: `${context} failed with an error that is not part of the contract: ${describe(value)}`,
    // Explicit rather than omitted. A defect in this app is never worth
    // retrying, and leaving it undefined would let a coordinator default to
    // "maybe" — see the header note.
    retryable: false,
  };
}
