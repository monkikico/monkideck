/**
 * The one file in `packages/host` allowed to import `@tauri-apps/api`.
 *
 * Everything else in the host — the loader, the registry, the boundary walk,
 * the context builder — is shell-agnostic and testable in a bare Node process.
 * That property is worth the same effort on this side as `core/` staying free of
 * a `tauri` dependency is worth on the Rust side, and for the same reason: the
 * moment the shell leaks into the logic, the logic can only be tested by
 * launching a desktop app. So the import is confined here, and enforced in two
 * places — an ESLint exception scoped to this exact path, and a structural test
 * that reads every source file in the repo
 * (`packages/host/src/__tests__/imports.test.ts`).
 *
 * # Tokens, not plugin ids
 *
 * No IPC command takes a plugin id. `grantCapabilities` exchanges each validated
 * manifest for an opaque capability token, and every later call is addressed by
 * that token alone. The `pluginId` argument the `CapabilityBackends` interface
 * passes in is used only to *look up* the token, never sent. See
 * `core/src/runtime.rs` for what the token achieves and — importantly — what it
 * does not: while plugins share the webview realm, a determined plugin can still
 * reach into this module's closure. The token removes the *casual* path (there
 * is no argument through which one plugin can name another) and is the mechanism
 * that keeps working unchanged once plugins move into Workers.
 *
 * The map lives in a closure rather than at module scope. Module scope would
 * make a second transport instance impossible, but it would also need a reset
 * hook for tests — and a reset hook is a real way to clear the token table at
 * runtime, which is worse than the problem it solves. Two instances are already
 * prevented by the thing that should prevent them: core seals after the first
 * `grantCapabilities`, so a second instance's grants are refused with
 * `capability-denied`.
 *
 * # Grant, then seal, before any plugin code runs
 *
 * `grantCapabilities` is handed to `loadPlugins`, which calls it exactly once
 * after validating every manifest and before importing a single plugin module.
 * It seals on the way out. The ordering is the entire defence: an unsealed
 * capability table plus one line of running plugin code is a plugin that can
 * grant itself `*.*.*.*`.
 */

import { invoke as tauriInvoke } from "@tauri-apps/api/core";

import type { HostStoreBackend } from "./host-store.js";

import type {
  HttpResponse,
  JsonValue,
  LogLevel,
  PluginError,
  PluginManifest,
  Result,
} from "@monkideck/plugin-api";

import type {
  CapabilityBackends,
  HttpBackend,
  LogBackend,
  SecretsBackend,
  StoreBackend,
} from "../context.js";
import { toPluginError } from "./errors.js";

/**
 * The shape of `invoke`, narrowed to what this file uses.
 *
 * Non-generic and returning `unknown` on purpose: an IPC result arrives as JSON
 * and a generic parameter would only be a claim about it. Injectable so the
 * whole of this file can be tested without a running desktop app — the same
 * seam `Runtime::with_secret_store` provides in Rust, for the same reason.
 */
