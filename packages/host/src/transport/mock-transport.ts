/**
 * An in-memory stand-in for `monkideck-core`, for driver tests.
 *
 * # How this differs from `plugin-fake`'s `mock-context.ts`
 *
 * That file hand-builds a whole `PluginContext`, and exists to prove the
 * contract is implementable by hand. This one implements `CapabilityBackends`
 * instead, one layer lower, so `context()` below can run the **real**
 * `createPluginContext`. A driver tested through this mock therefore goes
 * through the host's actual key validation, actual namespacing and actual
 * boundary checks, and only the last hop — the IPC call into Rust — is faked.
 * That is the layer worth faking: it is the only one that needs a running
 * desktop app.
 *
 * # What this mock deliberately does not do
 *
 * It does **not** enforce the manifest's host allowlist, the request timeout
 * ceiling, the 4 MiB body cap, or the forbidden-header list. Those all live in
 * `monkideck-core` — see `core/src/acl.rs` and `core/src/transport/http.rs` —
 * and are covered by `core/tests/acl.rs` and `core/tests/http_policy.rs`.
 *
 * Reimplementing them here would be the same mistake `context.ts` already
 * refuses to make with the allowlist: a second copy of a policy is a second
 * chance to disagree with the first, and a test asserting a rule through a copy
 * of that rule proves nothing about the code that ships. The consequence is
 * worth stating plainly, because it is a real gap: **a driver that sets a
 * forbidden header, or asks for a 60-second timeout, will pass its tests here
 * and be refused in production.** Injecting a `capability-denied` error via a
 * fixture is how you test the driver's handling of those refusals.
 *
 * # Fixtures are keyed by method and canonicalised URL
 *
 * The URL goes through `new URL()`, so a fixture written with an added default
 * port or a differently-cased host still matches. That mirrors what core does
 * before matching, and removes the most common cause of a fixture mysteriously
 * not matching.
 *
 * Several fixtures may share a key. Successive calls consume them in order and
 * the last one repeats, so a single fixture answers every call — the usual
 * case — while a list scripts a sequence, which is how you test "the light was
 * off, then on".
 *
 * # An unrecorded request fails rather than throwing
 *
 * It returns `Err` with kind `contract` naming the key, and is recorded in
 * `unmatched`. Throwing would propagate into the driver and be reported by
 * `guardDriver` as the *driver's* contract violation, which blames the wrong
 * file. Returning an error also exercises the driver's error path, which is
 * usually informative.
 *
 * The risk in that choice is a test that passes green because the driver
 * swallowed an unmatched request. **Assert `mock.unmatched` is empty** in any
 * suite where that matters; `unusedFixtures` catches the opposite mistake.
 */

import type {
  HttpMethod,
  HttpRequest,
  HttpResponse,
  JsonObject,
  JsonValue,
  LogLevel,
  PluginContext,
  PluginError,
  PluginManifest,
  Result,
} from "@monkideck/plugin-api";

import type { HostStoreBackend } from "./host-store.js";
import {
  createPluginContext,
  type CapabilityBackends,
  type HttpBackend,
  type LogBackend,
  type SecretsBackend,
  type StoreBackend,
} from "../context.js";

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * One recorded exchange.
 *
 * Set `error` for a failure, or leave it out and set the response fields. Both
 * at once is rejected at construction — a fixture that says two things is a
 * mistake, and finding it when the test runs is much worse than finding it now.
 */
export type MockHttpFixture = {
  readonly method: HttpMethod;
  readonly url: string;
  /** Defaults to 200. */
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Defaults to the empty string. */
  readonly body?: string;
  /** When present, the request fails with this instead of replying. */
  readonly error?: PluginError;
};

export type MockTransportOptions = {
  readonly http?: readonly MockHttpFixture[];
  /** Every `ctx.secrets` call fails with this — an unavailable keychain. */
  readonly secretsError?: PluginError;
  /** Every `ctx.store` call fails with this — an unreadable state file. */
  readonly storeError?: PluginError;
};

/* -------------------------------------------------------------------------- */
/* Records                                                                    */
/* -------------------------------------------------------------------------- */

export type RecordedRequest = {
  readonly pluginId: string;
  readonly request: HttpRequest;
  /** The `METHOD url` the request was looked up under. */
  readonly key: string;
  readonly matched: boolean;
};

export type MockLogLine = {
  readonly pluginId: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly fields?: JsonObject;
};

