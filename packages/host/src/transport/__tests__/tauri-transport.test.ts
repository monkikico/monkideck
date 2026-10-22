/**
 * The Tauri adapter, tested without a desktop app.
 *
 * `createTauriTransport` accepts an injected `invoke`, so everything here runs
 * against a recording double — the same seam `Runtime::with_secret_store` gives
 * the Rust side. The only line that cannot be covered this way is the default
 * parameter that reaches for the real `invoke`, and that one is covered by the
 * manual smoke check in `docs/manual-smoke.md`.
 *
 * The assertions worth reading first are in "the plugin id never leaves the
 * host" and "when a grant fails". Those two are the security properties; the
 * rest is plumbing.
 */

import { describe, expect, it, vi } from "vitest";

import type { PluginContext, PluginManifest } from "@monkideck/plugin-api";

import { createPluginContext } from "../../context.js";
import { createMockTransport } from "../mock-transport.js";
import {
  createTauriTransport,
  isTauriAvailable,
  type InvokeFn,
} from "../tauri-transport.js";

const LIGHTS = "http://192.168.1.5:9123/elgato/lights";

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "elgato",
    apiVersion: "0.1",
    displayName: "Elgato",
    contributes: { drivers: ["key-light"] },
    capabilities: {
      http: { hosts: [{ pattern: "192.168.*.*:9123" }] },
      secrets: true,
      store: true,
    },
    ...overrides,
  };
}

const HUE = manifest({
  id: "hue",
  displayName: "Hue",
  contributes: { drivers: ["hue-lights"] },
  capabilities: {
    http: { hosts: [{ pattern: "192.168.1.9", tls: "accept-invalid-cert" }] },
    secrets: true,
  },
});

/** A manifest with no `http`, like `plugin-fake`. It still needs a token. */
const FAKE = manifest({
  id: "fake",
  displayName: "Fake",
  contributes: { drivers: ["fake-lights"] },
  capabilities: { store: true, secrets: true },
});

type Call = { readonly command: string; readonly args: Record<string, unknown> };
type Handlers = Readonly<Record<string, (args: Record<string, unknown>) => unknown>>;

function recorder(handlers: Handlers = {}) {
  const calls: Call[] = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    const handler = handlers[command];
    if (handler) return handler(args);
    if (command === "acl_grant") return `token-${String(args.pluginId)}`;
    if (command === "acl_grant_host") return "token-host";
    return undefined;
  };
  return { calls, invoke, commands: () => calls.map((call) => call.command) };
}

/* -------------------------------------------------------------------------- */
/* Granting and sealing                                                       */
/* -------------------------------------------------------------------------- */

