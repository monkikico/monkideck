/**
 * Reconnecting the stored connections on launch.
 *
 * # Verification runs every launch, not only at registration
 *
 * This is the property that makes persistence safe rather than a way to keep
 * talking to whatever inherited a DHCP lease. Restoring is `driver.connect(config)`
 * — the *same* call registration made — so Hue re-reads its bridge ID before
 * sending its application key and refuses if the address now answers as a
 * different bridge. Nothing here shortcuts that, and nothing should: a "fast
 * path" that skipped the driver would be a fast path around the only identity
 * check there is.
 *
 * # Sequential, on purpose
 *
 * Restoring N connections with `Promise.all` fires N bursts of requests at once.
 * A Hue bridge tolerates roughly ten commands per second in total and a restore
 * costs four, so three bridges restored in parallel are already over budget
 * before a single light has been polled.
 *
 * The coordinator owns rate limiting (plan task 14) and this predates it, so it
 * takes the conservative option rather than inventing a second throttle that
 * would later have to be reconciled with the real one. When the coordinator
 * lands, this should hand it the work instead of looping.
 *
 * # A failure is an outcome, not an exception
 *
 * One unreachable light must not stop the other five from restoring, so every
 * record produces a result and the caller decides what to show. `auth`
 * specifically means re-pair — the credential is gone or the device is not the
 * one that was registered — and the UI has an affordance for exactly that.
 */

import type { ConnectOutcome, DriverPlugin, Result } from "@monkideck/plugin-api";

import type { StoredConnection } from "./schema.js";

export type RestoreOutcome = {
  readonly connection: StoredConnection;
  readonly result: Result<ConnectOutcome>;
};

/**
 * Look up the driver a stored record names.
 *
 * Returns `undefined` when the plugin is not loaded — which is a normal state,
 * not a failure: a plugin can be refused at load for a bad manifest, or removed
 * between runs, and its connections should be reported rather than deleted.
 */
export type ResolveDriver = (
  pluginId: string,
  driverId: string,
) => DriverPlugin | undefined;

export async function restoreConnections(
  connections: readonly StoredConnection[],
  resolveDriver: ResolveDriver,
): Promise<readonly RestoreOutcome[]> {
  const outcomes: RestoreOutcome[] = [];

  for (const connection of connections) {
    const driver = resolveDriver(connection.pluginId, connection.driverId);
    if (!driver) {
      outcomes.push({
        connection,
        result: {
          ok: false,
          error: {
            kind: "contract",
            message:
              `${connection.label} needs ${connection.pluginId}/${connection.driverId}, ` +
              "which is not loaded. The connection has been kept.",
            retryable: false,
          },
        },
      });
      continue;
    }

    // `guardDriver` is what turns a thrown error into a `contract` fault, and
    // the registry wraps drivers with it — so a driver reached through
    // `resolveDriver` cannot take the whole restore down with a throw.
    outcomes.push({ connection, result: await driver.connect(connection.config) });
  }

  return outcomes;
}

/**
 * A restore that came back `pending` has no credential — the driver is asking
 * for the physical confirmation it needed at registration.
 *
 * Worth naming rather than leaving as a status check, because it is the one
 * outcome that looks like success (`ok: true`) and is not: the connection did
 * not restore, and the user has to walk to the device.
 */
export function needsReRegistration(outcome: RestoreOutcome): boolean {
  if (outcome.result.ok) return outcome.result.value.status === "pending";
  return outcome.result.error.kind === "auth";
}