export type InvokeFn = (
  command: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export type TauriTransportOptions = {
  /** Defaults to the real `invoke`. Tests pass a recording double. */
  readonly invoke?: InvokeFn;
};

export type TauriTransport = {
  readonly backends: CapabilityBackends;
  /**
   * Exchange validated manifests for capability tokens, then seal the table.
   *
   * Pass as `loadPlugins({ grantCapabilities })`. Throws if any grant fails, at
   * which point nothing has a live grant and the table is closed — so the
   * loader's "refuse everything" response is safe.
   */
  grantCapabilities(manifests: readonly PluginManifest[]): Promise<void>;
  /** Pass as `loadPlugins({ revokeCapability })`. */
  revokeCapability(pluginId: string): Promise<void>;
  /**
   * One plugin's whole store namespace, for hydrating on launch without a
   * round-trip per key.
   *
   * Host-facing, and deliberately not on `StoreCapability`: a plugin already
   * knows its own keys, so enumeration buys it nothing and would hand it a
   * cheap way to inspect state written by an older version of itself. The host
   * is the one that needs it, to restore a connection list before any driver
   * runs.
   */
  storeEntries(pluginId: string): Promise<Result<Readonly<Record<string, JsonValue>>>>;
  /**
   * The host's own namespace, where the user's connections live.
   *
   * Available only after `grantCapabilities`, which mints the host token on its
   * way past — before sealing, like every other grant. Calling earlier is a
   * `contract` error rather than a silent empty store, because "no connections"
   * and "asked too early" must not look the same to a launch path.
   */
  readonly hostStore: HostStoreBackend;
  /** Plugin ids holding a token. Diagnostics only — never the tokens. */
  readonly grantedPlugins: readonly string[];
};

/**
 * True only inside the Tauri webview.
 *
 * Checked before calling rather than relying on the rejection, because the
 * rejection is a bare `TypeError` about `__TAURI_INTERNALS__` being undefined —
 * which reads as a bug in this file rather than as "you are running `pnpm dev`
 * in a normal browser".
 */
export function isTauriAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const NOT_UNDER_TAURI =
  "not running under Tauri, so there is no IPC bridge — this build of the host " +
  "needs the desktop shell (pnpm tauri dev)";

function contractError(message: string): PluginError {
  return { kind: "contract", message, retryable: false };
}

export function createTauriTransport(
  options: TauriTransportOptions = {},
): TauriTransport {
  const injected = options.invoke;
  const invoke: InvokeFn = injected ?? ((command, args) => tauriInvoke(command, args));

  /** Plugin id -> capability token. Never exposed, never logged. */
  const tokens = new Map<string, string>();
  /** The host's own token. Same treatment: closure-held, never logged. */
  let hostToken: string | undefined;
  let granted = false;

  /* ---------------------------------------------------------------------- */
  /* Calling                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * One IPC call, as a `Result`.
   *
   * The cast on the resolved value is deliberate and is the one place this file
   * trusts its counterparty. `monkideck-core` is not a plugin: it is the same
   * codebase, its wire shapes are pinned by
   * `core/tests/fixtures/error-taxonomy.json` and by camelCase serde on
   * `HttpRequest`/`HttpResponse`, and a mismatch is caught by
   * `__tests__/command-contract.test.ts` rather than by re-validating every
   * response at runtime. The exception is `acl_grant`, whose result is checked
   * below — a non-string token would poison every later call silently.
   */
  async function call<T>(
    command: string,
    args: Record<string, unknown>,
  ): Promise<Result<T>> {
    if (!injected && !isTauriAvailable()) {
      return { ok: false, error: contractError(`${command}: ${NOT_UNDER_TAURI}`) };
    }
    try {
      return { ok: true, value: (await invoke(command, args)) as T };
    } catch (cause) {
      return { ok: false, error: toPluginError(cause, command) };
    }
  }

  /** As `call`, but for the host's own use, where a failure is exceptional. */
  async function callOrThrow(
    command: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!injected && !isTauriAvailable()) {
      throw new Error(`${command}: ${NOT_UNDER_TAURI}`);
    }
    return invoke(command, args);
  }

  function tokenFor(pluginId: string, what: string): Result<string> {
    const token = tokens.get(pluginId);
    if (token === undefined) {
      // Never fall back to another plugin's token. A missing token means the
      // plugin is running without a grant, which is a host bug, not a denial.
      return {
        ok: false,
        error: contractError(
          `${pluginId} called ${what} without a capability token — it was not granted before activation`,
        ),
      };
    }
    return { ok: true, value: token };
  }

  function hostTokenFor(what: string): Result<string> {
    if (hostToken === undefined) {
      return {
        ok: false,
        error: contractError(
          `${what} was called before grantCapabilities, so the host holds no capability token yet`,
        ),
      };
    }
    return { ok: true, value: hostToken };
  }

  /* ---------------------------------------------------------------------- */
  /* Backends                                                              */
  /* ---------------------------------------------------------------------- */

  const http: HttpBackend = async (pluginId, request) => {
    const token = tokenFor(pluginId, "http.request");
    if (!token.ok) return token;
    // `request` crosses unchanged: the TS `HttpRequest` and Rust's are the same
    // shape, because Rust's carries `#[serde(rename_all = "camelCase")]`. There
    // is deliberately no mapping layer here to drift.
    return call<HttpResponse>("http_request", { token: token.value, request });
  };

  const secrets: SecretsBackend = {
    get: async (pluginId, key) => {
      const token = tokenFor(pluginId, "secrets.get");
      if (!token.ok) return token;
      return call<string | null>("secret_get", { token: token.value, key });
    },
    set: async (pluginId, key, value) => {
      const token = tokenFor(pluginId, "secrets.set");
      if (!token.ok) return token;
      return call<void>("secret_set", { token: token.value, key, value });
    },
    delete: async (pluginId, key) => {
      const token = tokenFor(pluginId, "secrets.delete");
      if (!token.ok) return token;
      return call<void>("secret_delete", { token: token.value, key });
    },
  };

  const store: StoreBackend = {
    get: async (pluginId, key) => {
      const token = tokenFor(pluginId, "store.get");
      if (!token.ok) return token;
      return call<JsonValue | null>("store_get", { token: token.value, key });
    },
    set: async (pluginId, key, value) => {
      const token = tokenFor(pluginId, "store.set");
      if (!token.ok) return token;
      return call<void>("store_set", { token: token.value, key, value });
    },
    delete: async (pluginId, key) => {
      const token = tokenFor(pluginId, "store.delete");
      if (!token.ok) return token;
      return call<void>("store_delete", { token: token.value, key });
    },
  };

  /**
   * v0 logs to the webview console.
   *
   * There is no `log` command in core, so this does not cross IPC. That is a
   * gap, not a design: a log line that only exists in devtools is unavailable
   * to a support bundle, and phase 1 wants one. Recorded in the task-8
   * knowledges entry rather than solved here, because a log sink needs a
   * decision about on-disk retention that v0 has no reason to make yet.
   */
  const log: LogBackend = (pluginId, level, message, fields) => {
    const line = `[${pluginId}] ${message}`;
    const method: Record<LogLevel, (...args: unknown[]) => void> = {
      debug: console.debug,
      info: console.info,
      warn: console.warn,
      error: console.error,
    };
    if (fields === undefined) method[level](line);
    else method[level](line, fields);
  };

  /* ---------------------------------------------------------------------- */
  /* Granting and sealing                                                  */
  /* ---------------------------------------------------------------------- */

  async function revokeQuietly(pluginId: string): Promise<void> {
    try {
      await callOrThrow("acl_revoke", { pluginId });
    } catch (cause) {
      // Already unwinding; the caller's error is the news. Silence here would
      // hide a grant with no owner, so it is reported and not thrown.
      console.error(`acl_revoke(${pluginId}) failed while rolling back:`, cause);
    }
  }

  async function sealQuietly(): Promise<void> {
    try {
      await callOrThrow("acl_seal", {});
    } catch (cause) {
      console.error("acl_seal failed; the capability table is still open:", cause);
    }
  }

  async function grantCapabilities(
    manifests: readonly PluginManifest[],
  ): Promise<void> {
    if (granted) {
      throw new Error(
        "grantCapabilities was called twice; the capability table is granted once per process",
      );
    }
    granted = true;

    try {
      // The host's own token first, so it exists before any plugin grant can
      // fail and trigger a rollback — and, like every grant, before the seal.
      const minted = await callOrThrow("acl_grant_host", {});
      if (typeof minted !== "string" || minted.length === 0) {
        throw new Error(
          `acl_grant_host returned ${typeof minted}, expected a token string`,
        );
      }
      hostToken = minted;

      for (const manifest of manifests) {
        // A plugin with no `http` capability still needs an identity, because
        // secrets and store are addressed by token too. Core treats an empty
        // rule list as "no HTTP" and mints the token anyway.
        const rules = manifest.capabilities.http?.hosts ?? [];
        const token = await callOrThrow("acl_grant", {
          pluginId: manifest.id,
          rules,
        });
        if (typeof token !== "string" || token.length === 0) {
          throw new Error(
            `acl_grant for ${manifest.id} returned ${typeof token}, expected a token string`,
          );
        }
        tokens.set(manifest.id, token);
      }
    } catch (cause) {
      // Nothing may keep a live grant when the load is abandoned: the loader
      // refuses every plugin if this throws, so a surviving token would be a
      // grant with no owner. Then close the table regardless — best-effort,
      // because the error being thrown is the more useful one, but never
      // skipped, since an open table plus any later script is a self-grant.
      for (const pluginId of [...tokens.keys()]) await revokeQuietly(pluginId);
      tokens.clear();
      // The host token goes with them. It cannot be revoked in core — there is
      // nothing to revoke it against — but forgetting it here means the host
      // store is unreachable, which is the correct state when every grant has
      // just been rolled back.
      hostToken = undefined;
      await sealQuietly();
      throw cause;
    }

    // On the success path a failed seal is fatal, not best-effort. Throwing here
    // makes the loader refuse every plugin, which is the only safe response to
    // "the table could not be closed and plugin code is about to run".
    await callOrThrow("acl_seal", {});
  }

  async function revokeCapability(pluginId: string): Promise<void> {
    tokens.delete(pluginId);
    await callOrThrow("acl_revoke", { pluginId });
  }

  async function storeEntries(
    pluginId: string,
  ): Promise<Result<Readonly<Record<string, JsonValue>>>> {
    const token = tokenFor(pluginId, "storeEntries");
    if (!token.ok) return token;
    return call<Readonly<Record<string, JsonValue>>>("store_entries", {
      token: token.value,
    });
  }

  const hostStore: HostStoreBackend = {
    get: async (key) => {
      const token = hostTokenFor("hostStore.get");
      if (!token.ok) return token;
      return call<JsonValue | null>("host_store_get", { token: token.value, key });
    },
    set: async (key, value) => {
      const token = hostTokenFor("hostStore.set");
      if (!token.ok) return token;
      return call<void>("host_store_set", { token: token.value, key, value });
    },
    delete: async (key) => {
      const token = hostTokenFor("hostStore.delete");
      if (!token.ok) return token;
      return call<void>("host_store_delete", { token: token.value, key });
    },
    entries: async () => {
      const token = hostTokenFor("hostStore.entries");
      if (!token.ok) return token;
      return call<Readonly<Record<string, JsonValue>>>("host_store_entries", {
        token: token.value,
      });
    },
  };

  return {
    backends: { http, secrets, store, log } satisfies CapabilityBackends,
    grantCapabilities,
    revokeCapability,
    storeEntries,
    hostStore,
    get grantedPlugins() {
      return [...tokens.keys()].sort();
    },
  };
}