describe("grantCapabilities", () => {
  it("grants every manifest and then seals, in that order", async () => {
    const { calls, invoke, commands } = recorder();
    const transport = createTauriTransport({ invoke });

    await transport.grantCapabilities([manifest(), HUE]);

    // The ordering is the whole defence: sealing after the last grant and
    // before the loader imports anything means no plugin code has ever run
    // while the table was open.
    // The host's own token is minted first, so it exists before any plugin
    // grant can fail and trigger a rollback — and, like every grant, before the
    // seal.
    expect(commands()).toEqual([
      "acl_grant_host",
      "acl_grant",
      "acl_grant",
      "acl_seal",
    ]);
    expect(calls[1]?.args).toEqual({
      pluginId: "elgato",
      rules: [{ pattern: "192.168.*.*:9123" }],
    });
    expect(transport.grantedPlugins).toEqual(["elgato", "hue"]);
  });

  it("passes the manifest's rules through with no mapping layer", async () => {
    const { calls, invoke } = recorder();
    await createTauriTransport({ invoke }).grantCapabilities([HUE]);

    // The TS `HttpHostRule` and Rust's `HostRule` are the same shape, including
    // the kebab-case TLS policy, so there is deliberately nothing here to drift.
    // `calls[0]` is the host's own grant; the plugin grants follow it.
    expect(calls[1]?.args.rules).toEqual([
      { pattern: "192.168.1.9", tls: "accept-invalid-cert" },
    ]);
  });

  it("still grants an identity to a plugin with no http capability", async () => {
    const { calls, invoke } = recorder();
    const transport = createTauriTransport({ invoke });

    await transport.grantCapabilities([FAKE]);

    // Secrets and store are addressed by token too, so a store-only plugin
    // needs one. Core reads an empty rule list as "no HTTP" and mints anyway.
    expect(calls[1]?.args).toEqual({ pluginId: "fake", rules: [] });
    expect(transport.grantedPlugins).toEqual(["fake"]);
  });

  it("refuses to run twice", async () => {
    const { invoke, commands } = recorder();
    const transport = createTauriTransport({ invoke });

    await transport.grantCapabilities([manifest()]);
    await expect(transport.grantCapabilities([HUE])).rejects.toThrow(/called twice/);
    expect(commands()).toEqual(["acl_grant_host", "acl_grant", "acl_seal"]);
  });

  it("rejects a token that is not a string", async () => {
    const { invoke } = recorder({ acl_grant: () => 42 });
    const transport = createTauriTransport({ invoke });

    // A non-string token would be stored and then sent on every later call,
    // failing far from the cause.
    await expect(transport.grantCapabilities([manifest()])).rejects.toThrow(
      /expected a token string/,
    );
    expect(transport.grantedPlugins).toEqual([]);
  });

  it("rejects an empty token", async () => {
    const { invoke } = recorder({ acl_grant: () => "" });
    await expect(
      createTauriTransport({ invoke }).grantCapabilities([manifest()]),
    ).rejects.toThrow(/expected a token string/);
  });

  it("propagates a failure to seal on the success path", async () => {
    const { invoke } = recorder({
      acl_seal: () => {
        throw new Error("ipc died");
      },
    });
    // Fatal, not best-effort: the loader refuses every plugin, which is the
    // only safe response to "the table is open and plugin code is next".
    await expect(
      createTauriTransport({ invoke }).grantCapabilities([manifest()]),
    ).rejects.toThrow(/ipc died/);
  });
});

