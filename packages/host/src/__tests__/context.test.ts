/**
 * Capability scoping: the host's two promises, tested as promises rather than as
 * implementation details.
 *
 * 1. A capability present on `ctx` is declared and functional.
 * 2. A capability absent from `ctx` was not declared.
 */

import { describe, expect, it } from "vitest";

import type { JsonValue, PluginManifest, Result } from "@monkideck/plugin-api";

import {
  createPluginContext,
  unbackedCapabilities,
  type CapabilityBackends,
} from "../context.js";

const ok = <T>(value: T): Result<T> => ({ ok: true, value });

type Call = { readonly pluginId: string; readonly op: string; readonly key?: string };

function recording(): { backends: CapabilityBackends; calls: Call[]; logs: string[] } {
  const calls: Call[] = [];
  const logs: string[] = [];
  const note = (pluginId: string, op: string, key?: string) => {
    calls.push({ pluginId, op, ...(key === undefined ? {} : { key }) });
  };

  return {
    calls,
    logs,
    backends: {
      http: async (pluginId, request) => {
        note(pluginId, "http", request.url);
        return ok({ status: 200, headers: {}, body: "{}" });
      },
      secrets: {
        get: async (pluginId, key) => {
          note(pluginId, "secrets.get", key);
          return ok(null);
        },
        set: async (pluginId, key) => {
          note(pluginId, "secrets.set", key);
          return ok(undefined);
        },
        delete: async (pluginId, key) => {
          note(pluginId, "secrets.delete", key);
          return ok(undefined);
        },
      },
      store: {
        get: async (pluginId, key) => {
          note(pluginId, "store.get", key);
          return ok(null);
        },
        set: async (pluginId, key) => {
          note(pluginId, "store.set", key);
          return ok(undefined);
        },
        delete: async (pluginId, key) => {
          note(pluginId, "store.delete", key);
          return ok(undefined);
        },
      },
      log: (pluginId, level, message) => logs.push(`${pluginId} ${level} ${message}`),
    },
  };
}

function manifestOf(
  capabilities: PluginManifest["capabilities"],
  id = "hue",
): PluginManifest {
  return {
    id,
    apiVersion: "0.1",
    displayName: "Test",
    contributes: { drivers: ["d"] },
    capabilities,
  };
}

