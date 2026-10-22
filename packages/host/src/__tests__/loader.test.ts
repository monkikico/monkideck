/**
 * Loading, refusing, and the registry.
 *
 * The property that matters most here is **isolation**: every test that supplies
 * a broken plugin also supplies a good one, and asserts the good one still
 * loaded. A loader that gives up on the first bad manifest turns one plugin
 * author's typo into "the app has no devices", with nothing on screen to explain
 * why.
 */

import { describe, expect, it, vi } from "vitest";

import type { DriverPlugin, PluginContext, PluginExports } from "@monkideck/plugin-api";

import { discoverBundledPlugins } from "../discovery.js";
import { loadPlugins, type DiscoveredPlugin } from "../loader.js";
import { PluginRegistry, composeDeviceId, toDeviceDescriptors } from "../registry.js";
import type { CapabilityBackends } from "../context.js";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const manifestFor = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  apiVersion: "0.1",
  displayName: `Plugin ${id}`,
  contributes: { drivers: [`${id}-lights`] },
  capabilities: {},
  ...extra,
});

function stubDriver(overrides: Record<string, unknown> = {}): DriverPlugin {
  return {
    configSchema: { steps: [] },
    connect: async () => ({
      ok: true,
      value: { status: "connected", connectionId: "c1", devices: [] },
    }),
    disconnect: async () => ({ ok: true, value: undefined }),
    listDevices: async () => ({ ok: true, value: [] }),
    readState: async () => ({ ok: true, value: { on: true, brightness: 1 } }),
    applyState: async () => ({ ok: true, value: { on: true, brightness: 1 } }),
    ...overrides,
  } as unknown as DriverPlugin;
}

/** A plugin that loads cleanly. Present in almost every test as the control. */
function goodPlugin(id = "good"): DiscoveredPlugin {
  return {
    source: `packages/plugins/${id}`,
    manifest: manifestFor(id),
    load: async () => ({
      activate: (): PluginExports => ({ drivers: { [`${id}-lights`]: stubDriver() } }),
    }),
  };
}

function pluginWith(
  manifest: unknown,
  load: () => Promise<unknown>,
  source = "packages/plugins/subject",
): DiscoveredPlugin {
  return { source, manifest, load };
}

/** Load `subject` alongside a known-good plugin and report what happened. */
async function loadWithControl(
  subject: DiscoveredPlugin,
  options: Parameters<typeof loadPlugins>[1] = {},
) {
  const registry = await loadPlugins([subject, goodPlugin()], options);
  return {
    registry,
    refusal: registry.refusals[0],
    controlLoaded: registry.has("good"),
  };
}

/* -------------------------------------------------------------------------- */
/* The real plugin                                                            */
/* -------------------------------------------------------------------------- */

