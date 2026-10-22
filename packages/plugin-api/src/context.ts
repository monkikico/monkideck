/**
 * `PluginContext` — everything a plugin is allowed to touch.
 *
 * A plugin gets this object and nothing else. It must not call `fetch`, open a
 * socket, touch `localStorage`, or start a timer. Not because those are
 * unavailable in v0 — they are, plugins share the webview realm — but because
 * every one of them is a capability the host cannot see, cannot rate-limit,
 * cannot sandbox, and cannot test. An ESLint rule and a code review are the
 * only things enforcing this today; the runtime loader will enforce it later.
 *
 * # There is no timer capability, on purpose
 *
 * The plan sketched a fifth call, `timer.schedule`. It is deliberately absent.
 *
 * Polling, debouncing, backoff and rate limiting are all host-owned — the Hue
 * bridge tolerates roughly ten light commands per second, and one throttle in
 * one place is the entire reason plugins do not own I/O. That leaves exactly
 * one plausible plugin-side use for repetition: waiting for someone to press
 * the Hue bridge's link button. And that is better modelled as the host
 * driving an `awaitAction` config step (see config-schema.ts), calling
 * `connect` on a declared interval until it stops returning `pending`.
 *
 * So no timer is needed, and omitting it makes "no `setInterval` in plugins"
 * structurally true rather than a rule someone has to remember. Every
 * capability that does not exist is one that cannot be misused.
 *
 * Reading the clock is a different matter and is not restricted — a plugin can
 * call `Date.now()`. The restriction is on *scheduling*, which is what steals
 * control from the coordinator.
 */

import type { JsonObject, JsonValue } from "./json.js";
import type { PluginError, Result } from "./errors.js";
import type { PluginId } from "./manifest.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Bodies are strings, not bytes.
 *
 * Both launch devices speak JSON over HTTP, so a string body keeps the IPC
 * payload trivially serialisable. Binary support is deferred until something
 * needs it — Hue's SSE event stream and any image transfer are the candidates,
 * and both are out of v0 scope.
 */
export type HttpRequest = {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Host applies a default and a ceiling; a plugin cannot wait forever. */
  readonly timeoutMs?: number;
};

export type HttpResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

/**
 * Outbound HTTP, gated by the manifest's host allowlist.
 *
 * # A 4xx is not an error here
 *
 * `request` returns `Ok` for *any* completed round-trip, including 401, 404 and
 * 500. Only a failure to complete — DNS, connection refused, timeout, TLS —
 * returns `Err` with kind `transport`.
 *
 * This split matters because only the driver knows what a status means for its
 * device. Hue answers 403 when an application key has been revoked, which is an
 * `auth` error worth prompting re-pairing for. Elgato answers 404 for an
 * unknown endpoint, which is a `device` error. The transport cannot tell these
 * apart and should not try.
 *
 * A request to a host outside the allowlist returns `Err` with kind
 * `capability-denied`. That always means the manifest is wrong, never that
 * something transient happened, so the host surfaces it loudly in development.
 */
export type HttpCapability = {
  request(request: HttpRequest): Promise<Result<HttpResponse>>;
};

/**
 * Secrets, stored in the OS keychain (Windows Credential Manager, macOS
 * Keychain, Secret Service on Linux) and namespaced per plugin. One plugin
 * cannot read another's.
 *
 * This is where the Hue application key lives, and the only place it may live.
 * Never `store`, never a log line, never a manifest, never a fixture.
 *
 * Values are strings because that is what keychains hold. Windows Credential
 * Manager caps a credential blob at roughly 2560 bytes; `set` fails loudly
 * rather than truncating, because a silently truncated credential is
 * indistinguishable from a wrong one.
 */
export type SecretsCapability = {
  /** `Ok(null)` when no secret is stored — that is a normal state, not an error. */
  get(key: string): Promise<Result<string | null>>;
  set(key: string, value: string): Promise<Result<void>>;
  delete(key: string): Promise<Result<void>>;
};

/**
 * Namespaced JSON persistence for non-secret plugin state: a bridge's IP, a
 * recorded bridge ID, a device nickname.
 *
 * `get` is **unvalidated**. The host cannot know a plugin's schema, so `T` is
 * an assertion by the caller and stored data may predate the current version of
 * the plugin. Narrow it before trusting it; treat anything unexpected as absent
 * rather than throwing.
 */
export type StoreCapability = {
  get<T extends JsonValue>(key: string): Promise<Result<T | null>>;
  set(key: string, value: JsonValue): Promise<Result<void>>;
  delete(key: string): Promise<Result<void>>;
};

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Structured logging.
 *
 * Returns `void`, not `Result`: a plugin must never branch on whether logging
 * worked, and a failed log must never fail an operation.
 *
 * `fields` reaches logs and possibly a support bundle. Never put a secret,
 * an application key, or a full device response in it.
 */
export type LogFn = (level: LogLevel, message: string, fields?: JsonObject) => void;

/**
 * Handed to `activate`. Frozen by the host; a plugin must not mutate it.
 *
 * Note this interface is intentionally exempt from the serialisability rule in
 * json.ts — it is an RPC surface made of methods, not a payload. Its method
 * *arguments and results* are what must be serialisable, and they are.
 */
export type PluginContext = {
  /** The calling plugin's own id, as the host resolved it. */
  readonly pluginId: PluginId;

  /**
   * Present only when the manifest declares the matching capability, and
   * **absent** otherwise. Check before use — `if (!ctx.store) return;` is a real
   * and supported path, not defensive noise.
   *
   * An earlier draft of this comment promised the opposite: that the host would
   * install a façade for undeclared capabilities which rejected with
   * `capability-denied`, so that ignoring these optionals produced a clear error
   * rather than a `TypeError`. Building the loader showed that to be wrong on
   * three counts — it makes the optional unfalsifiable and its documented
   * degradation path untestable, it blames the manifest for what is a bug in the
   * plugin's own code, and it cannot survive the move to Workers, where the
   * plugin side must be able to tell what it was granted. The host's call guard
   * already turns the `TypeError` into a `ContractError` naming the plugin, which
   * was the original goal with the accurate error kind.
   *
   * `capability-denied` is still real: a store or secret key that tries to leave
   * the plugin's namespace is refused, as is an HTTP request to a host outside
   * the manifest's allowlist. See `docs/knowledges/2026-08-28-host-plugin-loader.md` AD-2.
   */
  readonly http?: HttpCapability;
  readonly secrets?: SecretsCapability;
  readonly store?: StoreCapability;

  /** Always available. */
  readonly log: LogFn;
};

/** Convenience alias for the error type plugins will see most often. */
export type { PluginError };
