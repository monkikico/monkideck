import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  ConnectionConfig,
  DriverPlugin,
  PluginErrorKind,
  PluginManifest,
} from "@monkideck/plugin-api";
import { PLUGIN_API_VERSION } from "@monkideck/plugin-api";
import { FAKE_DRIVER_ID, activate, createFakeDriver, deactivate } from "../index.js";
import { createMockContext, type MockContext } from "./mock-context.js";

/**
 * Conformance suite for the first real implementation of the plugin contract.
 *
 * These tests are as much about the contract as about the fake driver. Where a
 * test looks awkward to write, that is a signal about the contract, not about
 * the fake.
 */

const PKG_ROOT = join(import.meta.dirname, "..", "..");

function manifest(): PluginManifest {
  return JSON.parse(
    readFileSync(join(PKG_ROOT, "manifest.json"), "utf8"),
  ) as PluginManifest;
}

async function connectDriver(
  driver: DriverPlugin,
  config: ConnectionConfig = {},
): Promise<{ connectionId: string; deviceKeys: string[] }> {
  const result = await driver.connect(config);
  if (!result.ok) throw new Error(`connect failed: ${result.error.message}`);
  if (result.value.status !== "connected") {
    throw new Error(`expected connected, got ${result.value.status}`);
  }
  return {
    connectionId: result.value.connectionId,
    deviceKeys: result.value.devices.map((d) => d.key),
  };
}

let mock: MockContext;
let driver: DriverPlugin;

beforeEach(() => {
  mock = createMockContext();
  driver = createFakeDriver(mock.ctx);
});

/* -------------------------------------------------------------------------- */

describe("manifest", () => {
  it("declares the api version this build implements", () => {
    expect(manifest().apiVersion).toBe(PLUGIN_API_VERSION);
  });

  it("declares exactly the driver the module registers", async () => {
    const exports = await activate(mock.ctx);
    expect(Object.keys(exports.drivers ?? {})).toEqual(manifest().contributes.drivers);
    expect(manifest().contributes.drivers).toEqual([FAKE_DRIVER_ID]);
  });

  it("declares store and secrets but NOT http", () => {
    const caps = manifest().capabilities;
    expect(caps.store).toBe(true);
    expect(caps.secrets).toBe(true);
    // A synthetic device has no network. Declaring http anyway would grant a
    // capability the plugin has no use for — the opposite of least privilege.
    expect(caps.http).toBeUndefined();
    expect(caps.mdns).toBeUndefined();
    expect(caps.bluetooth).toBeUndefined();
  });

  it("does not receive an http capability it never declared", () => {
    expect(mock.ctx.http).toBeUndefined();
  });
});

