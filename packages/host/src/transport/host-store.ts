/**
 * The host's own namespace — the one store that belongs to no plugin.
 *
 * This is where the connections a user registered live, so that closing the app
 * does not mean pairing a Hue bridge again. `core/src/transport/store.rs` puts
 * it at `{root}/host.json`, a **sibling of** the `plugins/` directory: every
 * plugin file is `plugins/{id}.json`, so nothing a plugin can name resolves
 * here. The separation is structural, not a reserved-name list.
 *
 * # Why this is not a `PluginContext` capability
 *
 * It is deliberately not on `ctx`, in any form. A plugin that could read the
 * connection list would learn about every *other* plugin's devices; one that
 * could write it could delete them. Neither is anything a driver needs — a
 * driver is told which connection to open, it does not decide which exist.
 *
 * The same reasoning already applies to `storeEntries`, which is host-facing for
 * the narrower reason that a plugin gains nothing from enumerating its own keys.
 *
 * # It is guarded by its own capability token
 *
 * The commands behind this take the **host's** token, minted once before the
 * capability table is sealed. Without that, a plugin could call
 * `host_store_set` over IPC directly — everything shares one webview realm in
 * v0 — and rewrite the user's connections. The token is exactly as strong as a
 * plugin's, which is to say defence in depth rather than a boundary while the
 * realm is shared; see `core/src/runtime.rs`.
 */

import type { JsonValue, Result } from "@monkideck/plugin-api";

export type HostStoreBackend = {
  /** `Ok(null)` when nothing is stored — the normal first-run state. */
  get(key: string): Promise<Result<JsonValue | null>>;
  set(key: string, value: JsonValue): Promise<Result<void>>;
  delete(key: string): Promise<Result<void>>;
  /** The whole namespace, so a launch reads its connections in one call. */
  entries(): Promise<Result<Readonly<Record<string, JsonValue>>>>;
};
