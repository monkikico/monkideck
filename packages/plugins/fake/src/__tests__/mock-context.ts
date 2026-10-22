/**
 * A hand-built `PluginContext` for driver tests.
 *
 * Deliberately hand-written rather than generated or mocked with a library: the
 * point is to find out whether the contract is *implementable by hand*, since
 * `packages/host` will have to implement exactly this surface for real. Anything
 * awkward here would have been awkward there.
 *
 * Two behaviours matter beyond storing values:
 *
 * 1. **Undeclared capabilities are absent**, matching the host's promise that a
 *    capability the manifest does not grant is not reachable.
 * 2. **Namespacing is real.** Keys are prefixed per plugin, so a test can prove
 *    one plugin cannot read another's secrets rather than assuming it.
 *
 * Lives under `__tests__` on purpose. If `packages/host` needs it for task 5,
 * promote it there — a plugin package is the wrong home for shared test
 * infrastructure, and exporting it now would create an API surface nothing has
 * asked for yet.
 */

import type {
  HttpCapability,
  JsonValue,
  LogLevel,
  PluginContext,
  Result,
  SecretsCapability,
  StoreCapability,
} from "@monkideck/plugin-api";

export type LogLine = {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields?: Readonly<Record<string, unknown>>;
};

export type MockContextOptions = {
  readonly pluginId?: string;
  /** Grant `ctx.store`. Default true. */
  readonly store?: boolean;
  /** Grant `ctx.secrets`. Default true. */
  readonly secrets?: boolean;
  /**
   * Grant `ctx.http`. Default **false** — the fake plugin's manifest does not
   * declare it, so a faithful context must not provide it.
   */
  readonly http?: HttpCapability | undefined;
};

export type MockContext = {
  readonly ctx: PluginContext;
  /** Raw backing stores, namespaced exactly as the real host would. */
  readonly secretsData: Map<string, string>;
  readonly storeData: Map<string, JsonValue>;
  readonly logs: LogLine[];
};

const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export function createMockContext(options: MockContextOptions = {}): MockContext {
  const pluginId = options.pluginId ?? "fake";
  const secretsData = new Map<string, string>();
  const storeData = new Map<string, JsonValue>();
  const logs: LogLine[] = [];

  const ns = (key: string) => `${pluginId}::${key}`;

  const secrets: SecretsCapability = {
    get: async (key) => ok(secretsData.get(ns(key)) ?? null),
    set: async (key, value) => {
      // Windows Credential Manager caps a blob at 2560 bytes. The real
      // transport fails loudly rather than truncating, so the mock does too —
      // a silently truncated credential is indistinguishable from a wrong one.
      //
      // Two details corrected once `monkideck-core` existed to compare against
      // (plan task 6), because a mock that mirrors the host inaccurately is worse
      // than no mock:
      //
      // 1. The kind is `contract`, not `device`. No device is involved; the
      //    plugin exceeded a limit the contract documents.
      // 2. The budget is measured in **UTF-16** bytes, because that is how
      //    `keyring` stores a password on Windows. A UTF-8 measurement disagrees
      //    for any non-ASCII secret — and `String.prototype.length` is already a
      //    count of UTF-16 code units, so this is the simpler expression as well.
      if (value.length * 2 > 2560) {
        return {
          ok: false,
          error: {
            kind: "contract",
            message: "secret exceeds the 2560-byte OS keychain limit",
          },
        };
      }
      secretsData.set(ns(key), value);
      return ok(undefined);
    },
    delete: async (key) => {
      secretsData.delete(ns(key));
      return ok(undefined);
    },
  };

  const store: StoreCapability = {
    get: async <T extends JsonValue>(key: string): Promise<Result<T | null>> =>
      ok((storeData.get(ns(key)) as T | undefined) ?? null),
    set: async (key, value) => {
      storeData.set(ns(key), value);
      return ok(undefined);
    },
    delete: async (key) => {
      storeData.delete(ns(key));
      return ok(undefined);
    },
  };

  const ctx: PluginContext = {
    pluginId,
    log: (level, message, fields) => {
      logs.push({ level, message, ...(fields ? { fields } : {}) });
    },
    ...(options.store === false ? {} : { store }),
    ...(options.secrets === false ? {} : { secrets }),
    ...(options.http ? { http: options.http } : {}),
  };

  return { ctx, secretsData, storeData, logs };
}