describe("when a grant fails", () => {
  const failOnHue: Handlers = {
    acl_grant: (args) => {
      if (args.pluginId === "hue")
        throw { kind: "capability-denied", message: "bad pattern" };
      return `token-${String(args.pluginId)}`;
    },
  };

  it("rethrows so the loader can refuse everything", async () => {
    const { invoke } = recorder(failOnHue);
    await expect(
      createTauriTransport({ invoke }).grantCapabilities([manifest(), HUE]),
    ).rejects.toEqual({ kind: "capability-denied", message: "bad pattern" });
  });

  it("revokes the grants it had already made", async () => {
    const { calls, invoke, commands } = recorder(failOnHue);
    const transport = createTauriTransport({ invoke });

    await transport.grantCapabilities([manifest(), HUE]).catch(() => undefined);

    // Elgato was granted before hue failed. Leaving its token live would be a
    // grant with no owner, since no plugin loads when this throws.
    expect(commands()).toEqual([
      "acl_grant_host",
      "acl_grant",
      "acl_grant",
      "acl_revoke",
      "acl_seal",
    ]);
    expect(calls[3]?.args).toEqual({ pluginId: "elgato" });
    expect(transport.grantedPlugins).toEqual([]);
  });

  it("seals anyway, so the table cannot be left open", async () => {
    const { invoke, commands } = recorder(failOnHue);
    await createTauriTransport({ invoke })
      .grantCapabilities([manifest(), HUE])
      .catch(() => undefined);

    // An open table plus any later script — an injected one, a future feature —
    // is a self-granted wildcard allowlist.
    expect(commands()).toContain("acl_seal");
  });

  it("reports a rollback that itself fails, without masking the cause", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { invoke } = recorder({
        ...failOnHue,
        acl_revoke: () => {
          throw new Error("revoke also failed");
        },
      });
      await expect(
        createTauriTransport({ invoke }).grantCapabilities([manifest(), HUE]),
      ).rejects.toEqual({ kind: "capability-denied", message: "bad pattern" });
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The security property                                                      */
/* -------------------------------------------------------------------------- */

describe("the plugin id never leaves the host", () => {
  const TRANSPORT_COMMANDS = [
    "http_request",
    "secret_get",
    "secret_set",
    "secret_delete",
    "store_get",
    "store_set",
    "store_delete",
  ];

  it("addresses every transport call by token alone", async () => {
    const { calls, invoke } = recorder({
      http_request: () => ({ status: 200, headers: {}, body: "{}" }),
      secret_get: () => null,
      store_get: () => null,
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);
    const ctx = createPluginContext(manifest(), transport.backends);

    await ctx.http?.request({ method: "GET", url: LIGHTS });
    await ctx.secrets?.get("k");
    await ctx.secrets?.set("k", "v");
    await ctx.secrets?.delete("k");
    await ctx.store?.get("k");
    await ctx.store?.set("k", 1);
    await ctx.store?.delete("k");

    const transportCalls = calls.filter((call) =>
      TRANSPORT_COMMANDS.includes(call.command),
    );
    expect(transportCalls.map((call) => call.command)).toEqual(TRANSPORT_COMMANDS);
    for (const call of transportCalls) {
      // The property the token model exists for: there is no argument through
      // which a plugin could name another plugin.
      expect(call.args).not.toHaveProperty("pluginId");
      expect(call.args.token).toBe("token-elgato");
    }
  });

  it("uses each plugin's own token and never another's", async () => {
    const { calls, invoke } = recorder({ secret_get: () => null });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest(), HUE]);

    // `secrets`, because HUE declares no `store` — and asserted defined first,
    // since `ctx.store?.get()` on an absent capability short-circuits to
    // `undefined` and would make this test pass by doing nothing at all.
    const elgato = createPluginContext(manifest(), transport.backends);
    const hue = createPluginContext(HUE, transport.backends);
    expect(elgato.secrets).toBeDefined();
    expect(hue.secrets).toBeDefined();

    await elgato.secrets?.get("k");
    await hue.secrets?.get("k");

    const tokens = calls
      .filter((call) => call.command === "secret_get")
      .map((call) => call.args.token);
    expect(tokens).toEqual(["token-elgato", "token-hue"]);
  });

  it("refuses a plugin that has no token, without calling out", async () => {
    const { calls, invoke } = recorder();
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);
    calls.length = 0;

    const result = await createPluginContext(HUE, transport.backends).secrets?.get("k");

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      // `contract`, not `capability-denied`: an ungranted plugin that is running
      // is a host bug, not a manifest that asked for too much.
      expect(result.error.kind).toBe("contract");
      expect(result.error.message).toContain("hue");
      expect(result.error.message).toContain("secrets.get");
    }
    // Never falls back to elgato's token.
    expect(calls).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Results and errors                                                         */
/* -------------------------------------------------------------------------- */

describe("results", () => {
  it("returns an http response as Ok", async () => {
    const { invoke } = recorder({
      http_request: () => ({ status: 404, headers: { etag: "x" }, body: "nope" }),
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    const result = await createPluginContext(
      manifest(),
      transport.backends,
    ).http?.request({ method: "GET", url: LIGHTS });

    // A 404 is a completed round-trip, so it is Ok — only the driver knows what
    // a status means for its device.
    expect(result?.ok).toBe(true);
    if (result?.ok) expect(result.value.status).toBe(404);
  });

  it("passes a missing secret through as null rather than an error", async () => {
    const { invoke } = recorder({ secret_get: () => null });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    const result = await createPluginContext(
      manifest(),
      transport.backends,
    ).secrets?.get("app-key");

    expect(result?.ok).toBe(true);
    if (result?.ok) expect(result.value).toBeNull();
  });

  it("maps a rejection into the taxonomy with the kind intact", async () => {
    const { invoke } = recorder({
      http_request: () => {
        throw {
          kind: "capability-denied",
          message: "plugin is not allowed to reach 192.168.1.5:22",
          retryable: false,
        };
      },
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    const result = await createPluginContext(
      manifest(),
      transport.backends,
    ).http?.request({ method: "GET", url: LIGHTS });

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      expect(result.error.kind).toBe("capability-denied");
      expect(result.error.retryable).toBe(false);
      expect(result.error.message).toContain("192.168.1.5:22");
    }
  });

  it("maps a Tauri-level string rejection to contract, not transport", async () => {
    const { invoke } = recorder({
      store_get: () => {
        throw "command store_get not found";
      },
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    const result = await createPluginContext(manifest(), transport.backends).store?.get(
      "k",
    );

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      expect(result.error.kind).toBe("contract");
      expect(result.error.retryable).toBe(false);
      expect(result.error.message).toContain("store_get");
    }
  });
});

describe("storeEntries", () => {
  it("hydrates a namespace by token", async () => {
    const { calls, invoke } = recorder({
      store_entries: () => ({ ip: "192.168.1.5" }),
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    const result = await transport.storeEntries("elgato");

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ ip: "192.168.1.5" });
    expect(calls.at(-1)).toEqual({
      command: "store_entries",
      args: { token: "token-elgato" },
    });
  });

  it("refuses a plugin with no token", async () => {
    const transport = createTauriTransport({ invoke: recorder().invoke });
    await transport.grantCapabilities([manifest()]);
    const result = await transport.storeEntries("hue");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("contract");
  });
});

/* -------------------------------------------------------------------------- */
/* Revocation                                                                 */
/* -------------------------------------------------------------------------- */

describe("revokeCapability", () => {
  it("drops the token locally and tells core", async () => {
    const { calls, invoke } = recorder();
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest(), HUE]);

    await transport.revokeCapability("elgato");

    expect(transport.grantedPlugins).toEqual(["hue"]);
    expect(calls.at(-1)).toEqual({
      command: "acl_revoke",
      args: { pluginId: "elgato" },
    });
  });

  it("leaves a revoked plugin unable to call anything", async () => {
    const { invoke } = recorder({ store_get: () => null });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);
    const ctx = createPluginContext(manifest(), transport.backends);

    expect((await ctx.store?.get("k"))?.ok).toBe(true);
    await transport.revokeCapability("elgato");

    const after = await ctx.store?.get("k");
    expect(after?.ok).toBe(false);
    if (after && !after.ok) expect(after.error.kind).toBe("contract");
  });
});

/* -------------------------------------------------------------------------- */
/* Outside the webview                                                        */
/* -------------------------------------------------------------------------- */

describe("outside the Tauri webview", () => {
  it("knows it is not there", () => {
    // jsdom has a window but no IPC bridge, which is exactly the `pnpm dev`
    // case this guard exists for.
    expect(isTauriAvailable()).toBe(false);
  });

  it("fails a backend call with a readable contract error", async () => {
    // No injected invoke, so the real one would be reached — the guard stops it
    // before a bare TypeError about `__TAURI_INTERNALS__` escapes.
    const transport = createTauriTransport();
    const result = await transport.backends.store?.get("elgato", "k");
    // No token either, so this is refused one step earlier; the point is that
    // nothing throws and nothing reaches for a bridge that is not there.
    expect(result?.ok).toBe(false);
  });

  it("throws a readable error from grantCapabilities", async () => {
    await expect(
      createTauriTransport().grantCapabilities([manifest()]),
    ).rejects.toThrow(/not running under Tauri/);
  });
});

/* -------------------------------------------------------------------------- */
/* Interchangeability                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Stands in for a driver. Nothing in here knows which transport is underneath,
 * which is the acceptance criterion: swapping transports must require no change
 * to any driver.
 */
async function readBrightness(ctx: PluginContext): Promise<number | string> {
  const response = await ctx.http?.request({ method: "GET", url: LIGHTS });
  if (!response) return "no http capability";
  if (!response.ok) return response.error.kind;
  const parsed: unknown = JSON.parse(response.value.body);
  const brightness = (parsed as { brightness?: unknown }).brightness;
  return typeof brightness === "number" ? brightness : -1;
}

/* -------------------------------------------------------------------------- */
/* The host namespace                                                         */
/* -------------------------------------------------------------------------- */

describe("the host store", () => {
  it("is addressed by the host's own token, never a plugin's", async () => {
    const { calls, invoke } = recorder({ host_store_get: () => null });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    await transport.hostStore.get("connections");

    const call = calls.find((one) => one.command === "host_store_get");
    expect(call?.args).toEqual({ token: "token-host", key: "connections" });
    // The plugin's token must not appear on this call. If it did, a plugin
    // holding that token could read the user's whole connection list.
    expect(call?.args.token).not.toBe("token-elgato");
  });

  it("refuses before grantCapabilities rather than reading an empty store", async () => {
    // "No connections" and "asked too early" must not look the same to a launch
    // path — one is a first run and the other is a bug.
    const { calls, invoke } = recorder();
    const transport = createTauriTransport({ invoke });

    const read = await transport.hostStore.get("connections");
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.kind).toBe("contract");
      expect(read.error.message).toMatch(/before grantCapabilities/);
    }
    // And nothing was sent, so core never saw an unauthenticated attempt.
    expect(calls).toEqual([]);
  });

  it("becomes unreachable when the grants are rolled back", async () => {
    // Every plugin grant has just been revoked and the table sealed. A live host
    // store would be the one piece of authority left standing after a failure
    // that refuses every plugin.
    const { invoke } = recorder({
      acl_grant: (args) => {
        if (args.pluginId === "hue")
          throw { kind: "capability-denied", message: "bad pattern" };
        return `token-${String(args.pluginId)}`;
      },
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest(), HUE]).catch(() => undefined);

    const read = await transport.hostStore.get("connections");
    expect(read.ok).toBe(false);
  });

  it("rejects a host token that is not a string", async () => {
    // The same guard `acl_grant` has: a non-string token would be sent on every
    // later call and fail far from the cause.
    const { invoke } = recorder({ acl_grant_host: () => 42 });
    const transport = createTauriTransport({ invoke });
    await expect(transport.grantCapabilities([manifest()])).rejects.toThrow(
      /expected a token string/,
    );
  });

  it("sends every host call with the same token and the expected arguments", async () => {
    const { calls, invoke } = recorder({
      host_store_get: () => null,
      host_store_entries: () => ({}),
    });
    const transport = createTauriTransport({ invoke });
    await transport.grantCapabilities([manifest()]);

    await transport.hostStore.set("connections", { version: 1, connections: [] });
    await transport.hostStore.delete("connections");
    await transport.hostStore.entries();

    const hostCalls = calls.filter((one) => one.command.startsWith("host_store_"));
    expect(hostCalls.map((one) => one.command)).toEqual([
      "host_store_set",
      "host_store_delete",
      "host_store_entries",
    ]);
    for (const call of hostCalls) expect(call.args.token).toBe("token-host");
  });
});

describe("the same driver code runs on either transport", () => {
  async function tauriContext(handlers: Handlers): Promise<PluginContext> {
    const transport = createTauriTransport({ invoke: recorder(handlers).invoke });
    await transport.grantCapabilities([manifest()]);
    return createPluginContext(manifest(), transport.backends);
  }

  it("reads the same value through both", async () => {
    const body = '{"brightness":42}';
    const viaMock = createMockTransport({
      http: [{ method: "GET", url: LIGHTS, body }],
    }).context(manifest());
    const viaTauri = await tauriContext({
      http_request: () => ({ status: 200, headers: {}, body }),
    });

    expect(await readBrightness(viaMock)).toBe(42);
    expect(await readBrightness(viaTauri)).toBe(42);
  });

  it("stores and reads a connection list the same way through both", async () => {
    // The property the connections store depends on: it is written against
    // `HostStoreBackend` and must behave identically on either transport.
    const file = { version: 1, connections: [] };

    const mock = createMockTransport();
    await mock.hostStore.set("connections", file);
    expect((await mock.hostStore.get("connections")).ok).toBe(true);

    const held: Record<string, unknown> = {};
    const transport = createTauriTransport({
      invoke: recorder({
        host_store_set: (args) => {
          held[String(args.key)] = args.value;
          return undefined;
        },
        host_store_get: (args) => held[String(args.key)] ?? null,
      }).invoke,
    });
    await transport.grantCapabilities([manifest()]);
    await transport.hostStore.set("connections", file);

    const viaTauri = await transport.hostStore.get("connections");
    const viaMock = await mock.hostStore.get("connections");
    expect(viaTauri.ok && viaTauri.value).toEqual(viaMock.ok && viaMock.value);
  });

  it("surfaces the same error kind through both", async () => {
    const error = { kind: "auth" as const, message: "key rejected", retryable: false };
    const viaMock = createMockTransport({
      http: [{ method: "GET", url: LIGHTS, error }],
    }).context(manifest());
    const viaTauri = await tauriContext({
      http_request: () => {
        throw error;
      },
    });

    expect(await readBrightness(viaMock)).toBe("auth");
    expect(await readBrightness(viaTauri)).toBe("auth");
  });
});