describe("discoverBundledPlugins + loadPlugins, against the real bundled plugins", () => {
  // Every capability any bundled plugin declares. `http` is here because
  // plugin-elgato declares it; without it that plugin is refused and the
  // "no refusals" assertion below stops being about plugin-fake at all.
  const backends: CapabilityBackends = {
    http: async () => ({ ok: true, value: { status: 200, headers: {}, body: "{}" } }),
    secrets: {
      get: async () => ({ ok: true, value: null }),
      set: async () => ({ ok: true, value: undefined }),
      delete: async () => ({ ok: true, value: undefined }),
    },
    store: {
      get: async () => ({ ok: true, value: null }),
      set: async () => ({ ok: true, value: undefined }),
      delete: async () => ({ ok: true, value: undefined }),
    },
  };

  it("finds the bundled plugin and reads its manifest", () => {
    const discovered = discoverBundledPlugins();
    expect(discovered.length).toBeGreaterThan(0);
    const fake = discovered.find((entry) => entry.source.endsWith("/fake"));
    expect(fake).toBeDefined();
    // Vite gives a JSON module a named export per key *and* a default. Reading
    // the namespace object instead of `.default` yields an extra `default` key,
    // which the strict schema rejects — a bundler detail that would read as a
    // manifest error. This asserts discovery unwrapped it.
    expect(fake?.manifest).toMatchObject({ id: "fake", apiVersion: "0.1" });
    expect(Object.keys(fake?.manifest as object)).not.toContain("default");
  });

  it("loads every bundled plugin with no refusals, and exposes a working driver", async () => {
    // Deliberately not scoped to plugin-fake. Every plugin shipped in this repo
    // must load cleanly against a host that backs its declared capabilities, so
    // a broken manifest or a driver missing a method fails here — which is how
    // adding plugin-elgato was caught the first time.
    const registry = await loadPlugins(discoverBundledPlugins(), { backends });
    expect(registry.refusals).toEqual([]);
    expect(registry.has("fake")).toBe(true);
    expect(registry.has("elgato")).toBe(true);

    const driver = registry.driver("fake", "fake-lights");
    expect(driver).toBeDefined();
    const connected = await driver?.connect({ deviceCount: 3, pendingAttempts: 0 });
    expect(connected?.ok).toBe(true);
    if (connected?.ok !== true || connected.value.status !== "connected") return;
    expect(connected.value.devices).toHaveLength(3);

    // End to end through the guard: a real read of real state.
    const state = await driver?.readState({
      connectionId: connected.value.connectionId,
      key: "rgb",
    });
    expect(state?.ok).toBe(true);
    expect(registry.faultCount).toBe(0);
  });

  it("refuses it when the host contract is a major version ahead", async () => {
    const registry = await loadPlugins(discoverBundledPlugins(), {
      backends,
      hostApiVersion: "1.0",
    });
    expect(registry.has("fake")).toBe(false);
    expect(registry.refusals[0]?.reason).toMatch(/major versions must match/);
  });

  it("refuses a plugin whose declared capabilities the host cannot back", async () => {
    // plugin-fake declares store and secrets. With no backends the host cannot
    // honour that, so it refuses at load rather than handing over a context whose
    // declared capabilities are missing.
    const registry = await loadPlugins(discoverBundledPlugins(), {});
    expect(registry.has("fake")).toBe(false);

    // Looked up by id rather than taken from index 0: more than one plugin is
    // bundled now, and which one is refused first is discovery order, not
    // anything this test means to assert.
    const refusal = registry.refusals.find((entry) => entry.pluginId === "fake");
    expect(refusal?.reason).toMatch(/no backend for/);
    expect(refusal?.reason).toMatch(/secrets/);
  });

  it("names the capability each plugin was refused for", () => {
    // The asymmetry the manifests exist to express, asserted rather than
    // described: Elgato needs the network and no credential, plugin-fake needs
    // storage and no network.
    const discovered = discoverBundledPlugins();
    const manifestOf = (id: string) =>
      discovered.find((entry) => (entry.manifest as { id?: string }).id === id)
        ?.manifest as { capabilities?: Record<string, unknown> } | undefined;

    expect(Object.keys(manifestOf("elgato")?.capabilities ?? {})).toEqual(["http"]);
    expect(Object.keys(manifestOf("fake")?.capabilities ?? {}).sort()).toEqual([
      "secrets",
      "store",
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Refusals                                                                   */
/* -------------------------------------------------------------------------- */

describe("loadPlugins refuses, records why, and keeps going", () => {
  it("loads a valid plugin", async () => {
    const registry = await loadPlugins([goodPlugin()]);
    expect(registry.refusals).toEqual([]);
    expect(registry.plugins).toHaveLength(1);
    expect(registry.driver("good", "good-lights")).toBeDefined();
  });

  it("handles an empty plugin set", async () => {
    const registry = await loadPlugins([]);
    expect(registry.plugins).toEqual([]);
    expect(registry.refusals).toEqual([]);
  });

  const brokenCases: readonly [string, DiscoveredPlugin, RegExp][] = [
    [
      "a missing manifest",
      pluginWith(undefined, async () => ({ activate: () => ({}) })),
      /no manifest\.json/,
    ],
    [
      "an invalid manifest",
      pluginWith({ id: "Bad Id!" }, async () => ({ activate: () => ({}) })),
      /invalid manifest/,
    ],
    [
      "an incompatible apiVersion",
      pluginWith(manifestFor("subject", { apiVersion: "9.0" }), async () => ({
        activate: () => ({ drivers: { "subject-lights": stubDriver() } }),
      })),
      /major versions must match/,
    ],
    [
      "a module that throws on import",
      pluginWith(manifestFor("subject"), async () => {
        throw new Error("syntax error somewhere");
      }),
      /failed to import: syntax error somewhere/,
    ],
    [
      "a module with no activate",
      pluginWith(manifestFor("subject"), async () => ({ deactivate: () => undefined })),
      /exports no activate/,
    ],
    [
      "an activate that is not a function",
      pluginWith(manifestFor("subject"), async () => ({ activate: "nope" })),
      /exports no activate/,
    ],
    [
      "an activate that throws",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => {
          throw new Error("could not construct driver");
        },
      })),
      /activate\(\) threw: could not construct driver/,
    ],
    [
      "an activate whose promise rejects",
      pluginWith(manifestFor("subject"), async () => ({
        activate: async () => Promise.reject(new Error("async boom")),
      })),
      /activate\(\) threw: async boom/,
    ],
    [
      "an activate returning nothing",
      pluginWith(manifestFor("subject"), async () => ({ activate: () => undefined })),
      /returned undefined/,
    ],
    [
      "a drivers field that is not an object",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({ drivers: "one" }),
      })),
      /`drivers` field that is not an object/,
    ],
    [
      "a declared driver that was never registered",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({ drivers: {} }),
      })),
      /declares driver\(s\) "subject-lights".*did not register/,
    ],
    [
      "a registered driver that was never declared",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({
          drivers: { "subject-lights": stubDriver(), sneaky: stubDriver() },
        }),
      })),
      /registered driver\(s\) "sneaky"/,
    ],
    [
      "a driver missing a method",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({
          drivers: { "subject-lights": stubDriver({ applyState: undefined }) },
        }),
      })),
      /driver "subject-lights" has no applyState\(\) method/,
    ],
    [
      "a driver with no configSchema",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({
          drivers: { "subject-lights": stubDriver({ configSchema: undefined }) },
        }),
      })),
      /no configSchema with a steps array/,
    ],
    [
      "a driver that is not an object",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({ drivers: { "subject-lights": 42 } }),
      })),
      /is number, not an object/,
    ],
    [
      "a capability with no backend",
      pluginWith(
        manifestFor("subject", { capabilities: { secrets: true } }),
        async () => ({
          activate: () => ({ drivers: { "subject-lights": stubDriver() } }),
        }),
      ),
      /no backend for/,
    ],
    [
      "a manifest declaring reserved mdns",
      pluginWith(
        manifestFor("subject", {
          capabilities: { mdns: { serviceTypes: ["_hue._tcp"] } },
        }),
        async () => ({
          activate: () => ({ drivers: { "subject-lights": stubDriver() } }),
        }),
      ),
      /reserved and unimplemented/,
    ],
    [
      "a manifest declaring reserved bluetooth",
      pluginWith(
        manifestFor("subject", { capabilities: { bluetooth: { devices: [] } } }),
        async () => ({
          activate: () => ({ drivers: { "subject-lights": stubDriver() } }),
        }),
      ),
      /reserved and unimplemented/,
    ],
  ];

  it.each(brokenCases)(
    "refuses %s without harming another plugin",
    async (_label, subject, expected) => {
      const { registry, refusal, controlLoaded } = await loadWithControl(subject);
      expect(refusal?.reason).toMatch(expected);
      expect(refusal?.source).toBe("packages/plugins/subject");
      expect(controlLoaded).toBe(true);
      expect(registry.plugins).toHaveLength(1);
    },
  );

  it("names the plugin in a refusal whenever the manifest was readable", async () => {
    const { refusal } = await loadWithControl(
      pluginWith(manifestFor("subject", { apiVersion: "9.0" }), async () => ({
        activate: () => ({}),
      })),
    );
    expect(refusal?.pluginId).toBe("subject");
  });

  it("omits the plugin id when the manifest was too broken to read one", async () => {
    const { refusal } = await loadWithControl(
      pluginWith({ nonsense: true }, async () => ({ activate: () => ({}) })),
    );
    expect(refusal?.pluginId).toBeUndefined();
  });

  it("reports every refusal, not just the first", async () => {
    const registry = await loadPlugins([
      pluginWith({ id: "!" }, async () => ({}), "a"),
      pluginWith(manifestFor("b", { apiVersion: "9.9" }), async () => ({}), "b"),
      goodPlugin(),
      pluginWith(
        manifestFor("d"),
        async () => {
          throw new Error("nope");
        },
        "d",
      ),
    ]);
    expect(registry.refusals).toHaveLength(3);
    expect(registry.refusals.map((refusal) => refusal.source)).toEqual(["a", "b", "d"]);
    expect(registry.has("good")).toBe(true);
  });

  it("notifies onRefusal as each one is recorded", async () => {
    const onRefusal = vi.fn();
    await loadWithControl(
      pluginWith({ id: "!" }, async () => ({})),
      { onRefusal },
    );
    expect(onRefusal).toHaveBeenCalledTimes(1);
    expect(onRefusal.mock.calls[0]?.[0]).toMatchObject({
      source: "packages/plugins/subject",
    });
  });

  describe("duplicate ids", () => {
    it("refuses the second claimant and keeps the first", async () => {
      // Ids namespace keychain entries and stored state, so a second plugin
      // claiming an existing id could read and overwrite the first's secrets.
      const registry = await loadPlugins([
        { ...goodPlugin(), source: "first" },
        { ...goodPlugin(), source: "second" },
      ]);
      expect(registry.plugins).toHaveLength(1);
      expect(registry.refusals[0]?.source).toBe("second");
      expect(registry.refusals[0]?.reason).toMatch(/already loaded/);
    });
  });
});