describe("createPluginContext", () => {
  describe("undeclared capabilities are absent, not throwing façades", () => {
    it("omits every capability a manifest does not declare", () => {
      // The deliberate reversal from the plan. A façade would make `ctx.store?`
      // permanently truthy, so the graceful-degradation path plugin-fake relies
      // on would be unreachable and untested — and the error kind would blame
      // the manifest for what is a bug in the plugin's own code.
      const { backends } = recording();
      const ctx = createPluginContext(manifestOf({}), backends);
      expect(ctx.http).toBeUndefined();
      expect(ctx.secrets).toBeUndefined();
      expect(ctx.store).toBeUndefined();
      expect(typeof ctx.log).toBe("function");
    });

    it("grants exactly what is declared and nothing adjacent", () => {
      const { backends } = recording();
      const ctx = createPluginContext(manifestOf({ store: true }), backends);
      expect(ctx.store).toBeDefined();
      expect(ctx.secrets).toBeUndefined();
      expect(ctx.http).toBeUndefined();
    });

    it("treats `secrets: false` as a refusal, not a declaration", () => {
      const { backends } = recording();
      const ctx = createPluginContext(manifestOf({ secrets: false }), backends);
      expect(ctx.secrets).toBeUndefined();
    });

    it("grants http when the manifest declares an allowlist", () => {
      const { backends } = recording();
      const ctx = createPluginContext(
        manifestOf({ http: { hosts: [{ pattern: "192.168.*.*" }] } }),
        backends,
      );
      expect(ctx.http).toBeDefined();
    });
  });

  describe("plugin identity comes from the host, never from the plugin", () => {
    it("injects the manifest id into every backend call", async () => {
      // There is no argument through which a plugin could name a different
      // plugin, which is the entire mechanism behind per-plugin namespacing.
      const { backends, calls } = recording();
      const ctx = createPluginContext(
        manifestOf({ secrets: true, store: true, http: { hosts: [{ pattern: "*" }] } }),
        backends,
      );
      await ctx.secrets?.get("token");
      await ctx.store?.set("a", 1);
      await ctx.http?.request({ method: "GET", url: "http://x/y" });
      expect(calls.map((call) => call.pluginId)).toEqual(["hue", "hue", "hue"]);
    });

    it("keeps two plugins' calls distinguishable", async () => {
      const { backends, calls } = recording();
      const hue = createPluginContext(manifestOf({ secrets: true }, "hue"), backends);
      const elgato = createPluginContext(
        manifestOf({ secrets: true }, "elgato"),
        backends,
      );
      await hue.secrets?.get("token");
      await elgato.secrets?.get("token");
      expect(calls).toEqual([
        { pluginId: "hue", op: "secrets.get", key: "token" },
        { pluginId: "elgato", op: "secrets.get", key: "token" },
      ]);
    });

    it("reports its own id truthfully", () => {
      const { backends } = recording();
      expect(createPluginContext(manifestOf({}, "elgato"), backends).pluginId).toBe(
        "elgato",
      );
    });
  });

  describe("key validation stops namespace escape", () => {
    const grantAll = () => {
      const { backends, calls } = recording();
      const ctx = createPluginContext(
        manifestOf({ secrets: true, store: true }),
        backends,
      );
      return { ctx, calls };
    };

    it.each([
      ["parent traversal", "../elgato/token"],
      ["bare traversal", ".."],
      ["a leading slash", "/etc/passwd"],
      ["a trailing slash", "connection/"],
      ["an empty segment", "connection//states"],
      ["a backslash", "connection\\states"],
      ["a dot-prefixed segment", "connection/.hidden"],
      ["empty", ""],
      ["a NUL byte", "tok\u0000en"],
      ["a colon", "hue:token"],
    ])("denies %s", async (_label, key) => {
      const { ctx, calls } = grantAll();
      const result = await ctx.store?.get(key);
      expect(result?.ok).toBe(false);
      if (result?.ok !== false) return;
      expect(result.error.kind).toBe("capability-denied");
      // The backend must never see it — a denial that still forwards is theatre.
      expect(calls).toEqual([]);
    });

    it("denies an over-long key", async () => {
      const { ctx } = grantAll();
      const result = await ctx.secrets?.set("x".repeat(201), "v");
      expect(result?.ok).toBe(false);
    });

    it.each(["token", "app-key", "connection/fake-1/states", "a.b_c-d", "x9"])(
      "allows the legitimate key %o",
      async (key) => {
        const { ctx, calls } = grantAll();
        const result = await ctx.store?.get(key);
        expect(result?.ok).toBe(true);
        expect(calls).toHaveLength(1);
      },
    );

    it("applies the same rule to all six accessors", async () => {
      const { ctx, calls } = grantAll();
      const bad = "../escape";
      const results = [
        await ctx.store?.get(bad),
        await ctx.store?.set(bad, 1),
        await ctx.store?.delete(bad),
        await ctx.secrets?.get(bad),
        await ctx.secrets?.set(bad, "v"),
        await ctx.secrets?.delete(bad),
      ];
      expect(results.every((result) => result?.ok === false)).toBe(true);
      expect(calls).toEqual([]);
    });
  });

  describe("payloads are checked on the way out too", () => {
    it("refuses to store a value that is not JSON", async () => {
      const { backends, calls } = recording();
      const ctx = createPluginContext(manifestOf({ store: true }), backends);
      const result = await ctx.store?.set("k", new Map() as unknown as JsonValue);
      expect(result?.ok).toBe(false);
      if (result?.ok !== false) return;
      expect(result.error.kind).toBe("contract");
      expect(result.error.message).toMatch(/not JSON/);
      expect(calls).toEqual([]);
    });

    it("refuses an http request that cannot cross the boundary", async () => {
      const { backends, calls } = recording();
      const ctx = createPluginContext(
        manifestOf({ http: { hosts: [{ pattern: "*" }] } }),
        backends,
      );
      const result = await ctx.http?.request({
        method: "GET",
        url: "http://x/y",
        headers: { when: new Date() as unknown as string },
      });
      expect(result?.ok).toBe(false);
      if (result?.ok !== false) return;
      expect(result.error.kind).toBe("contract");
      expect(calls).toEqual([]);
    });

    it("forwards a legitimate request untouched", async () => {
      const { backends, calls } = recording();
      const ctx = createPluginContext(
        manifestOf({ http: { hosts: [{ pattern: "*" }] } }),
        backends,
      );
      const result = await ctx.http?.request({
        method: "PUT",
        url: "http://192.168.1.5:9123/elgato/lights",
        body: '{"lights":[]}',
      });
      expect(result?.ok).toBe(true);
      expect(calls).toEqual([
        { pluginId: "hue", op: "http", key: "http://192.168.1.5:9123/elgato/lights" },
      ]);
    });

    it("does not second-guess the allowlist itself", async () => {
      // A URL nowhere near the declared pattern still reaches the backend. Host-
      // side host matching is deliberately absent: the allowlist lives only in
      // monkideck-core, because two glob matchers would eventually disagree and
      // the disagreement would be the vulnerability. This asserts the delegation
      // is real rather than an accident of the test URLs used elsewhere.
      const { backends, calls } = recording();
      const ctx = createPluginContext(
        manifestOf({ http: { hosts: [{ pattern: "192.168.1.5:9123" }] } }),
        backends,
      );
      await ctx.http?.request({ method: "GET", url: "https://evil.example.com/" });
      expect(calls).toEqual([
        { pluginId: "hue", op: "http", key: "https://evil.example.com/" },
      ]);
    });
  });

  describe("logging can never be the reason a plugin fails", () => {
    it("forwards level and message with the plugin id", () => {
      const { backends, logs } = recording();
      createPluginContext(manifestOf({}), backends).log("warn", "bridge slow");
      expect(logs).toEqual(["hue warn bridge slow"]);
    });

    it("swallows a throwing log sink", () => {
      const ctx = createPluginContext(manifestOf({}), {
        log: () => {
          throw new Error("sink is broken");
        },
      });
      expect(() => ctx.log("info", "hello")).not.toThrow();
    });

    it("works with no log backend at all", () => {
      const ctx = createPluginContext(manifestOf({}), {});
      expect(() => ctx.log("info", "hello")).not.toThrow();
    });
  });

  it("freezes the context, as the contract requires", () => {
    const { backends } = recording();
    const ctx = createPluginContext(manifestOf({ store: true }), backends);
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(() => {
      (ctx as { pluginId: string }).pluginId = "elgato";
    }).toThrow();
  });
});

describe("unbackedCapabilities", () => {
  it("finds nothing when every declaration is backed", () => {
    const { backends } = recording();
    expect(
      unbackedCapabilities(
        manifestOf({ secrets: true, store: true, http: { hosts: [{ pattern: "*" }] } }),
        backends,
      ),
    ).toEqual([]);
  });

  it("names each declared capability the host cannot provide", () => {
    expect(
      unbackedCapabilities(
        manifestOf({ secrets: true, store: true, http: { hosts: [{ pattern: "*" }] } }),
        {},
      ),
    ).toEqual(["http", "secrets", "store"]);
  });

  it("ignores capabilities that were never declared", () => {
    expect(unbackedCapabilities(manifestOf({}), {})).toEqual([]);
  });
});
