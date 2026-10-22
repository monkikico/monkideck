/**
 * Wiring the host into the app.
 *
 * Everything below this line has been testable without a window since task 5;
 * this is the first file that assembles it into a running program. It does four
 * things and stops: choose a transport, load the bundled plugins, open the
 * connections store, and hand back the pieces the views need.
 *
 * # Two transports, one seam
 *
 * Under Tauri the real IPC transport is used. In a plain browser — `pnpm dev`,
 * or a Vitest run — there is no IPC bridge, so the mock transport stands in.
 * That is not a testing convenience bolted on: it is the mode plan task 13 asks
 * for by name ("demoed against plugin-fake with no hardware present"), and
 * `plugin-fake` needs only `store` and `secrets`, both of which the mock backs.
 *
 * A driver that wants real HTTP will fail in browser mode, and should: the mock
 * answers recorded fixtures only, so an unmatched request is reported as a
 * missing fixture rather than quietly reaching the network.
 *
 * # Timing lives in the coordinator, not here
 *
 * No polling, no rate limiting, no retry in this file — those belong to
 * `@monkideck/host`'s coordinator, and inventing a second version here is how a
 * project ends up with two throttles that disagree.
 *
 * This file used to carry `readDevice` and `applyToDevice`: unthrottled one-shot
 * calls that the panel drove directly, written before there was a coordinator to
 * hand them to. They are gone. Keeping them would have left a second write path
 * that skipped the debounce and the per-connection limiter, which is the exact
 * failure the paragraph above describes — and both were reimplemented inside the
 * coordinator anyway, so they were also a duplicate.
 *
 * What replaces them is `session.coordinator`. Adopting a connection with
 * `adopt` starts its poll loop, and `coordinator.apply` is the only way a device
 * is written to.
 */

import {
  createConnectionsStore,
  createCoordinator,
  createMockTransport,
  createTauriTransport,
  devicesStore,
  discoverBundledPlugins,
  isTauriAvailable,
  loadPlugins,
  restoreConnections,
  type ConnectionsStore,
  type Coordinator,
  type DeviceStoreHandle,
  type DeviceOrigin,
  type DevicesActions,
  type DiscoveredPlugin,
  type HostStoreBackend,
  type PluginRefusal,
  type PluginRegistry,
  type RestoreOutcome,
  type StoredConnection,
} from "@monkideck/host";
import type { CapabilityBackends } from "@monkideck/host";
import type { DriverDevice, PluginManifest } from "@monkideck/plugin-api";

export type TransportKind = "tauri" | "browser";

export type Session = {
  readonly registry: PluginRegistry;
  readonly connections: ConnectionsStore;
  readonly transportKind: TransportKind;
  /**
   * Owns every timer that touches a driver.
   *
   * Constructed here rather than in a component because it holds the poll
   * loops: one per connection, for the life of the window. A coordinator per
   * mount would restart them on every re-render.
   */
  readonly coordinator: Coordinator;
  /** Plugins that would not load. Shown once, at the top of the panel. */
  readonly refusals: readonly PluginRefusal[];
};

export type CreateSessionOptions = {
  /** Injected by tests. Production discovers the bundled plugins. */
  readonly discover?: () => readonly DiscoveredPlugin[];
  /** Forces a transport. Production detects one. */
  readonly transportKind?: TransportKind;
  /**
   * The device store the coordinator reads and writes. Defaults to the app's.
   *
   * Injected only by tests, which need an isolated store — the coordinator
   * polls whatever it is given, and two tests sharing the module singleton
   * would poll each other's devices.
   */
  readonly devices?: DeviceStoreHandle;
};

type Transport = {
  readonly backends: CapabilityBackends;
  readonly hostStore: HostStoreBackend;
  /**
   * Absent in browser mode, and absent rather than a no-op: the loader treats a
   * present hook as a grant that happened, and one that quietly did nothing
   * would be the "capability that appears to work but does not" the manifest
   * warns about, one layer up.
   */
  readonly grantCapabilities?: (manifests: readonly PluginManifest[]) => Promise<void>;
  readonly revokeCapability?: (pluginId: string) => Promise<void>;
};

function buildTransport(kind: TransportKind): Transport {
  if (kind === "browser") {
    // No `grantCapabilities`: the ACL table lives in Rust, and in browser mode
    // there is no Rust. Passing an empty stand-in would be worse than omitting
    // it — the loader would report a grant that never happened.
    const mock = createMockTransport();
    return { backends: mock.backends, hostStore: mock.hostStore };
  }
  const tauri = createTauriTransport();
  return {
    backends: tauri.backends,
    hostStore: tauri.hostStore,
    grantCapabilities: (manifests) => tauri.grantCapabilities(manifests),
    revokeCapability: (pluginId) => tauri.revokeCapability(pluginId),
  };
}

export async function createSession(
  options: CreateSessionOptions = {},
): Promise<Session> {
  const transportKind =
    options.transportKind ?? (isTauriAvailable() ? "tauri" : "browser");
  const transport = buildTransport(transportKind);

  const registry = await loadPlugins(options.discover?.() ?? discoverBundledPlugins(), {
    backends: transport.backends,
    ...(transport.grantCapabilities
      ? { grantCapabilities: transport.grantCapabilities }
      : {}),
    ...(transport.revokeCapability
      ? { revokeCapability: transport.revokeCapability }
      : {}),
  });

  const connections = createConnectionsStore(transport.hostStore, {
    ...(transport.backends.secrets ? { secrets: transport.backends.secrets } : {}),
  });

  const coordinator = createCoordinator({
    devices: options.devices ?? devicesStore,
    resolveDriver: (pluginId, driverId) => registry.driver(pluginId, driverId),
  });

  return {
    registry,
    connections,
    coordinator,
    transportKind,
    refusals: registry.refusals,
  };
}

