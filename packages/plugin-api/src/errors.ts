/**
 * The five error kinds, and the `Result` type they travel in.
 *
 * # Why Result rather than thrown exceptions
 *
 * The five kinds exist because each one demands a different response from the
 * UI: retry with backoff, prompt re-pairing, show the device's message, fix a
 * manifest, or fault the connection. That only works if the kind survives the
 * trip from driver to host.
 *
 * Thrown exceptions do not carry it reliably:
 *
 * - TypeScript types `catch` as `unknown`, so every call site needs an unsafe
 *   narrowing step that nothing checks.
 * - A thrown `Error` does not survive `structuredClone`. When plugins move to a
 *   Worker, everything except `message` is lost — including the kind.
 * - "Device is offline" is the *normal* case for LAN devices, not an
 *   exceptional one. Modelling it as an exception invites callers to forget it.
 *
 * So the contract is explicit: every fallible operation returns
 * `Result<T, PluginError>`. This also mirrors `monkideck-core` on the Rust
 * side, so the same shape holds from the webview down to `reqwest`.
 *
 * A driver that throws anyway is not a catastrophe — the host wraps every
 * plugin call and converts an unexpected throw into `ContractError` — but it is
 * a contract violation, and it will be reported as one.
 */

import type { JsonObject } from "./json.js";

/** Discriminator for the five error kinds. */
export type PluginErrorKind =
  /** Network, timeout, DNS, or TLS failure. The request did not complete. */
  | "transport"
  /** A credential was rejected or is missing. Usually means "re-pair". */
  | "auth"
  /** The device completed the request and reported a failure of its own. */
  | "device"
  /** The plugin asked for something its manifest does not grant. */
  | "capability-denied"
  /** The plugin misbehaved: threw, returned the wrong shape, or broke a rule. */
  | "contract";

/**
 * A serialisable error.
 *
 * `retryable` is advisory and only meaningful for `transport` and `device`:
 * it tells the host coordinator whether backoff-and-retry could plausibly
 * succeed, or whether retrying just burns the device's rate limit.
 */
export type PluginError = {
  readonly kind: PluginErrorKind;
  /** Human-readable, safe to show in the UI. Must not contain a secret. */
  readonly message: string;
  /** Advisory: could a retry plausibly succeed? */
  readonly retryable?: boolean;
  /** HTTP status, when the error came from a device response. */
  readonly status?: number;
  /** Structured detail for logs. Must not contain a secret. */
  readonly detail?: JsonObject;
};

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E = PluginError> = { readonly ok: false; readonly error: E };

/**
 * The return type of every fallible contract operation.
 *
 * Constructed as plain object literals — `{ ok: true, value }` and
 * `{ ok: false, error }` — because this package ships no runtime helpers. See
 * the note on `PLUGIN_API_VERSION` in version.ts for why that restraint
 * matters.
 */
export type Result<T, E = PluginError> = Ok<T> | Err<E>;
