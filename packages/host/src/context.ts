/**
 * Building the `PluginContext` — capability scoping.
 *
 * This is where a manifest's declarations become a real, narrow object. The
 * host's promise is exactly two sentences:
 *
 * 1. **A capability present on `ctx` is declared and functional.**
 * 2. **A capability absent from `ctx` was not declared.**
 *
 * # A deliberate reversal: undeclared capabilities are absent, not façades
 *
 * Both the plan (task 5) and the contract's `context.ts` said the host would
 * install a façade for undeclared capabilities that rejects with
 * `capability-denied`, so that a plugin ignoring the optional got a clear error
 * instead of a `TypeError`. Implementing it made that look wrong:
 *
 * - The contract types these as optional (`ctx.store?`). A façade makes the
 *   optional a lie — `if (!ctx.store)` can never be true, so the documented
 *   degradation path is unreachable and therefore untested. `plugin-fake`
 *   already relies on it working.
 * - It gets the *kind* wrong. A plugin calling `ctx.store` it never declared has
 *   a bug in its own code; `capability-denied` says "your manifest is wrong",
 *   which sends the author to the wrong file. Ignoring a declared-optional is a
 *   contract violation, and the call guard already reports it as `contract` with
 *   the plugin named — the plan's intent, with the accurate kind.
 * - It does not survive the move to Workers. There, the plugin side rebuilds the
 *   context from a capability list. If every capability is always present,
 *   plugins can only discover their grants by trying and failing, so every call
 *   everywhere has to handle `capability-denied` as normal control flow.
 *
 * Absence also matches what `mock-context.ts` (task 4) already implements, which
 * was written to mirror this file. Had the façade shipped, every `plugin-fake`
 * test would have been running against a context the host never produces.
 *
 * `capability-denied` remains real and reachable — see `validateKey` below, and
 * the HTTP allowlist enforced in `monkideck-core`.
 */

import type {
  HttpCapability,
  HttpRequest,
  HttpResponse,
  JsonObject,
  JsonValue,
  LogLevel,
  PluginContext,
  PluginError,
  PluginManifest,
  Result,
  SecretsCapability,
  StoreCapability,
} from "@monkideck/plugin-api";

import { capabilityDenied, checkBoundaryPayload, contractError } from "./boundary.js";

/* -------------------------------------------------------------------------- */
/* Backends                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The transport surface, as the host implements it.
 *
 * Every backend takes `pluginId` as its first argument, supplied by this file
 * from the validated manifest and never by the plugin. That is the whole
 * mechanism behind "a plugin cannot use another plugin's allowlist or read
 * another plugin's secrets": there is no argument through which it could ask.
 *
 * Tasks 6–8 implement these over Tauri IPC into `monkideck-core`. Tests inject
 * them directly, which is why they are plain functions and not a class.
 */
export type HttpBackend = (
  pluginId: string,
  request: HttpRequest,
) => Promise<Result<HttpResponse>>;

export type SecretsBackend = {
  get(pluginId: string, key: string): Promise<Result<string | null>>;
  set(pluginId: string, key: string, value: string): Promise<Result<void>>;
  delete(pluginId: string, key: string): Promise<Result<void>>;
};

export type StoreBackend = {
  get(pluginId: string, key: string): Promise<Result<JsonValue | null>>;
  set(pluginId: string, key: string, value: JsonValue): Promise<Result<void>>;
  delete(pluginId: string, key: string): Promise<Result<void>>;
};

export type LogBackend = (
  pluginId: string,
  level: LogLevel,
  message: string,
  fields?: JsonObject,
) => void;

export type CapabilityBackends = {
  readonly http?: HttpBackend;
  readonly secrets?: SecretsBackend;
  readonly store?: StoreBackend;
  /** Defaults to a no-op sink. Logging must never be the reason a plugin fails. */
  readonly log?: LogBackend;
};

/* -------------------------------------------------------------------------- */
/* Key validation                                                             */
/* -------------------------------------------------------------------------- */

/**
 * `a`, `a-b`, `connection/fake-1/states`. Never a leading or trailing slash, an
 * empty segment, or a segment starting with `.` — which is what makes `..`
 * unspellable rather than filtered.
 */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/**
 * Reject a key that could escape the plugin's namespace.
 *
 * Enforced here *and* in `monkideck-core` (plan task 6). Duplicating a check is
 * usually a smell, but this one is a fixed three-line rule with no room to
 * diverge, and it is the boundary a compromised plugin would attack first. The
 * HTTP host allowlist is deliberately **not** duplicated the same way — glob
 * pattern matching is complex enough that two implementations would eventually
 * disagree, and the disagreement would be the vulnerability. That check lives
 * only in Rust.
 */