/* -------------------------------------------------------------------------- */
/* Launch                                                                      */
/* -------------------------------------------------------------------------- */

export type RestoreReport = {
  readonly outcomes: readonly RestoreOutcome[];
  /** Connections whose records could not be read at all. */
  readonly rejected: readonly string[];
};

/**
 * Reconnect everything the user registered, and publish what came back.
 *
 * Sequential because `restoreConnections` is — see its header. The device sync
 * happens per outcome rather than at the end, so a panel with six connections
 * fills in as they arrive instead of staying empty until the slowest one
 * answers.
 */
export async function restoreAll(
  session: Session,
  devices: DevicesActions,
): Promise<RestoreReport> {
  const stored = await session.connections.load();
  if (!stored.ok) {
    return { outcomes: [], rejected: [stored.error.message] };
  }

  const outcomes = await restoreConnections(stored.value.connections, (pluginId, id) =>
    session.registry.driver(pluginId, id),
  );

  for (const outcome of outcomes) {
    publishConnected(session, outcome.connection, outcome.result, devices);
  }

  return {
    outcomes,
    rejected: stored.value.rejected.map(
      (record) => `record ${String(record.index + 1)}: ${record.reason}`,
    ),
  };
}

/**
 * Put a successful connection's devices into the store.
 *
 * `pending` publishes nothing, and the contract makes that more than a policy:
 * the pending variant of `ConnectOutcome` carries a `reason` and no
 * `connectionId`, so there is no key to sync under even if this wanted to. The
 * check is therefore the narrowing that gets at `connectionId` at all, and the
 * "don't wipe a connection's devices" reasoning that reads naturally here is
 * **not** what is holding the line — the type is.
 *
 * Worth writing down because it looked like a policy while it was being
 * written: a mutation that published an empty list on `pending` survived the
 * suite, and the reason was that it had to invent an id to do it.
 */
export function publishConnected(
  session: Session,
  connection: StoredConnection,
  result: RestoreOutcome["result"],
  devices: DevicesActions,
): void {
  if (!result.ok || result.value.status !== "connected") return;
  adopt(
    session,
    {
      pluginId: connection.pluginId,
      driverId: connection.driverId,
      connectionId: result.value.connectionId,
    },
    result.value.devices,
    devices,
  );
}

/**
 * Take responsibility for a connection: publish its devices and start polling.
 *
 * One function for both, called from both places a connection becomes live —
 * `restoreAll` on launch and the add-connection flow. They were two separate
 * `devices.sync` calls before, and a connection that is synced but never watched
 * shows its devices as `unknown` for ever with no read on the way. Keeping the
 * pair together is what makes that state unreachable rather than merely
 * unlikely.
 */
export function adopt(
  session: Session,
  origin: DeviceOrigin,
  found: readonly DriverDevice[],
  devices: DevicesActions,
): void {
  devices.sync(origin, found);
  session.coordinator.watch(origin);
}

/* -------------------------------------------------------------------------- */
/* Startup, exactly once                                                       */
/* -------------------------------------------------------------------------- */

export type Startup = {
  readonly session: Session;
  /** Everything that went wrong on the way up, in one list for one banner. */
  readonly problems: readonly string[];
};

function describeRestore(outcome: RestoreOutcome): string | undefined {
  if (outcome.result.ok) {
    if (outcome.result.value.status !== "pending") return undefined;
    return `${outcome.connection.label} needs setting up again: ${outcome.result.value.reason}`;
  }
  return `${outcome.connection.label}: ${outcome.result.error.message}`;
}

export async function startup(
  devices: DevicesActions,
  options: CreateSessionOptions = {},
): Promise<Startup> {
  const session = await createSession(options);
  const report = await restoreAll(session, devices);
  return {
    session,
    problems: [
      ...session.refusals.map(
        (refusal) => `${refusal.source} did not load: ${refusal.reason}`,
      ),
      ...report.rejected,
      ...report.outcomes.map(describeRestore).filter((line) => line !== undefined),
    ],
  };
}

/**
 * The one startup this window gets.
 *
 * Memoised, and not as an optimisation. React's StrictMode runs every effect
 * twice in development, so an unguarded `startup()` in a mount effect runs the
 * whole launch twice — which in browser mode is merely wasteful and under Tauri
 * is fatal: `grantCapabilities` **seals** the capability table on its way past,
 * and the second attempt to grant into a sealed table fails, so the loader
 * correctly refuses every plugin and the app comes up empty.
 *
 * A module-level promise is the honest shape for that, because there genuinely
 * is one capability table per window rather than one per component.
 */
let shared: Promise<Startup> | undefined;

export function launch(
  devices: DevicesActions,
  options: CreateSessionOptions = {},
): Promise<Startup> {
  shared ??= startup(devices, options);
  return shared;
}

/** Tests only. Nothing in the app has a reason to launch twice. */
export function resetLaunch(): void {
  shared = undefined;
}