export type MockTransport = {
  /** Hand these to `loadPlugins({ backends })`, or to `context()` below. */
  readonly backends: CapabilityBackends;
  /**
   * Build a real `PluginContext` for a manifest — the same call the loader
   * makes, so a driver cannot tell this apart from production.
   */
  context(manifest: PluginManifest): PluginContext;
  /** Pre-load a secret, namespaced exactly as the real host would. */
  seedSecret(pluginId: string, key: string, value: string): void;
  seedStore(pluginId: string, key: string, value: JsonValue): void;
  /**
   * One plugin's whole store namespace — the host-facing hydration call, kept
   * here so `TauriTransport` and this remain swappable for host code as well as
   * for drivers.
   */
  storeEntries(pluginId: string): Promise<Result<Readonly<Record<string, JsonValue>>>>;
  /**
   * The host's own namespace — the connections the user registered.
   *
   * Unlike the Tauri transport there is no token to mint: the point of a token
   * is to stop a *plugin* reaching this, and a plugin cannot reach into a test's
   * local variable either. Seeding and inspection go through `hostData`.
   */
  readonly hostStore: HostStoreBackend;
  /** The backing map, so a test can assert what was written rather than infer it. */
  readonly hostData: ReadonlyMap<string, JsonValue>;

  /** Every HTTP request, in order, matched or not. */
  readonly requests: readonly RecordedRequest[];
  /** Keys that were requested with no fixture recorded. Should be empty. */
  readonly unmatched: readonly string[];
  /** Keys that were recorded but never requested. Usually a stale fixture. */
  readonly unusedFixtures: readonly string[];
  /**
   * Namespaced backing stores, so a test can prove one plugin cannot read
   * another's rather than assuming it.
   */
  readonly secretsData: ReadonlyMap<string, string>;
  readonly storeData: ReadonlyMap<string, JsonValue>;
  readonly logs: readonly MockLogLine[];
};

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

function canonicalUrl(url: string): string {
  return new URL(url).toString();
}

function keyOf(method: string, url: string): string {
  let canonical: string;
  try {
    canonical = canonicalUrl(url);
  } catch {
    // A driver built a URL that is not a URL. Core would refuse it with
    // `contract`; here it simply cannot match a fixture, and `unmatched` names
    // the raw string so the cause is visible.
    canonical = url;
  }
  return `${method.toUpperCase()} ${canonical}`;
}

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (error: PluginError): Result<never> => ({ ok: false, error });

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

type FixtureGroup = { readonly fixtures: MockHttpFixture[]; used: number };

function groupFixtures(
  fixtures: readonly MockHttpFixture[],
): ReadonlyMap<string, FixtureGroup> {
  const groups = new Map<string, FixtureGroup>();
  for (const fixture of fixtures) {
    if (
      fixture.error !== undefined &&
      (fixture.status !== undefined ||
        fixture.body !== undefined ||
        fixture.headers !== undefined)
    ) {
      throw new Error(
        `mock fixture for ${fixture.method} ${fixture.url} sets both an error and a response; pick one`,
      );
    }

    let canonical: string;
    try {
      canonical = canonicalUrl(fixture.url);
    } catch {
      // Thrown, not tolerated: a mistyped fixture URL would otherwise sit there
      // never matching, and the failure would surface as "the driver made an
      // unrecorded request" — pointing at the wrong file.
      throw new Error(
        `mock fixture url ${JSON.stringify(fixture.url)} is not an absolute URL`,
      );
    }

    const key = `${fixture.method.toUpperCase()} ${canonical}`;
    const group = groups.get(key) ?? { fixtures: [], used: 0 };
    group.fixtures.push(fixture);
    groups.set(key, group);
  }
  return groups;
}

