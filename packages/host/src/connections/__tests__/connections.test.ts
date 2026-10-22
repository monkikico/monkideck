/**
 * The connection list: parsing, storing, and restoring.
 *
 * Runs against `createMockTransport`'s host store, so the whole suite works with
 * no Tauri, no filesystem and no devices — the same property the driver tests
 * have, and for the same reason.
 *
 * The assertions worth reading first are the ones about what a record must
 * *not* contain: no secret, and no transport-specific field. Those two are what
 * make the file safe to keep and reusable for a Bluetooth device in v1.
 */

import { describe, expect, it, vi } from "vitest";

import type { ConnectOutcome, DriverPlugin, Result } from "@monkideck/plugin-api";

import { createMockTransport } from "../../transport/mock-transport.js";
import type { SecretsBackend } from "../../context.js";
import {
  CONNECTIONS_KEY,
  SCHEMA_VERSION,
  parseConnections,
  toFile,
} from "../schema.js";
import { createConnectionsStore } from "../store.js";
import { needsReRegistration, restoreConnections } from "../restore.js";
import type { StoredConnection } from "../schema.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const HUE_CONFIG = { ip: "192.0.2.20" } as const;

function record(overrides: Partial<StoredConnection> = {}): StoredConnection {
  return {
    id: "id-1",
    pluginId: "hue",
    driverId: "hue-light",
    label: "Studio bridge",
    config: { ...HUE_CONFIG },
    ...overrides,
  };
}

/** A store over the mock transport, with ids that do not move between runs. */
function storeWith(options: { secrets?: SecretsBackend } = {}) {
  const mock = createMockTransport();
  let next = 0;
  const store = createConnectionsStore(mock.hostStore, {
    ...(options.secrets ? { secrets: options.secrets } : {}),
    mintId: () => `id-${String(++next)}`,
  });
  return { mock, store };
}

const unwrap = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

/* -------------------------------------------------------------------------- */
/* Parsing                                                                    */
/* -------------------------------------------------------------------------- */

