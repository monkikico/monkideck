/**
 * The wiring, exercised against a real plugin and a real store.
 *
 * `plugin-fake` rather than a hand-written stub: it is the contract-conformance
 * driver, so a test that passes here has been through the same guard wrappers,
 * the same normalisation and the same store transitions a shipped driver is.
 * A stub would be checking that this file calls the functions it obviously
 * calls.
 *
 * Discovery is injected. `discoverBundledPlugins` uses `import.meta.glob`, and
 * letting it run would load every plugin in the repo — including two that want
 * HTTP — to test a file that has nothing to do with which plugins exist.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDevicesStore, type DiscoveredPlugin } from "@monkideck/host";

/**
 * The store handle, without importing zustand.
 *
 * `apps/desktop` does not depend on zustand — the host does, and hands back a
 * store. Naming its type by inference keeps it that way; adding the dependency
 * to spell `StoreApi<DevicesStore>` would be a dependency added for a type
 * annotation in a test.
 */
type DevicesHandle = ReturnType<typeof createDevicesStore>;

import {
  createSession,
  launch,
  resetLaunch,
  publishConnected,
  restoreAll,
  startup,
  type Session,
} from "../session";

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");

function manifestOf(directory: string): unknown {
  return JSON.parse(
    readFileSync(join(ROOT, "packages", "plugins", directory, "manifest.json"), "utf8"),
  );
}

const fakePlugin = (): DiscoveredPlugin => ({
  source: "packages/plugins/fake",
  manifest: manifestOf("fake"),
  load: () => import("@monkideck/plugin-fake"),
});

const discover = () => [fakePlugin()];

const FAKE = { pluginId: "fake", driverId: "fake-lights" };

async function browserSession(): Promise<Session> {
  return createSession({ transportKind: "browser", discover });
}

/** Register one connection the way the add-connection screen would. */
async function addConnection(
  session: Session,
  config: Record<string, number> = { deviceCount: 3 },
) {
  const added = await session.connections.add({
    ...FAKE,
    label: "Fake Devices",
    config,
  });
  expect(added.ok).toBe(true);
  return added;
}

describe("createSession", () => {
  it("loads the discovered plugins and exposes their drivers", async () => {
    const session = await browserSession();
    expect(session.transportKind).toBe("browser");
    expect(session.refusals).toEqual([]);
    expect(session.registry.driverEntries.map((entry) => entry.driverId)).toEqual([
      "fake-lights",
    ]);
  });

  it("gives the picker a display name to render, not an id", async () => {
    // The add screen shows `displayName` and hands the ids straight back, which
    // is what keeps the plugin list out of the view layer.
    const session = await browserSession();
    expect(session.registry.driverEntries[0]?.displayName).toBe("Fake Devices");
  });

  it("reports a plugin it refused rather than dropping it", async () => {
    const session = await createSession({
      transportKind: "browser",
      discover: () => [
        {
          source: "packages/plugins/broken",
          manifest: { id: "broken" },
          load: () => Promise.resolve({}),
        },
      ],
    });
    expect(session.refusals).toHaveLength(1);
    expect(session.refusals[0]?.source).toBe("packages/plugins/broken");
  });
});

describe("restoreAll", () => {
  let session: Session;
  let devices: DevicesHandle;

  beforeEach(async () => {
    session = await browserSession();
    devices = createDevicesStore();
  });

  it("puts a restored connection's devices into the store", async () => {
    await addConnection(session);
    const report = await restoreAll(session, devices.getState());

    expect(report.rejected).toEqual([]);
    expect(report.outcomes).toHaveLength(1);
    expect(devices.getState().order).toHaveLength(3);
  });

  it("keys devices by the connection id the driver chose at connect", async () => {
    // Not by the stored record's id. A Hue bridge that changes address must not
    // read as a new connection, and the driver owns that identity.
    await addConnection(session, { deviceCount: 1 });
    await restoreAll(session, devices.getState());

    const [id] = devices.getState().order;
    const entry = devices.getState().byId[id ?? ""];
    expect(entry?.descriptor.connectionId).toMatch(/^fake-/);
    expect(entry?.descriptor.pluginId).toBe("fake");
  });

  it("starts every device unread rather than inventing a state", async () => {
    await addConnection(session, { deviceCount: 1 });
    await restoreAll(session, devices.getState());
    const [id] = devices.getState().order;
    expect(devices.getState().byId[id ?? ""]?.status).toBe("unknown");
  });

  it("reports a connection that would not restore, and keeps going", async () => {
    await addConnection(session, { deviceCount: 1 });
    await session.connections.add({
      ...FAKE,
      label: "Broken",
      config: { deviceCount: 1, failOperation: "connect", failKind: "auth" },
    });

    const report = await restoreAll(session, devices.getState());
    expect(report.outcomes).toHaveLength(2);
    expect(report.outcomes.filter((outcome) => outcome.result.ok)).toHaveLength(1);
    // The one that worked is still in the store.
    expect(devices.getState().order).toHaveLength(1);
  });

  it("publishes nothing for a connection that is still pending", async () => {
    // A pending connect has no devices to report, so syncing it would *remove*
    // whatever that connection had — a restore that looks like a disconnect.
    await addConnection(session, { deviceCount: 2, pendingAttempts: 5 });
    const report = await restoreAll(session, devices.getState());
    expect(report.outcomes[0]?.result.ok).toBe(true);
    expect(devices.getState().order).toEqual([]);
  });
});

describe("publishConnected", () => {
  it("leaves a connection's devices alone when it comes back pending", async () => {
    // A pending connect reports no devices and, by the shape of
    // `ConnectOutcome`, no connection id either — so nothing can be published
    // under one. Stated directly rather than only through `restoreAll`, where
    // "published an empty list" and "published nothing" look identical.
    const isolated = await browserSession();
    const store = createDevicesStore();
    await addConnection(isolated, { deviceCount: 2 });
    await restoreAll(isolated, store.getState());
    expect(store.getState().order).toHaveLength(2);

    publishConnected(
      isolated,
      {
        id: "record-1",
        pluginId: FAKE.pluginId,
        driverId: FAKE.driverId,
        label: "Fake Devices",
        config: {},
      },
      { ok: true, value: { status: "pending", reason: "waiting" } },
      store.getState(),
    );

    expect(store.getState().order).toHaveLength(2);
  });
});

describe("startup", () => {
  afterEach(() => {
    resetLaunch();
  });

  it("collects refusals and restore failures into one list", async () => {
    const devices = createDevicesStore();
    const result = await startup(devices.getState(), {
      transportKind: "browser",
      discover: () => [
        fakePlugin(),
        {
          source: "packages/plugins/broken",
          manifest: { id: "broken" },
          load: () => Promise.resolve({}),
        },
      ],
    });
    expect(result.problems.some((line) => line.includes("did not load"))).toBe(true);
  });

  it("launches once, however many times it is called", async () => {
    // React StrictMode runs mount effects twice in development. Under Tauri the
    // second launch would try to grant into a sealed capability table and every
    // plugin would be refused, so this is load-bearing rather than tidy.
    const devices = createDevicesStore();
    const first = launch(devices.getState(), { transportKind: "browser", discover });
    const second = launch(devices.getState(), { transportKind: "browser", discover });
    expect(first).toBe(second);
    await first;
  });

  it("can be reset, so tests are not sharing one app", async () => {
    const devices = createDevicesStore();
    const first = launch(devices.getState(), { transportKind: "browser", discover });
    await first;
    resetLaunch();
    const second = launch(devices.getState(), { transportKind: "browser", discover });
    expect(second).not.toBe(first);
    await second;
  });
});