/* -------------------------------------------------------------------------- */
/* What the loader hands back is guarded                                      */
/* -------------------------------------------------------------------------- */

describe("registered drivers are guarded, not raw", () => {
  it("converts a throwing driver into a ContractError and records the fault", async () => {
    const registry = await loadPlugins([
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({
          drivers: {
            "subject-lights": stubDriver({
              readState: () => {
                throw new Error("driver exploded");
              },
            }),
          },
        }),
      })),
    ]);
    const driver = registry.driver("subject", "subject-lights");
    const result = await driver?.readState({ connectionId: "c9", key: "1" });
    expect(result?.ok).toBe(false);
    if (result?.ok !== false) return;
    expect(result.error.kind).toBe("contract");
    expect(result.error.message).toMatch(/subject\/subject-lights\.readState\(\)/);

    expect(registry.faultCount).toBe(1);
    expect(registry.isConnectionFaulted("c9")).toBe(true);
    expect(registry.isConnectionFaulted("other")).toBe(false);
  });

  it("hands activate a context scoped to the manifest", async () => {
    let seen: PluginContext | undefined;
    await loadPlugins(
      [
        pluginWith(
          manifestFor("subject", { capabilities: { store: true } }),
          async () => ({
            activate: (ctx: PluginContext) => {
              seen = ctx;
              return { drivers: { "subject-lights": stubDriver() } };
            },
          }),
        ),
      ],
      {
        backends: {
          store: {
            get: async () => ({ ok: true, value: null }),
            set: async () => ({ ok: true, value: undefined }),
            delete: async () => ({ ok: true, value: undefined }),
          },
        },
      },
    );
    expect(seen?.pluginId).toBe("subject");
    expect(seen?.store).toBeDefined();
    expect(seen?.secrets).toBeUndefined();
    expect(seen?.http).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Registry                                                                   */
/* -------------------------------------------------------------------------- */

describe("PluginRegistry", () => {
  it("lists every driver across plugins in load order", async () => {
    const registry = await loadPlugins([goodPlugin("alpha"), goodPlugin("beta")]);
    expect(
      registry.driverEntries.map((entry) => `${entry.pluginId}/${entry.driverId}`),
    ).toEqual(["alpha/alpha-lights", "beta/beta-lights"]);
    expect(registry.driverEntries[0]?.displayName).toBe("Plugin alpha");
  });

  it("returns undefined for an unknown plugin or driver", async () => {
    const registry = await loadPlugins([goodPlugin()]);
    expect(registry.driver("nope", "good-lights")).toBeUndefined();
    expect(registry.driver("good", "nope")).toBeUndefined();
    expect(registry.plugin("nope")).toBeUndefined();
  });

  describe("device ids", () => {
    it("composes plugin, connection and key", () => {
      expect(composeDeviceId("hue", "bridge-1", "light-4")).toBe(
        "hue:bridge-1:light-4",
      );
    });

    it("stays unambiguous when a driver puts the separator in a key", () => {
      // Only pluginId has a constrained charset. Without encoding, a driver
      // choosing key "b:c" could produce the same id as another device — two
      // rows sharing a React key, which renders as one silently replacing the
      // other.
      expect(composeDeviceId("p", "a", "b:c")).not.toBe(
        composeDeviceId("p", "a:b", "c"),
      );
    });

    it("lifts driver devices into descriptors", () => {
      const descriptors = toDeviceDescriptors(
        { pluginId: "fake", driverId: "fake-lights", connectionId: "fake-1" },
        [
          {
            key: "dimmer",
            name: "Fake Dimmer",
            supports: { brightness: true, color: false },
          },
          {
            key: "rgb",
            name: "Fake Colour Bulb",
            model: "MD-RGB-1",
            supports: { brightness: true, ct: { minK: 2000, maxK: 6500 }, color: true },
          },
        ],
      );
      expect(descriptors[0]).toEqual({
        id: "fake:fake-1:dimmer",
        pluginId: "fake",
        driverId: "fake-lights",
        connectionId: "fake-1",
        key: "dimmer",
        name: "Fake Dimmer",
        supports: { brightness: true, color: false },
      });
      // An absent model stays absent rather than becoming an explicit undefined.
      expect("model" in (descriptors[0] as object)).toBe(false);
      expect(descriptors[1]?.model).toBe("MD-RGB-1");
    });
  });

  describe("faults", () => {
    it("records, exposes newest first, and can clear a connection", () => {
      const registry = new PluginRegistry();
      registry.recordFault({
        pluginId: "p",
        connectionId: "c1",
        error: { kind: "contract", message: "first" },
      });
      registry.recordFault({
        pluginId: "p",
        connectionId: "c2",
        error: { kind: "contract", message: "second" },
      });
      expect(registry.faults.map((fault) => fault.error.message)).toEqual([
        "second",
        "first",
      ]);
      expect([...registry.faultedConnections].sort()).toEqual(["c1", "c2"]);

      registry.clearConnectionFault("c1");
      expect(registry.isConnectionFaulted("c1")).toBe(false);
      expect(registry.isConnectionFaulted("c2")).toBe(true);
    });

    it("bounds retained faults but not the count", () => {
      // A driver violating the contract on every poll would otherwise grow this
      // forever — turning a plugin bug into a host crash, which is precisely
      // what the guard exists to prevent.
      const registry = new PluginRegistry();
      for (let index = 0; index < 250; index += 1) {
        registry.recordFault({
          pluginId: "p",
          error: { kind: "contract", message: `fault ${index}` },
        });
      }
      expect(registry.faultCount).toBe(250);
      expect(registry.faults).toHaveLength(200);
      expect(registry.faults[0]?.error.message).toBe("fault 249");
      expect(registry.faults[199]?.error.message).toBe("fault 50");
    });
  });

  describe("deactivateAll", () => {
    it("calls each plugin's deactivate", async () => {
      const calls: string[] = [];
      const registry = await loadPlugins([
        {
          ...goodPlugin("alpha"),
          load: async () => ({
            activate: () => ({ drivers: { "alpha-lights": stubDriver() } }),
            deactivate: () => calls.push("alpha"),
          }),
        },
        goodPlugin("beta"),
      ]);
      await registry.deactivateAll();
      expect(calls).toEqual(["alpha"]);
      expect(registry.plugins).toEqual([]);
    });

    it("keeps tearing down after one plugin's deactivate throws", async () => {
      // The contract says deactivate must not throw. It can anyway, and a throw
      // here would abort teardown of everything after it — leaving the app
      // shutting down with connections still open.
      const calls: string[] = [];
      const registry = await loadPlugins([
        {
          ...goodPlugin("alpha"),
          load: async () => ({
            activate: () => ({ drivers: { "alpha-lights": stubDriver() } }),
            deactivate: () => {
              throw new Error("teardown exploded");
            },
          }),
        },
        {
          ...goodPlugin("beta"),
          load: async () => ({
            activate: () => ({ drivers: { "beta-lights": stubDriver() } }),
            deactivate: () => calls.push("beta"),
          }),
        },
      ]);
      await registry.deactivateAll();
      expect(calls).toEqual(["beta"]);
      expect(registry.faults[0]?.error.message).toMatch(/alpha\.deactivate\(\) threw/);
    });

    it("ignores a plugin with no deactivate", async () => {
      const registry = await loadPlugins([goodPlugin()]);
      await expect(registry.deactivateAll()).resolves.toBeUndefined();
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Capability grants happen before any plugin code runs                       */
/* -------------------------------------------------------------------------- */

/**
 * The ordering guarantee that makes the Rust side's seal worth anything.
 *
 * `monkideck-core` refuses further grants once sealed, and the host seals inside
 * `grantCapabilities`. That only closes the hole if **no plugin code has run by
 * the time it returns** — otherwise a plugin could invoke `acl_grant` for itself
 * with a wildcard pattern during the open window. So these tests assert on the
 * *order of events*, not just that the hook was called.
 */
describe("capability grants precede plugin code", () => {
  /** A candidate that records when its module is imported. */
  function tracked(
    id: string,
    log: string[],
    activateImpl?: () => PluginExports,
  ): DiscoveredPlugin {
    return {
      source: `packages/plugins/${id}`,
      manifest: manifestFor(id),
      load: async () => {
        log.push(`import:${id}`);
        return {
          activate: (): PluginExports => {
            log.push(`activate:${id}`);
            return activateImpl?.() ?? { drivers: { [`${id}-lights`]: stubDriver() } };
          },
        };
      },
    };
  }

  it("grants once, for every accepted plugin, before the first import", async () => {
    const log: string[] = [];
    const granted: string[][] = [];

    await loadPlugins([tracked("alpha", log), tracked("beta", log)], {
      grantCapabilities: (manifests) => {
        log.push("grant");
        granted.push(manifests.map((manifest) => manifest.id));
      },
    });

    // Exactly one grant, and it is the very first thing that happens.
    expect(log.filter((event) => event === "grant")).toHaveLength(1);
    expect(log[0]).toBe("grant");
    expect(log).toEqual([
      "grant",
      "import:alpha",
      "activate:alpha",
      "import:beta",
      "activate:beta",
    ]);
    expect(granted).toEqual([["alpha", "beta"]]);
  });

  it("is called even when there is nothing to grant", async () => {
    // The host still needs to seal. Skipping the call because the list is empty
    // would leave the capability table open for the life of the process.
    const granted: (readonly string[])[] = [];
    await loadPlugins([], {
      grantCapabilities: (manifests) => {
        granted.push(manifests.map((manifest) => manifest.id));
      },
    });
    expect(granted).toEqual([[]]);
  });

  it("does not grant capabilities to a plugin refused on its manifest", async () => {
    const log: string[] = [];
    let granted: readonly string[] = [];

    const registry = await loadPlugins(
      [
        pluginWith({ id: "Bad Id!" }, async () => {
          log.push("import:bad");
          return { activate: () => ({}) };
        }),
        tracked("good", log),
      ],
      {
        grantCapabilities: (manifests) => {
          granted = manifests.map((manifest) => manifest.id);
        },
      },
    );

    expect(granted).toEqual(["good"]);
    // And its module was never imported at all — a plugin with an invalid
    // manifest should not get to run an import side effect.
    expect(log).not.toContain("import:bad");
    expect(registry.refusals).toHaveLength(1);
  });

  it("grants only one of two plugins claiming the same id", async () => {
    let granted: readonly string[] = [];
    await loadPlugins([goodPlugin(), goodPlugin()], {
      grantCapabilities: (manifests) => {
        granted = manifests.map((manifest) => manifest.id);
      },
    });
    expect(granted).toEqual(["good"]);
  });

  it("still works with no capability hooks at all", async () => {
    const registry = await loadPlugins([goodPlugin()]);
    expect(registry.has("good")).toBe(true);
    expect(registry.refusals).toEqual([]);
  });
});

describe("capabilities are revoked when a plugin is refused after granting", () => {
  const revokeCases: readonly [string, DiscoveredPlugin][] = [
    [
      "the module fails to import",
      pluginWith(manifestFor("subject"), async () => {
        throw new Error("syntax error");
      }),
    ],
    [
      "activate throws",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => {
          throw new Error("boom");
        },
      })),
    ],
    ["there is no activate", pluginWith(manifestFor("subject"), async () => ({}))],
    [
      "a declared driver was never registered",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({ drivers: {} }),
      })),
    ],
    [
      "a driver is missing a method",
      pluginWith(manifestFor("subject"), async () => ({
        activate: () => ({
          drivers: { "subject-lights": stubDriver({ readState: undefined }) },
        }),
      })),
    ],
  ];

  it.each(revokeCases)("revokes when %s", async (_label, subject) => {
    // A live token for a plugin that never loaded is a grant with no owner.
    const revoked: string[] = [];
    const registry = await loadPlugins([subject, goodPlugin()], {
      grantCapabilities: () => undefined,
      revokeCapability: (pluginId) => {
        revoked.push(pluginId);
      },
    });
    expect(revoked).toEqual(["subject"]);
    expect(registry.has("good")).toBe(true);
  });

  it("does not revoke a plugin that loaded successfully", async () => {
    const revoked: string[] = [];
    await loadPlugins([goodPlugin()], {
      grantCapabilities: () => undefined,
      revokeCapability: (pluginId) => {
        revoked.push(pluginId);
      },
    });
    expect(revoked).toEqual([]);
  });

  it("awaits an async revoke", async () => {
    const revoked: string[] = [];
    await loadPlugins(
      [
        pluginWith(manifestFor("subject"), async () => {
          throw new Error("nope");
        }),
      ],
      {
        grantCapabilities: () => undefined,
        revokeCapability: async (pluginId) => {
          await Promise.resolve();
          revoked.push(pluginId);
        },
      },
    );
    expect(revoked).toEqual(["subject"]);
  });
});

describe("a failed grant is fatal for the whole load", () => {
  it("loads nothing and refuses every accepted plugin", async () => {
    // Continuing would mean activating plugins whose capabilities are in an
    // unknown state — worse than starting with no devices and a clear reason.
    const log: string[] = [];
    const registry = await loadPlugins([goodPlugin("alpha"), goodPlugin("beta")], {
      grantCapabilities: () => {
        log.push("grant");
        throw new Error("IPC unavailable");
      },
    });

    expect(registry.plugins).toEqual([]);
    expect(registry.refusals).toHaveLength(2);
    for (const refusal of registry.refusals) {
      expect(refusal.reason).toMatch(
        /capabilities could not be granted: IPC unavailable/,
      );
    }
    expect(log).toEqual(["grant"]);
  });

  it("treats a rejected promise the same way", async () => {
    const registry = await loadPlugins([goodPlugin()], {
      grantCapabilities: async () => Promise.reject(new Error("sealed already")),
    });
    expect(registry.plugins).toEqual([]);
    expect(registry.refusals[0]?.reason).toMatch(/sealed already/);
  });
});