describe("parseConnections", () => {
  it("treats an absent file as the first run, not as an error", () => {
    for (const empty of [null, undefined]) {
      const parsed = parseConnections(empty);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.connections).toEqual([]);
    }
  });

  it("reads a file this version wrote", () => {
    const parsed = parseConnections(toFile([record()]));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.connections).toEqual([record()]);
  });

  it("refuses a file from a newer version rather than reading what it can", () => {
    // The one failure a user cannot recover from: parse leniently, write back,
    // and whatever the newer version added is gone.
    const parsed = parseConnections({
      version: SCHEMA_VERSION + 1,
      connections: [record()],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).toMatch(/newer version/);
      expect(parsed.reason).toMatch(/nothing has been changed/i);
    }
  });

  it("surfaces a malformed record instead of dropping it", () => {
    // A plugin downgrade can leave a record this version cannot read. Silently
    // discarding it looks exactly like the app losing a device for no reason.
    const parsed = parseConnections({
      version: SCHEMA_VERSION,
      connections: [record(), { id: "broken" }, record({ id: "id-3" })],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.connections.map((one) => one.id)).toEqual(["id-1", "id-3"]);
    expect(parsed.value.rejected).toHaveLength(1);
    expect(parsed.value.rejected[0]?.index).toBe(1);
  });

  it.each([
    [
      "missing",
      (one: StoredConnection) => {
        const { id: _dropped, ...rest } = one;
        return rest;
      },
    ],
    ["empty", (one: StoredConnection) => ({ ...one, id: "" })],
  ])("rejects a record whose id is %s", (_label, mangle) => {
    // An id is what `remove` and `rename` address. A record without one is not
    // merely untidy — it is unaddressable, and two of them would collide on the
    // duplicate check and be reported as duplicates, hiding the real cause.
    const parsed = parseConnections({
      version: SCHEMA_VERSION,
      connections: [mangle(record())],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.connections).toEqual([]);
    expect(parsed.value.rejected).toHaveLength(1);
  });

  it("rejects a duplicate id rather than making removal ambiguous", () => {
    const parsed = parseConnections({
      version: SCHEMA_VERSION,
      connections: [record(), record()],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.connections).toHaveLength(1);
    expect(parsed.value.rejected[0]?.reason).toMatch(/duplicate/);
  });

  it("rejects a config that is not serialisable", () => {
    // Reachable by hand-editing the file. A driver handed this would fail far
    // from the cause.
    const parsed = parseConnections({
      version: SCHEMA_VERSION,
      connections: [{ ...record(), config: { when: new Date(0) } }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.connections).toEqual([]);
    expect(parsed.value.rejected[0]?.reason).toMatch(/not serialisable/);
  });

  it.each([
    ["not an object", "connections"],
    ["missing a version", { connections: [] }],
    ["a version of zero", { version: 0, connections: [] }],
    ["connections that are not an array", { version: 1, connections: {} }],
  ])("refuses a file that is %s", (_label, raw) => {
    expect(parseConnections(raw).ok).toBe(false);
  });

  it("stamps this build's version when writing", () => {
    expect(toFile([]).version).toBe(SCHEMA_VERSION);
  });
});

/* -------------------------------------------------------------------------- */
/* The record's shape                                                         */
/* -------------------------------------------------------------------------- */

describe("what a stored record contains", () => {
  it("carries no transport-specific field", async () => {
    // The property that lets a Bluetooth connection be stored in v1 with no
    // migration: the host knows a plugin id and an opaque config, nothing about
    // how the device is reached.
    const { store } = storeWith();
    const saved = unwrap(
      await store.add({
        pluginId: "hue",
        driverId: "hue-light",
        label: "Studio bridge",
        config: HUE_CONFIG,
      }),
    );

    expect(Object.keys(saved).sort()).toEqual([
      "config",
      "driverId",
      "id",
      "label",
      "pluginId",
    ]);
    // The address is inside the plugin's own config, where only the driver
    // interprets it — not a column the host understands.
    expect(saved.config).toEqual(HUE_CONFIG);
  });

  it("mints its own id rather than borrowing the driver's connectionId", async () => {
    // A Key Light's connectionId is its address, which DHCP moves. Persisting
    // that as the identity would make a moved light read as a new device.
    const { store } = storeWith();
    const first = unwrap(
      await store.add({
        pluginId: "elgato",
        driverId: "key-light",
        label: "Desk",
        config: { ip: "192.0.2.10" },
      }),
    );
    expect(first.id).toBe("id-1");
    expect(first.id).not.toBe(first.config.ip);
  });
});

/* -------------------------------------------------------------------------- */
/* Storing                                                                    */
/* -------------------------------------------------------------------------- */

describe("the connections store", () => {
  it("persists across a fresh store over the same backend", async () => {
    // The whole point: a new process reads what the last one wrote.
    const mock = createMockTransport();
    const first = createConnectionsStore(mock.hostStore, { mintId: () => "id-1" });
    await first.add({
      pluginId: "hue",
      driverId: "hue-light",
      label: "Studio bridge",
      config: HUE_CONFIG,
    });

    const second = createConnectionsStore(mock.hostStore);
    const loaded = unwrap(await second.load());
    expect(loaded.connections).toHaveLength(1);
    expect(loaded.connections[0]?.label).toBe("Studio bridge");
    expect(loaded.connections[0]?.config).toEqual(HUE_CONFIG);
  });

  it("writes to the host namespace, not to any plugin's", async () => {
    const { mock, store } = storeWith();
    await store.add({
      pluginId: "hue",
      driverId: "hue-light",
      label: "Studio bridge",
      config: HUE_CONFIG,
    });

    expect([...mock.hostData.keys()]).toEqual([CONNECTIONS_KEY]);
    // A plugin reading its own namespace must not find the connection list.
    expect([...mock.storeData.keys()]).toEqual([]);
  });

  it("keeps the order connections were added in", async () => {
    const { store } = storeWith();
    for (const label of ["one", "two", "three"]) {
      await store.add({ pluginId: "fake", driverId: "fake-lights", label, config: {} });
    }
    const loaded = unwrap(await store.load());
    expect(loaded.connections.map((one) => one.label)).toEqual(["one", "two", "three"]);
  });

  it("removes by id and leaves the rest", async () => {
    const { store } = storeWith();
    const a = unwrap(
      await store.add({
        pluginId: "fake",
        driverId: "fake-lights",
        label: "a",
        config: {},
      }),
    );
    await store.add({
      pluginId: "fake",
      driverId: "fake-lights",
      label: "b",
      config: {},
    });

    expect((await store.remove(a.id)).ok).toBe(true);
    const loaded = unwrap(await store.load());
    expect(loaded.connections.map((one) => one.label)).toEqual(["b"]);
  });

  it("treats removing something already gone as success", async () => {
    // A teardown path should not have to check first.
    const { store } = storeWith();
    expect((await store.remove("never-existed")).ok).toBe(true);
  });

  it("renames, and refuses to rename what it does not have", async () => {
    const { store } = storeWith();
    const saved = unwrap(
      await store.add({
        pluginId: "fake",
        driverId: "fake-lights",
        label: "old",
        config: {},
      }),
    );

    expect((await store.rename(saved.id, "new")).ok).toBe(true);
    expect(unwrap(await store.load()).connections[0]?.label).toBe("new");

    const missing = await store.rename("nope", "x");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.kind).toBe("contract");
  });

  it("passes a failing backend through instead of pretending to have saved", async () => {
    const mock = createMockTransport({
      storeError: { kind: "transport", message: "disk full", retryable: false },
    });
    const store = createConnectionsStore(mock.hostStore);
    const added = await store.add({
      pluginId: "fake",
      driverId: "fake-lights",
      label: "a",
      config: {},
    });
    expect(added.ok).toBe(false);
    if (!added.ok) expect(added.error.kind).toBe("transport");
  });
});

/* -------------------------------------------------------------------------- */
/* Secrets                                                                    */
/* -------------------------------------------------------------------------- */

describe("secrets at registration", () => {
  // No shipped plugin declares a secret field — Hue's key is issued by pairing
  // and Elgato has no credential — so this path is exercised only here.

  function secretsBackend() {
    const written: { pluginId: string; key: string; value: string }[] = [];
    const backend: SecretsBackend = {
      get: async () => ({ ok: true, value: null }),
      set: async (pluginId, key, value) => {
        written.push({ pluginId, key, value });
        return { ok: true, value: undefined };
      },
      delete: async () => ({ ok: true, value: undefined }),
    };
    return { backend, written };
  }

  it("sends a secret to the keychain and never to the record", async () => {
    const { backend, written } = secretsBackend();
    const { mock, store } = storeWith({ secrets: backend });

    const saved = unwrap(
      await store.add({
        pluginId: "acme",
        driverId: "acme-light",
        label: "Lamp",
        config: { host: "192.0.2.30" },
        secrets: { token: "s3cr3t-value" },
      }),
    );

    // In the plugin's own keychain namespace, keyed by the field's own key.
    expect(written).toEqual([
      { pluginId: "acme", key: "token", value: "s3cr3t-value" },
    ]);
    // And nowhere in what was written to disk.
    expect(JSON.stringify(saved)).not.toContain("s3cr3t-value");
    expect(JSON.stringify([...mock.hostData])).not.toContain("s3cr3t-value");
  });

  it("refuses loudly when there is nowhere to put a secret", async () => {
    // The alternative is a connection that registers successfully and then
    // cannot authenticate, with nothing to point at.
    const { store } = storeWith();
    const added = await store.add({
      pluginId: "acme",
      driverId: "acme-light",
      label: "Lamp",
      config: {},
      secrets: { token: "s3cr3t-value" },
    });
    expect(added.ok).toBe(false);
    if (!added.ok) expect(added.error.kind).toBe("contract");
  });

  it("does not write a record when the keychain write fails", async () => {
    // A record whose credential failed to save is a connection that looks fine
    // and is not.
    const backend: SecretsBackend = {
      get: async () => ({ ok: true, value: null }),
      set: async () => ({
        ok: false,
        error: { kind: "transport", message: "keychain locked", retryable: false },
      }),
      delete: async () => ({ ok: true, value: undefined }),
    };
    const { mock, store } = storeWith({ secrets: backend });

    const added = await store.add({
      pluginId: "acme",
      driverId: "acme-light",
      label: "Lamp",
      config: {},
      secrets: { token: "s3cr3t-value" },
    });
    expect(added.ok).toBe(false);
    expect([...mock.hostData.keys()]).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Restoring                                                                  */
/* -------------------------------------------------------------------------- */

describe("restoreConnections", () => {
  function driverReturning(outcome: Result<ConnectOutcome>): {
    driver: DriverPlugin;
    connect: ReturnType<typeof vi.fn>;
  } {
    const connect = vi.fn(async () => outcome);
    return { driver: { connect } as unknown as DriverPlugin, connect };
  }

  const connected: Result<ConnectOutcome> = {
    ok: true,
    value: { status: "connected", connectionId: "AAAA", devices: [] },
  };

  it("re-runs the driver's own connect, so verification happens every launch", async () => {
    // The property that makes persistence safe: Hue re-reads its bridge ID
    // before sending its key. A shortcut here would be a shortcut around the
    // only identity check there is.
    const { driver, connect } = driverReturning(connected);
    const outcomes = await restoreConnections([record()], () => driver);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(HUE_CONFIG);
    expect(outcomes[0]?.result.ok).toBe(true);
  });

  it("restores sequentially, not all at once", async () => {
    // Four requests per Hue restore against a bridge that tolerates about ten
    // commands a second: three in parallel are over budget before a light has
    // been polled. Task 14 owns the real throttle.
    let inFlight = 0;
    let peak = 0;
    const driver = {
      connect: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return connected;
      },
    } as unknown as DriverPlugin;

    await restoreConnections(
      [record({ id: "a" }), record({ id: "b" }), record({ id: "c" })],
      () => driver,
    );
    expect(peak).toBe(1);
  });

  it("keeps going when one connection fails", async () => {
    // One unreachable light must not stop the other five.
    const failing = {
      connect: async () => ({
        ok: false as const,
        error: { kind: "transport" as const, message: "unreachable", retryable: true },
      }),
    } as unknown as DriverPlugin;
    const { driver: working } = driverReturning(connected);

    const outcomes = await restoreConnections(
      [record({ id: "a", pluginId: "elgato" }), record({ id: "b" })],
      (pluginId) => (pluginId === "elgato" ? failing : working),
    );

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]?.result.ok).toBe(false);
    expect(outcomes[1]?.result.ok).toBe(true);
  });

  it("keeps a connection whose plugin is not loaded, and says so", async () => {
    // A plugin refused at load, or removed between runs. Deleting the user's
    // connection because of it would be the wrong repair.
    const outcomes = await restoreConnections([record()], () => undefined);
    expect(outcomes[0]?.result.ok).toBe(false);
    if (outcomes[0]?.result.ok === false) {
      expect(outcomes[0].result.error.kind).toBe("contract");
      expect(outcomes[0].result.error.message).toMatch(/not loaded/);
      expect(outcomes[0].result.error.message).toMatch(/kept/);
    }
  });

  it("reports pending as needing re-registration, not as success", async () => {
    // The one outcome that is `ok: true` and still did not restore.
    const { driver } = driverReturning({
      ok: true,
      value: { status: "pending", reason: "Waiting for the link button" },
    });
    const outcomes = await restoreConnections([record()], () => driver);

    expect(outcomes[0]?.result.ok).toBe(true);
    expect(needsReRegistration(outcomes[0] as never)).toBe(true);
  });

  it("reports an auth failure as needing re-registration", async () => {
    const driver = {
      connect: async () => ({
        ok: false as const,
        error: {
          kind: "auth" as const,
          message: "this bridge no longer accepts our application key",
          retryable: false,
        },
      }),
    } as unknown as DriverPlugin;
    const outcomes = await restoreConnections([record()], () => driver);
    expect(needsReRegistration(outcomes[0] as never)).toBe(true);
  });

  it("does not report an ordinary failure as needing re-registration", async () => {
    // An unplugged light is not a pairing problem, and offering "re-pair" for it
    // would send the user to do something that cannot help.
    const driver = {
      connect: async () => ({
        ok: false as const,
        error: { kind: "transport" as const, message: "unreachable", retryable: true },
      }),
    } as unknown as DriverPlugin;
    const outcomes = await restoreConnections([record()], () => driver);
    expect(needsReRegistration(outcomes[0] as never)).toBe(false);
  });

  it("restores nothing when there is nothing stored", async () => {
    expect(await restoreConnections([], () => undefined)).toEqual([]);
  });
});
