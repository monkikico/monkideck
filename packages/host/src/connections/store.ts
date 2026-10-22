/**
 * Reading and writing the user's connection list.
 *
 * Sits on `HostStoreBackend`, so it works identically against the real Tauri
 * transport and against the mock — which is what lets every test below run with
 * no desktop app and no filesystem.
 *
 * # Where a secret goes at registration
 *
 * `ConfigForm` hands back `{ values, secrets }`. `values` becomes the record.
 * `secrets` must not, so it goes to the OS keychain instead, through the host's
 * `SecretsBackend` — the same one that builds `ctx.secrets`, addressed by plugin
 * id.
 *
 * **A secret field's `key` is the keychain key, in the plugin's own namespace.**
 * A field declared as `{ kind: "secret", key: "token" }` is readable by that
 * plugin as `ctx.secrets.get("token")` and by nobody else. That convention is
 * the only thing joining the two halves, so it is written here rather than left
 * to be inferred.
 *
 * No shipped plugin declares a secret field today — Hue's application key is
 * *issued* by pairing rather than typed, and Elgato has no credential. So this
 * path is exercised only by its tests, and is the most likely part of this file
 * to be wrong when something finally needs it.
 *
 * # Writes are whole-list
 *
 * Add and remove rewrite the entire array under one key. The list is a handful
 * of small records, `core` replaces the file atomically, and per-record keys
 * would trade that atomicity for a partial-write failure mode nobody wants —
 * a crash between two keys leaving a connection half-registered.
 */

import type { JsonValue, PluginError, Result } from "@monkideck/plugin-api";

import type { SecretsBackend } from "../context.js";
import type { HostStoreBackend } from "../transport/host-store.js";
import {
  CONNECTIONS_KEY,
  parseConnections,
  toFile,
  type ParsedConnections,
  type StoredConnection,
} from "./schema.js";

function storeError(message: string): PluginError {
  // `transport` rather than `contract`: a store that cannot be read is an
  // environment problem — a locked file, a full disk — not a caller's mistake.
  return { kind: "transport", message, retryable: false };
}

function contractError(message: string): PluginError {
  return { kind: "contract", message, retryable: false };
}

export type NewConnection = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly label: string;
  /** From `SplitValues.values`. Opaque to the host. */
  readonly config: Readonly<Record<string, JsonValue>>;
  /**
   * From `SplitValues.secrets`. Written to the keychain and **never** to the
   * record. Requires a `secrets` backend; supplying secrets without one is a
   * `contract` error rather than a silent drop.
   */
  readonly secrets?: Readonly<Record<string, string>>;
};

export type ConnectionsStore = {
  /** Every stored connection, plus anything that could not be read. */
  load(): Promise<Result<ParsedConnections>>;
  add(input: NewConnection): Promise<Result<StoredConnection>>;
  remove(id: string): Promise<Result<void>>;
  rename(id: string, label: string): Promise<Result<void>>;
};

export type ConnectionsStoreOptions = {
  /** Needed only to register a connection whose schema has a secret field. */
  readonly secrets?: SecretsBackend;
  /** Injectable so tests get stable ids. Defaults to `crypto.randomUUID`. */
  readonly mintId?: () => string;
};

export function createConnectionsStore(
  backend: HostStoreBackend,
  options: ConnectionsStoreOptions = {},
): ConnectionsStore {
  const mintId = options.mintId ?? (() => crypto.randomUUID());

  async function read(): Promise<Result<ParsedConnections>> {
    const stored = await backend.get(CONNECTIONS_KEY);
    if (!stored.ok) return stored;

    const parsed = parseConnections(stored.value);
    if (!parsed.ok) return { ok: false, error: storeError(parsed.reason) };
    return { ok: true, value: parsed.value };
  }

  async function write(
    connections: readonly StoredConnection[],
  ): Promise<Result<void>> {
    return backend.set(CONNECTIONS_KEY, toFile(connections) as unknown as JsonValue);
  }

  return {
    load: read,

    add: async (input) => {
      const secretKeys = Object.keys(input.secrets ?? {});
      if (secretKeys.length > 0 && !options.secrets) {
        // Loudly, because the alternative is a connection that registers
        // successfully and then cannot authenticate, with nothing to point at.
        return {
          ok: false,
          error: contractError(
            `${input.pluginId} supplied ${String(secretKeys.length)} secret(s) at registration but the connections store has no secrets backend`,
          ),
        };
      }

      // Read first, so a failing store is discovered before anything is written
      // and before a credential reaches the keychain.
      const existing = await read();
      if (!existing.ok) return existing;

      // Secrets before the record: a credential written with no record is
      // recoverable — the next registration overwrites it — while a record whose
      // credential failed to save is a connection that looks fine and is not.
      if (options.secrets) {
        for (const [key, value] of Object.entries(input.secrets ?? {})) {
          const written = await options.secrets.set(input.pluginId, key, value);
          if (!written.ok) return written;
        }
      }

      const connection: StoredConnection = {
        id: mintId(),
        pluginId: input.pluginId,
        driverId: input.driverId,
        label: input.label,
        config: input.config,
      };

      const saved = await write([...existing.value.connections, connection]);
      if (!saved.ok) return saved;
      return { ok: true, value: connection };
    },

    remove: async (id) => {
      const existing = await read();
      if (!existing.ok) return existing;

      const remaining = existing.value.connections.filter(
        (connection) => connection.id !== id,
      );
      if (remaining.length === existing.value.connections.length) {
        // Not an error. Removing something already gone is the state the caller
        // wanted, and a teardown path should not have to check first.
        return { ok: true, value: undefined };
      }

      // The plugin's own state and its keychain entry are deliberately left
      // alone. Whether unregistering a bridge should also throw away its
      // application key is the plugin's business — and re-pairing costs a walk
      // to the hardware, so the host does not decide it on the plugin's behalf.
      return write(remaining);
    },

    rename: async (id, label) => {
      const existing = await read();
      if (!existing.ok) return existing;

      let found = false;
      const renamed = existing.value.connections.map((connection) => {
        if (connection.id !== id) return connection;
        found = true;
        return { ...connection, label };
      });
      if (!found) {
        return {
          ok: false,
          error: contractError(`no stored connection with id ${JSON.stringify(id)}`),
        };
      }
      return write(renamed);
    },
  };
}
