/**
 * The mock transport.
 *
 * Almost every assertion here goes through `mock.context(manifest)` rather than
 * touching `mock.backends` directly. That is deliberate: `context()` runs the
 * **real** `createPluginContext`, so these tests cover the host's actual key
 * validation, capability scoping and boundary walk as well as the mock itself.
 * Reaching for the backends directly would test the double in isolation and
 * prove nothing about the path a driver takes.
 */

import { describe, expect, it } from "vitest";

import type { PluginErrorKind, PluginManifest } from "@monkideck/plugin-api";

import { createMockTransport } from "../mock-transport.js";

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

/* -------------------------------------------------------------------------- */
/* Replay                                                                     */
/* -------------------------------------------------------------------------- */

describe("replaying fixtures", () => {
  it("answers a request keyed by method and URL", async () => {
    const mock = createMockTransport({
      http: [{ method: "GET", url: LIGHTS, body: '{"numberOfLights":1}' }],
    });
    const ctx = mock.context(manifest());

    const result = await ctx.http?.request({ method: "GET", url: LIGHTS });

    expect(result?.ok).toBe(true);
    if (result?.ok) {
      expect(result.value.status).toBe(200);
      expect(result.value.body).toBe('{"numberOfLights":1}');
      expect(result.value.headers).toEqual({});
    }
    expect(mock.unmatched).toEqual([]);
  });

  it("does not answer a different method at the same URL", async () => {
    const mock = createMockTransport({
      http: [{ method: "GET", url: LIGHTS, body: "{}" }],
    });
    const ctx = mock.context(manifest());

    const result = await ctx.http?.request({ method: "PUT", url: LIGHTS });

    expect(result?.ok).toBe(false);
    expect(mock.unmatched).toEqual([`PUT ${LIGHTS}`]);
  });

  it.each([
    ["an explicit default port", "http://192.168.1.5:80/x", "http://192.168.1.5/x"],
    ["an upper-case host", "http://EXAMPLE.test/x", "http://example.test/x"],
    ["a missing root path", "http://example.test", "http://example.test/"],
  ])("matches %s written either way round", async (_label, one, other) => {
    // Both directions, because the fixture and the request are canonicalised by
    // separate code paths. An earlier version of this test only ever wrote the
    // *fixture* in the odd form, so it passed even with the request side of
    // `keyOf` reduced to the raw string — a driver that built the URL the other
    // way round would have silently missed every fixture.
    for (const [fixtureUrl, requestUrl] of [
      [one, other],
      [other, one],
    ] as const) {
      const mock = createMockTransport({
        http: [{ method: "GET", url: fixtureUrl, body: "ok" }],
      });
      const result = await mock.backends.http?.("elgato", {
        method: "GET",
        url: requestUrl,
      });
      expect(result?.ok, `fixture ${fixtureUrl} against request ${requestUrl}`).toBe(
        true,
      );
      expect(mock.unmatched).toEqual([]);
    }
  });

  it("does not treat a non-default port as absent", async () => {
    // The negative half of canonicalisation: `:9123` must survive it, or a
    // fixture for the Elgato port would answer a request to port 80.
    const mock = createMockTransport({
      http: [{ method: "GET", url: "http://192.168.1.5:9123/x", body: "ok" }],
    });
    const result = await mock.backends.http?.("elgato", {
      method: "GET",
      url: "http://192.168.1.5/x",
    });
    expect(result?.ok).toBe(false);
    expect(mock.unmatched).toEqual(["GET http://192.168.1.5/x"]);
  });

  it("scripts a sequence, then repeats the last fixture", async () => {
    const mock = createMockTransport({
      http: [
        { method: "GET", url: LIGHTS, body: "off" },
        { method: "GET", url: LIGHTS, body: "on" },
      ],
    });
    const ctx = mock.context(manifest());
    const read = async () => {
      const result = await ctx.http?.request({ method: "GET", url: LIGHTS });
      return result?.ok ? result.value.body : "ERROR";
    };

    // Two fixtures, four calls: the last one answers every call after its own,
    // so a single fixture is enough for a driver that polls.
    expect([await read(), await read(), await read(), await read()]).toEqual([
      "off",
      "on",
      "on",
      "on",
    ]);
  });

  it("records every request with the plugin that made it", async () => {
    const mock = createMockTransport({
      http: [{ method: "GET", url: LIGHTS, body: "{}" }],
    });
    await mock.context(manifest()).http?.request({
      method: "GET",
      url: LIGHTS,
      headers: { accept: "application/json" },
      timeoutMs: 1000,
    });

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.pluginId).toBe("elgato");
    expect(mock.requests[0]?.matched).toBe(true);
    expect(mock.requests[0]?.request).toEqual({
      method: "GET",
      url: LIGHTS,
      headers: { accept: "application/json" },
      timeoutMs: 1000,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Unrecorded and unused                                                      */
/* -------------------------------------------------------------------------- */

describe("requests with no fixture", () => {
  it("fail as contract, not as a device or transport problem", async () => {
    const mock = createMockTransport();
    const result = await mock.context(manifest()).http?.request({
      method: "GET",
      url: LIGHTS,
    });

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      // Not `transport`: nothing was attempted, and a coordinator must not
      // retry a missing fixture.
      expect(result.error.kind).toBe("contract");
      expect(result.error.retryable).toBe(false);
      expect(result.error.message).toContain(`GET ${LIGHTS}`);
      expect(result.error.message).toContain("(none)");
    }
  });

  it("list the fixtures that were recorded, to make the typo obvious", async () => {
    const mock = createMockTransport({
      http: [{ method: "GET", url: "http://192.168.1.5:9123/elgato/lights", body: "" }],
    });
    const result = await mock.backends.http?.("elgato", {
      method: "GET",
      url: "http://192.168.1.5:9123/elgato/light",
    });

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      expect(result.error.message).toContain("/elgato/lights");
    }
  });

  it("are recorded in unmatched so a suite can assert none happened", async () => {
    const mock = createMockTransport();
    await mock.backends.http?.("elgato", { method: "GET", url: LIGHTS });
    await mock.backends.http?.("elgato", { method: "GET", url: LIGHTS });
    expect(mock.unmatched).toEqual([`GET ${LIGHTS}`, `GET ${LIGHTS}`]);
    expect(mock.requests.every((entry) => !entry.matched)).toBe(true);
  });
});

describe("unusedFixtures", () => {
  it("names a fixture nothing asked for", async () => {
    const mock = createMockTransport({
      http: [
        { method: "GET", url: LIGHTS, body: "{}" },
        { method: "PUT", url: LIGHTS, body: "{}" },
      ],
    });
    expect(mock.unusedFixtures).toEqual([`GET ${LIGHTS}`, `PUT ${LIGHTS}`]);

    await mock.backends.http?.("elgato", { method: "GET", url: LIGHTS });
    expect(mock.unusedFixtures).toEqual([`PUT ${LIGHTS}`]);
  });
});

/* -------------------------------------------------------------------------- */
/* Error injection                                                            */
/* -------------------------------------------------------------------------- */

describe("injecting errors", () => {
  const KINDS: readonly PluginErrorKind[] = [
    "transport",
    "auth",
    "device",
    "capability-denied",
    "contract",
  ];

  it.each(KINDS)("delivers a %s error with the kind intact", async (kind) => {
    const mock = createMockTransport({
      http: [
        {
          method: "GET",
          url: LIGHTS,
          error: { kind, message: `injected ${kind}`, retryable: kind === "transport" },
        },
      ],
    });

    const result = await mock.context(manifest()).http?.request({
      method: "GET",
      url: LIGHTS,
    });

    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      // The kind has to survive `createPluginContext`, which is the path a real
      // driver's error takes. All five, because the coordinator's response
      // differs for each.
      expect(result.error.kind).toBe(kind);
      expect(result.error.message).toBe(`injected ${kind}`);
    }
  });

  it("scripts a failure followed by a recovery", async () => {
    const mock = createMockTransport({
      http: [
        {
          method: "GET",
          url: LIGHTS,
          error: { kind: "transport", message: "offline" },
        },
        { method: "GET", url: LIGHTS, body: "back" },
      ],
    });
    const ctx = mock.context(manifest());

    const first = await ctx.http?.request({ method: "GET", url: LIGHTS });
    const second = await ctx.http?.request({ method: "GET", url: LIGHTS });

    expect(first?.ok).toBe(false);
    expect(second?.ok).toBe(true);
  });

  it("fails every secrets call when a keychain error is set", async () => {
    const mock = createMockTransport({
      secretsError: { kind: "device", message: "keychain locked" },
    });
    const ctx = mock.context(manifest());

    for (const outcome of [
      await ctx.secrets?.get("k"),
      await ctx.secrets?.set("k", "v"),
      await ctx.secrets?.delete("k"),
    ]) {
      expect(outcome?.ok).toBe(false);
      if (outcome && !outcome.ok) expect(outcome.error.message).toBe("keychain locked");
    }
    // Nothing was written despite `set` being called.
    expect(mock.secretsData.size).toBe(0);
  });

  it("fails every store call when a store error is set", async () => {
    const mock = createMockTransport({
      storeError: { kind: "contract", message: "state file is corrupt" },
    });
    const ctx = mock.context(manifest());

    for (const outcome of [
      await ctx.store?.get("k"),
      await ctx.store?.set("k", 1),
      await ctx.store?.delete("k"),
    ]) {
      expect(outcome?.ok).toBe(false);
    }
    expect(mock.storeData.size).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Namespacing and the real context                                           */
/* -------------------------------------------------------------------------- */

describe("namespacing", () => {
  it("keeps one plugin out of another's secrets", async () => {
    const mock = createMockTransport();
    const elgato = mock.context(manifest());
    const hue = mock.context(manifest({ id: "hue" }));

    await elgato.secrets?.set("token", "elgato-secret");
    await hue.secrets?.set("token", "hue-secret");

    expect((await elgato.secrets?.get("token"))?.ok).toBe(true);
    const read = await elgato.secrets?.get("token");
    expect(read?.ok && read.value).toBe("elgato-secret");
    const other = await hue.secrets?.get("token");
    expect(other?.ok && other.value).toBe("hue-secret");
    // Proven, not assumed: the raw map shows two distinct entries.
    expect([...mock.secretsData.keys()].sort()).toEqual([
      "elgato::token",
      "hue::token",
    ]);
  });

  it("keeps one plugin out of another's store", async () => {
    const mock = createMockTransport();
    await mock.context(manifest()).store?.set("ip", "192.168.1.5");
    const hue = mock.context(manifest({ id: "hue" }));
    const missing = await hue.store?.get("ip");
    expect(missing?.ok && missing.value).toBeNull();
  });

  it("seeds a secret the way the real host would store it", async () => {
    const mock = createMockTransport();
    mock.seedSecret("hue", "app-key", "already-paired");
    const read = await mock.context(manifest({ id: "hue" })).secrets?.get("app-key");
    expect(read?.ok && read.value).toBe("already-paired");
  });

  it("seeds store state", async () => {
    const mock = createMockTransport();
    mock.seedStore("hue", "bridge/id", { id: "abc" });
    const read = await mock.context(manifest({ id: "hue" })).store?.get("bridge/id");
    expect(read?.ok && read.value).toEqual({ id: "abc" });
  });

  it("enumerates only the asking plugin's namespace", async () => {
    const mock = createMockTransport();
    mock.seedStore("elgato", "ip", "192.168.1.5");
    mock.seedStore("elgato", "nickname", "key light");
    mock.seedStore("hue", "bridge/id", "abc");

    const entries = await mock.storeEntries("elgato");

    expect(entries.ok).toBe(true);
    // Keys come back un-prefixed, and hue's are not present — the property core
    // gets from the token, reproduced here.
    if (entries.ok) {
      expect(entries.value).toEqual({ ip: "192.168.1.5", nickname: "key light" });
    }
  });

  it("reports a store error from enumeration too", async () => {
    const mock = createMockTransport({
      storeError: { kind: "contract", message: "state file is corrupt" },
    });
    expect((await mock.storeEntries("elgato")).ok).toBe(false);
  });
});

describe("going through the real createPluginContext", () => {
  it("still refuses a key that tries to leave the namespace", async () => {
    const mock = createMockTransport();
    const result = await mock.context(manifest()).store?.get("../hue/app-key");
    expect(result?.ok).toBe(false);
    if (result && !result.ok) expect(result.error.kind).toBe("capability-denied");
    // Refused before the backend, so nothing was even looked up.
    expect(mock.storeData.size).toBe(0);
  });

  it("still refuses a value that is not JSON", async () => {
    const mock = createMockTransport();
    const result = await mock
      .context(manifest())
      // A function is not storable; the boundary walk names the path.
      .store?.set("bad", { fn: (() => 1) as never });
    expect(result?.ok).toBe(false);
    if (result && !result.ok) expect(result.error.kind).toBe("contract");
  });

  it("still enforces the keychain size limit", async () => {
    const mock = createMockTransport();
    const result = await mock.context(manifest()).secrets?.set("k", "x".repeat(1281));
    expect(result?.ok).toBe(false);
    if (result && !result.ok) expect(result.error.kind).toBe("contract");
  });

  it("still omits a capability the manifest does not declare", async () => {
    // The `plugin-fake` shape: store and secrets, no http.
    const mock = createMockTransport();
    const ctx = mock.context(
      manifest({ id: "fake", capabilities: { store: true, secrets: true } }),
    );
    expect(ctx.http).toBeUndefined();
    expect(ctx.store).toBeDefined();
    expect(ctx.pluginId).toBe("fake");
  });

  it("collects log lines per plugin without failing the call", () => {
    const mock = createMockTransport();
    mock.context(manifest()).log("warn", "light is offline", { attempt: 2 });
    mock.context(manifest({ id: "hue" })).log("info", "paired");

    expect(mock.logs).toEqual([
      {
        pluginId: "elgato",
        level: "warn",
        message: "light is offline",
        fields: { attempt: 2 },
      },
      { pluginId: "hue", level: "info", message: "paired" },
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

describe("construction refuses a confused fixture", () => {
  it("rejects one that sets both an error and a response", () => {
    expect(() =>
      createMockTransport({
        http: [
          {
            method: "GET",
            url: LIGHTS,
            status: 200,
            error: { kind: "transport", message: "?" },
          },
        ],
      }),
    ).toThrow(/both an error and a response/);
  });

  it("rejects a URL that is not absolute", () => {
    // Thrown at setup rather than tolerated: a mistyped fixture URL would
    // otherwise never match, and the failure would look like a driver bug.
    expect(() =>
      createMockTransport({ http: [{ method: "GET", url: "/elgato/lights" }] }),
    ).toThrow(/not an absolute URL/);
  });

  it("accepts a fixture with no body or status", async () => {
    const mock = createMockTransport({ http: [{ method: "PUT", url: LIGHTS }] });
    const result = await mock.backends.http?.("elgato", { method: "PUT", url: LIGHTS });
    expect(result?.ok).toBe(true);
    if (result?.ok)
      expect(result.value).toEqual({ status: 200, headers: {}, body: "" });
  });
});