export function createMockTransport(options: MockTransportOptions = {}): MockTransport {
  const groups = groupFixtures(options.http ?? []);
  const requests: RecordedRequest[] = [];
  const unmatched: string[] = [];
  const secretsData = new Map<string, string>();
  const storeData = new Map<string, JsonValue>();
  const hostData = new Map<string, JsonValue>();
  const logs: MockLogLine[] = [];

  const ns = (pluginId: string, key: string) => `${pluginId}::${key}`;

  const http: HttpBackend = async (pluginId, request) => {
    const key = keyOf(request.method, request.url);
    const group = groups.get(key);

    if (!group) {
      requests.push({ pluginId, request, key, matched: false });
      unmatched.push(key);
      const known = [...groups.keys()].sort();
      return err({
        kind: "contract",
        message:
          `no mock fixture for ${key} — recorded fixtures are ` +
          (known.length === 0 ? "(none)" : known.map((one) => `\n  ${one}`).join("")),
        retryable: false,
      });
    }

    requests.push({ pluginId, request, key, matched: true });
    // The last fixture repeats, so one fixture answers every call.
    const index = Math.min(group.used, group.fixtures.length - 1);
    group.used += 1;
    const fixture = group.fixtures[index] as MockHttpFixture;

    if (fixture.error !== undefined) return err(fixture.error);

    const response: HttpResponse = {
      status: fixture.status ?? 200,
      headers: fixture.headers ?? {},
      body: fixture.body ?? "",
    };
    return ok(response);
  };

  const secrets: SecretsBackend = {
    get: async (pluginId, key) =>
      options.secretsError
        ? err(options.secretsError)
        : ok(secretsData.get(ns(pluginId, key)) ?? null),
    set: async (pluginId, key, value) => {
      if (options.secretsError) return err(options.secretsError);
      // Windows Credential Manager caps a blob at 2560 UTF-16 bytes, and core
      // enforces that on every platform so a secret cannot be written on Linux
      // and then fail to load on Windows. Mirrored here — unlike the allowlist,
      // this is one number with no room to diverge, and a driver storing an
      // over-long secret would otherwise pass its tests and fail on a user's
      // machine. Kept identical to `core/src/transport/secrets.rs`.
      if (value.length * 2 > 2560) {
        return err({
          kind: "contract",
          message: `secret ${JSON.stringify(key)} is larger than the 2560-byte keychain limit`,
          retryable: false,
        });
      }
      secretsData.set(ns(pluginId, key), value);
      return ok(undefined);
    },
    delete: async (pluginId, key) => {
      if (options.secretsError) return err(options.secretsError);
      secretsData.delete(ns(pluginId, key));
      return ok(undefined);
    },
  };

  const store: StoreBackend = {
    get: async (pluginId, key) =>
      options.storeError
        ? err(options.storeError)
        : ok(storeData.get(ns(pluginId, key)) ?? null),
    set: async (pluginId, key, value) => {
      if (options.storeError) return err(options.storeError);
      storeData.set(ns(pluginId, key), value);
      return ok(undefined);
    },
    delete: async (pluginId, key) => {
      if (options.storeError) return err(options.storeError);
      storeData.delete(ns(pluginId, key));
      return ok(undefined);
    },
  };

  const log: LogBackend = (pluginId, level, message, fields) => {
    logs.push({
      pluginId,
      level,
      message,
      ...(fields === undefined ? {} : { fields }),
    });
  };

  const backends: CapabilityBackends = { http, secrets, store, log };

  const hostStore: HostStoreBackend = {
    get: async (key) =>
      options.storeError ? err(options.storeError) : ok(hostData.get(key) ?? null),
    set: async (key, value) => {
      if (options.storeError) return err(options.storeError);
      hostData.set(key, value);
      return ok(undefined);
    },
    delete: async (key) => {
      if (options.storeError) return err(options.storeError);
      hostData.delete(key);
      return ok(undefined);
    },
    entries: async () => {
      if (options.storeError) return err(options.storeError);
      return ok(Object.fromEntries(hostData));
    },
  };

  return {
    backends,
    hostStore,
    hostData,
    // The real thing, not a hand-built imitation: this is the same function the
    // loader calls, so key validation and capability scoping are under test too.
    context: (manifest) => createPluginContext(manifest, backends),
    seedSecret: (pluginId, key, value) => secretsData.set(ns(pluginId, key), value),
    seedStore: (pluginId, key, value) => storeData.set(ns(pluginId, key), value),
    storeEntries: async (pluginId) => {
      if (options.storeError) return err(options.storeError);
      const prefix = `${pluginId}::`;
      const entries: Record<string, JsonValue> = {};
      for (const [key, value] of storeData) {
        // Prefix-scoped, so this cannot enumerate another plugin's namespace —
        // the same property core gets from the token.
        if (key.startsWith(prefix)) entries[key.slice(prefix.length)] = value;
      }
      return ok(entries);
    },
    requests,
    unmatched,
    get unusedFixtures() {
      return [...groups.entries()]
        .filter(([, group]) => group.used === 0)
        .map(([key]) => key)
        .sort();
    },
    secretsData,
    storeData,
    logs,
  };
}
