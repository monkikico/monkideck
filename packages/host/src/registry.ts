/**
 * The registry: what loaded, what did not, and what has since misbehaved.
 *
 * Three responsibilities, and the second is the one that is easy to skip:
 *
 * 1. **Lookup.** Resolve `(pluginId, driverId)` to a guarded driver.
 * 2. **Refusals.** Keep every plugin the loader rejected, with the reason. A
 *    plugin that silently fails to appear is the worst possible support
 *    experience — the user sees an empty list and has nothing to report.
 * 3. **Faults.** Record contract violations per plugin and per connection so the
 *    coordinator can stop hammering a driver that is misbehaving.
 *
 * Device ids are composed here because the contract says so: `DriverDevice` has
 * a `key` that is only unique within a connection, and `DeviceDescriptor` has an
 * `id` the UI can use. Drivers deliberately do not invent global ids.
 */

import type {
  DeactivateFn,
  DeviceDescriptor,
  DriverDevice,
  DriverPlugin,
  PluginManifest,
} from "@monkideck/plugin-api";

import type { PluginFault } from "./boundary.js";
import { messageOf } from "./boundary.js";

export type LoadedPlugin = {
  readonly manifest: PluginManifest;
  /** Guarded drivers, keyed by `DriverId`. Never the plugin's raw objects. */
  readonly drivers: ReadonlyMap<string, DriverPlugin>;
  readonly deactivate?: DeactivateFn | undefined;
};

export type PluginRefusal = {
  /** Where it came from — a path, so the message points at a file. */
  readonly source: string;
  /** Absent when the manifest was too broken to read an id from. */
  readonly pluginId?: string;
  readonly reason: string;
};

/**
 * Compose the id the UI keys on.
 *
 * Segments are percent-encoded because only `pluginId` has a restricted charset
 * (see manifest-schema.ts); `connectionId` and `key` are chosen by the driver
 * and may contain anything. Without encoding, a driver could pick a key
 * containing the separator and produce an id that collides with another
 * device's — two rows sharing a React key, which renders as one row silently
 * replacing the other.
 */
export function composeDeviceId(
  pluginId: string,
  connectionId: string,
  key: string,
): string {
  return `${pluginId}:${encodeURIComponent(connectionId)}:${encodeURIComponent(key)}`;
}

/** Lift a driver's devices into the host's view of them. */
export function toDeviceDescriptors(
  origin: {
    readonly pluginId: string;
    readonly driverId: string;
    readonly connectionId: string;
  },
  devices: readonly DriverDevice[],
): readonly DeviceDescriptor[] {
  return devices.map((device) => ({
    id: composeDeviceId(origin.pluginId, origin.connectionId, device.key),
    pluginId: origin.pluginId,
    driverId: origin.driverId,
    connectionId: origin.connectionId,
    key: device.key,
    name: device.name,
    ...(device.model === undefined ? {} : { model: device.model }),
    supports: device.supports,
  }));
}

/** One driver, with the plugin it came from. What the "add a connection" UI lists. */
export type DriverEntry = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly displayName: string;
  readonly driver: DriverPlugin;
};

/**
 * How many faults to keep.
 *
 * Bounded because the coordinator polls forever: a driver that violates the
 * contract on every poll would otherwise grow this array until the app dies,
 * turning a plugin bug into a host crash — the exact outcome the guard exists
 * to prevent. The count is kept separately so nothing is silently under-reported.
 */
const MAX_RETAINED_FAULTS = 200;

export class PluginRegistry {
  private readonly loaded = new Map<string, LoadedPlugin>();
  private readonly refused: PluginRefusal[] = [];
  private readonly retainedFaults: PluginFault[] = [];
  private readonly faultedConnectionIds = new Set<string>();
  private totalFaults = 0;

  register(plugin: LoadedPlugin): void {
    this.loaded.set(plugin.manifest.id, plugin);
  }

  refuse(refusal: PluginRefusal): void {
    this.refused.push(refusal);
  }

  get plugins(): readonly LoadedPlugin[] {
    return [...this.loaded.values()];
  }

  get refusals(): readonly PluginRefusal[] {
    return [...this.refused];
  }

  has(pluginId: string): boolean {
    return this.loaded.has(pluginId);
  }

  plugin(pluginId: string): LoadedPlugin | undefined {
    return this.loaded.get(pluginId);
  }

  driver(pluginId: string, driverId: string): DriverPlugin | undefined {
    return this.loaded.get(pluginId)?.drivers.get(driverId);
  }

  /** Every driver across every loaded plugin, in load order. */
  get driverEntries(): readonly DriverEntry[] {
    const entries: DriverEntry[] = [];
    for (const plugin of this.loaded.values()) {
      for (const [driverId, driver] of plugin.drivers) {
        entries.push({
          pluginId: plugin.manifest.id,
          driverId,
          displayName: plugin.manifest.displayName,
          driver,
        });
      }
    }
    return entries;
  }

  /* ---------------------------------------------------------------------- */
  /* Faults                                                                 */
  /* ---------------------------------------------------------------------- */

  recordFault(fault: PluginFault): void {
    this.totalFaults += 1;
    this.retainedFaults.push(fault);
    if (this.retainedFaults.length > MAX_RETAINED_FAULTS) this.retainedFaults.shift();
    if (fault.connectionId) this.faultedConnectionIds.add(fault.connectionId);
  }

  /** Most recent first, capped at `MAX_RETAINED_FAULTS`. */
  get faults(): readonly PluginFault[] {
    return [...this.retainedFaults].reverse();
  }

  /** Total ever recorded, including any dropped from the retained window. */
  get faultCount(): number {
    return this.totalFaults;
  }

  get faultedConnections(): ReadonlySet<string> {
    return new Set(this.faultedConnectionIds);
  }

  isConnectionFaulted(connectionId: string): boolean {
    return this.faultedConnectionIds.has(connectionId);
  }

  /**
   * Clear a connection's fault.
   *
   * Recovery *policy* — how many faults before giving up, whether a success
   * clears the flag, how long to back off — belongs to the coordinator (plan
   * task 14), which is the only component that knows when a call succeeded. The
   * registry only records the fact.
   */
  clearConnectionFault(connectionId: string): void {
    this.faultedConnectionIds.delete(connectionId);
  }

  /* ---------------------------------------------------------------------- */
  /* Teardown                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Deactivate every plugin, tolerating misbehaviour.
   *
   * The contract says `deactivate` must not throw. It can anyway, and a throw
   * here would abort teardown of every plugin after it — leaving the app
   * shutting down with connections still open. Each is isolated and recorded.
   */
  async deactivateAll(): Promise<void> {
    for (const plugin of this.loaded.values()) {
      const { deactivate } = plugin;
      if (!deactivate) continue;
      try {
        await deactivate();
      } catch (thrown) {
        this.recordFault({
          pluginId: plugin.manifest.id,
          method: "deactivate",
          error: {
            kind: "contract",
            message: `${plugin.manifest.id}.deactivate() threw: ${messageOf(thrown)}`,
            retryable: false,
          },
        });
      }
    }
    this.loaded.clear();
  }
}