describe("configSchema", () => {
  it("is renderable by the host: every field key is unique", () => {
    const keys = driver.configSchema.steps
      .filter((s) => s.kind === "form")
      .flatMap((s) => s.fields.map((f) => f.key));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("pairs every pattern with a message the host can show", () => {
    const textFields = driver.configSchema.steps
      .filter((s) => s.kind === "form")
      .flatMap((s) => s.fields)
      .filter((f) => f.kind === "text");
    for (const field of textFields) {
      if (field.pattern) expect(field.patternMessage).toBeTruthy();
    }
  });

  it("declares an awaitAction step with a bounded timeout", () => {
    const wait = driver.configSchema.steps.find((s) => s.kind === "awaitAction");
    expect(wait).toBeDefined();
    if (wait?.kind !== "awaitAction") throw new Error("unreachable");
    expect(wait.pollIntervalMs).toBeGreaterThan(0);
    expect(wait.timeoutMs).toBeGreaterThan(wait.pollIntervalMs);
  });
});

describe("topology", () => {
  it("yields one device per connection when asked (Elgato-shaped)", async () => {
    const { deviceKeys } = await connectDriver(driver, { deviceCount: 1 });
    expect(deviceKeys).toEqual(["dimmer"]);
  });

  it("yields many devices from one connection (Hue-bridge-shaped)", async () => {
    const { deviceKeys } = await connectDriver(driver, { deviceCount: 3 });
    expect(deviceKeys).toEqual(["dimmer", "warm", "rgb"]);
  });

  it("gives each connection a distinct id", async () => {
    const a = await connectDriver(driver);
    const b = await connectDriver(driver);
    expect(a.connectionId).not.toBe(b.connectionId);
  });
});

describe("supports permutations", () => {
  it("covers brightness-only, brightness+ct, and brightness+ct+colour", async () => {
    const { connectionId } = await connectDriver(driver, { deviceCount: 3 });
    const listed = await driver.listDevices(connectionId);
    if (!listed.ok) throw new Error("listDevices failed");

    const byKey = new Map(listed.value.map((d) => [d.key, d.supports]));

    expect(byKey.get("dimmer")).toEqual({ brightness: true, color: false });
    expect(byKey.get("warm")).toEqual({
      brightness: true,
      ct: { minK: 2900, maxK: 7000 },
      color: false,
    });
    expect(byKey.get("rgb")).toEqual({
      brightness: true,
      ct: { minK: 2000, maxK: 6500 },
      color: true,
    });
  });
});

describe("pending flow (the link-button substitute)", () => {
  it("returns pending until the configured attempts elapse, then connects", async () => {
    const config: ConnectionConfig = { pendingAttempts: 2, deviceCount: 1 };

    const first = await driver.connect(config);
    const second = await driver.connect(config);
    const third = await driver.connect(config);

    if (!first.ok || !second.ok || !third.ok) throw new Error("unexpected Err");
    expect(first.value.status).toBe("pending");
    expect(second.value.status).toBe("pending");
    expect(third.value.status).toBe("connected");
  });

  it("writes its credential to secrets, never to the store", async () => {
    await connectDriver(driver, { deviceCount: 1 });
    expect([...mock.secretsData.keys()]).toEqual(["fake::pairing-token"]);
    // The store may hold device state, but must never hold the credential.
    const storeBlob = JSON.stringify([...mock.storeData.values()]);
    expect(storeBlob).not.toContain("fake-token");
  });
});

describe("read and apply", () => {
  it("round-trips a patch through applyState and readState", async () => {
    const { connectionId } = await connectDriver(driver, { deviceCount: 3 });
    const ref = { connectionId, key: "rgb" };

    const applied = await driver.applyState(ref, { on: true, brightness: 0.25 });
    if (!applied.ok) throw new Error("applyState failed");
    expect(applied.value.brightness).toBe(0.25);

    const read = await driver.readState(ref);
    if (!read.ok) throw new Error("readState failed");
    expect(read.value).toEqual(applied.value);
  });

  it("returns what the device did, not an echo of the request", async () => {
    const { connectionId } = await connectDriver(driver, { deviceCount: 3 });

    // Brightness above the range clamps rather than being accepted or rejected.
    const bright = await driver.applyState(
      { connectionId, key: "dimmer" },
      { brightness: 5 },
    );
    if (!bright.ok) throw new Error("applyState failed");
    expect(bright.value.brightness).toBe(1);

    // Kelvin outside the device's advertised range clamps to that range.
    const warm = await driver.applyState(
      { connectionId, key: "warm" },
      { color: { mode: "ct", kelvin: 99_000 } },
    );
    if (!warm.ok) throw new Error("applyState failed");
    expect(warm.value.color).toEqual({ mode: "ct", kelvin: 7000 });
  });

  it("refuses a mode the device does not support, as a device error", async () => {
    const { connectionId } = await connectDriver(driver, { deviceCount: 3 });

    const colourOnWhite = await driver.applyState(
      { connectionId, key: "warm" },
      { color: { mode: "hsv", h: 120, s: 1, v: 1 } },
    );
    expect(colourOnWhite.ok).toBe(false);
    if (colourOnWhite.ok) throw new Error("unreachable");
    expect(colourOnWhite.error.kind).toBe("device");

    const ctOnDimmer = await driver.applyState(
      { connectionId, key: "dimmer" },
      { color: { mode: "ct", kelvin: 4000 } },
    );
    expect(ctOnDimmer.ok).toBe(false);
  });

  it("persists state across a reconnect via the store", async () => {
    const first = await connectDriver(driver, { deviceCount: 1 });
    await driver.applyState(
      { connectionId: first.connectionId, key: "dimmer" },
      { on: true, brightness: 0.42 },
    );

    // The value must be in the backing store, not just in driver memory —
    // otherwise the read-back below could pass on in-process state alone and
    // prove nothing about persistence.
    expect(JSON.stringify([...mock.storeData.values()])).toContain("0.42");

    // A fresh driver over the same backing store, as a restart would be.
    const restarted = createFakeDriver(mock.ctx);
    const again = await restarted.connect({ deviceCount: 1 });
    if (!again.ok || again.value.status !== "connected")
      throw new Error("reconnect failed");

    // This test depends on the restarted driver deriving the same store key,
    // which today follows from connection ids being allocated per driver
    // instance. Asserted rather than assumed: if the id scheme changes, this
    // fails loudly instead of silently stopping testing persistence.
    expect(again.value.connectionId).toBe(first.connectionId);

    const read = await restarted.readState({
      connectionId: again.value.connectionId,
      key: "dimmer",
    });
    if (!read.ok) throw new Error("readState failed");
    // Initial state for "dimmer" is 0.5, so 0.42 can only come from the store.
    expect(read.value.brightness).toBe(0.42);
  });
});

describe("failure injection", () => {
  const kinds: readonly PluginErrorKind[] = [
    "transport",
    "auth",
    "device",
    "capability-denied",
    "contract",
  ];

  for (const kind of kinds) {
    it(`can fail connect with kind "${kind}"`, async () => {
      const result = await driver.connect({ failOperation: "connect", failKind: kind });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.kind).toBe(kind);
      expect(result.error.message).toBeTruthy();
    });
  }

  it("can fail each operation independently", async () => {
    for (const op of ["list", "read", "apply"] as const) {
      const fresh = createFakeDriver(createMockContext().ctx);
      const { connectionId } = await connectDriver(fresh, {
        deviceCount: 1,
        failOperation: op,
        failKind: "transport",
      });
      const ref = { connectionId, key: "dimmer" };

      const result =
        op === "list"
          ? await fresh.listDevices(connectionId)
          : op === "read"
            ? await fresh.readState(ref)
            : await fresh.applyState(ref, { on: true });

      expect(result.ok, `${op} should have failed`).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.kind).toBe("transport");
      expect(result.error.retryable).toBe(true);
    }
  });

  it("reports an unknown connection as a contract error", async () => {
    const result = await driver.readState({ connectionId: "nope", key: "dimmer" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("contract");
  });

  it("reports an unknown device as a device error with a 404", async () => {
    const { connectionId } = await connectDriver(driver, { deviceCount: 1 });
    const result = await driver.readState({ connectionId, key: "does-not-exist" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("device");
    expect(result.error.status).toBe(404);
  });

  it("tolerates disconnecting an unknown connection", async () => {
    const result = await driver.disconnect("never-existed");
    expect(result.ok).toBe(true);
  });
});

describe("latency", () => {
  it("is injected, never scheduled by the plugin", async () => {
    const waited: number[] = [];
    const spy = createFakeDriver(mock.ctx, async (ms) => {
      waited.push(ms);
    });

    await connectDriver(spy, { deviceCount: 1, latencyMs: 250 });
    expect(waited).toEqual([250]);
  });

  it("defaults to instant, so tests need no fake timers", async () => {
    const { connectionId } = await connectDriver(driver, {
      deviceCount: 1,
      latencyMs: 9999,
    });
    // Would hang for ~10s if the driver actually slept.
    const read = await driver.readState({ connectionId, key: "dimmer" });
    expect(read.ok).toBe(true);
  });
});

describe("observability", () => {
  it("logs through ctx.log rather than the console", async () => {
    await connectDriver(driver, { deviceCount: 2 });
    expect(mock.logs.some((l) => l.level === "info")).toBe(true);
  });

  it("never logs the credential", async () => {
    await connectDriver(driver, { deviceCount: 1 });
    expect(JSON.stringify(mock.logs)).not.toContain("fake-token");
  });
});

describe("lifecycle", () => {
  it("exposes a deactivate that does not throw", () => {
    expect(() => deactivate()).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* Boundary: the plugin imports only the contract                             */
/* -------------------------------------------------------------------------- */

describe("import boundary", () => {
  it("imports nothing but @monkideck/plugin-api", () => {
    const srcDir = join(PKG_ROOT, "src");
    const files = readdirSync(srcDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".ts"))
      .map((e) => join(srcDir, e.name));

    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    const importRe = /^\s*(?:import|export)[^'"]*from\s*["']([^"']+)["']/gm;

    for (const file of files) {
      for (const [, spec] of readFileSync(file, "utf8").matchAll(importRe)) {
        if (!spec) continue;
        const allowed = spec.startsWith(".") || spec === "@monkideck/plugin-api";
        if (!allowed) offenders.push(`${file.replace(PKG_ROOT, "")} -> ${spec}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("declares only the contract as a dependency", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["@monkideck/plugin-api"]);
  });
});