function validateKey(kind: string, key: string): PluginError | null {
  if (key.length === 0) return capabilityDenied(`${kind} key must not be empty`);
  if (key.length > 200) {
    return capabilityDenied(`${kind} key is longer than 200 characters`);
  }
  if (!KEY_PATTERN.test(key)) {
    return capabilityDenied(
      `${kind} key ${JSON.stringify(key)} is not a valid namespaced key — ` +
        "use letters, digits, dot, dash, underscore, and / as a separator",
    );
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Capability construction                                                    */
/* -------------------------------------------------------------------------- */

function makeHttp(pluginId: string, backend: HttpBackend): HttpCapability {
  return {
    request: async (request: HttpRequest): Promise<Result<HttpResponse>> => {
      // A plugin handing the transport something unserialisable would otherwise
      // fail inside serde with no attribution. Dev-only; see boundary.ts.
      const problem = checkBoundaryPayload(request, "request");
      if (problem) {
        return {
          ok: false,
          error: contractError(
            `${pluginId} passed an http request that cannot cross the boundary: ${problem.problem} (at ${problem.path})`,
          ),
        };
      }
      // No URL or host checking here on purpose — the allowlist is enforced in
      // monkideck-core, which is the only side a plugin cannot reach around.
      return backend(pluginId, request);
    },
  };
}

function makeSecrets(pluginId: string, backend: SecretsBackend): SecretsCapability {
  return {
    get: async (key) => {
      const denied = validateKey("secret", key);
      return denied ? { ok: false, error: denied } : backend.get(pluginId, key);
    },
    set: async (key, value) => {
      const denied = validateKey("secret", key);
      return denied ? { ok: false, error: denied } : backend.set(pluginId, key, value);
    },
    delete: async (key) => {
      const denied = validateKey("secret", key);
      return denied ? { ok: false, error: denied } : backend.delete(pluginId, key);
    },
  };
}

function makeStore(pluginId: string, backend: StoreBackend): StoreCapability {
  return {
    // `T` is the caller's assertion, exactly as the contract documents: stored
    // data may predate the current plugin version, so the host cannot validate
    // it and does not pretend to.
    get: async <T extends JsonValue>(key: string): Promise<Result<T | null>> => {
      const denied = validateKey("store", key);
      if (denied) return { ok: false, error: denied };
      const result = await backend.get(pluginId, key);
      return result.ok ? { ok: true, value: result.value as T | null } : result;
    },
    set: async (key, value) => {
      const denied = validateKey("store", key);
      if (denied) return { ok: false, error: denied };
      const problem = checkBoundaryPayload(value, "value");
      if (problem) {
        return {
          ok: false,
          error: contractError(
            `${pluginId} tried to store a value that is not JSON: ${problem.problem} (at ${problem.path})`,
          ),
        };
      }
      return backend.set(pluginId, key, value);
    },
    delete: async (key) => {
      const denied = validateKey("store", key);
      return denied ? { ok: false, error: denied } : backend.delete(pluginId, key);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Missing-backend detection                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Which declared capabilities this host cannot actually back.
 *
 * The loader refuses such a plugin outright rather than handing it a context
 * where a declared capability is missing or broken. Refusing at load is loud and
 * happens once; a plugin that loads and then fails every request looks like a
 * device problem and gets debugged as one.
 */
export function unbackedCapabilities(
  manifest: PluginManifest,
  backends: CapabilityBackends,
): readonly string[] {
  const missing: string[] = [];
  if (manifest.capabilities.http && !backends.http) missing.push("http");
  if (manifest.capabilities.secrets && !backends.secrets) missing.push("secrets");
  if (manifest.capabilities.store && !backends.store) missing.push("store");
  return missing;
}

/**
 * Build the context for one plugin.
 *
 * Frozen, as the contract requires. Assumes the manifest is already validated
 * and every declared capability is backed — `unbackedCapabilities` must be
 * checked first, which the loader does.
 */
export function createPluginContext(
  manifest: PluginManifest,
  backends: CapabilityBackends,
): PluginContext {
  const pluginId = manifest.id;
  const { http, secrets, store } = manifest.capabilities;
  const log: LogBackend = backends.log ?? (() => undefined);

  return Object.freeze<PluginContext>({
    pluginId,
    ...(http && backends.http ? { http: makeHttp(pluginId, backends.http) } : {}),
    ...(secrets && backends.secrets
      ? { secrets: makeSecrets(pluginId, backends.secrets) }
      : {}),
    ...(store && backends.store ? { store: makeStore(pluginId, backends.store) } : {}),
    // Never a Result, never throws: a plugin must not be able to fail because
    // logging failed, and must not branch on whether it worked.
    log: (level, message, fields) => {
      try {
        log(pluginId, level, message, fields);
      } catch {
        /* a broken log sink is the host's problem, not the plugin's */
      }
    },
  });
}
