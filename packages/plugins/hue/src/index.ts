/**
 * The Philips Hue driver.
 *
 * One connection is **one bridge and every light behind it**, which is the
 * structural difference the thin device model was designed around: the Elgato
 * driver's connection yields one device, this one yields N, and neither needs a
 * special case in the host (`state.ts`).
 *
 * `connectionId` is the **bridge ID**, not the address. The Elgato driver uses
 * the address, because a Key Light has no identity to key on and that is a known
 * gap in its header comment. A bridge does have one, it is verified on every
 * connect, and it survives DHCP — so using it makes the identity check
 * load-bearing rather than advisory, and a log line naming a connection names a
 * specific piece of hardware.
 *
 * # Two round-trips per apply, for a different reason than Elgato
 *
 * The Elgato driver reads before it writes, because that device's merge
 * semantics for a partial PUT are undocumented. CLIP v2 documents them: a PUT
 * merges, so the patch goes straight out with no read first.
 *
 * The read happens *after* instead, because a CLIP v2 PUT answers with a
 * reference — `{"data":[{"rid":"…","rtype":"light"}]}` — and not with the
 * resulting state. The contract asks for the device's own view rather than an
 * echo of the patch, and one GET is what it costs to tell the truth.
 *
 * # The application key never leaves this file's memory or the keychain
 *
 * It is read from `ctx.secrets` at connect, held to put in a header, and never
 * logged, stored, or included in an error message. `clip-v2.ts` logs no response
 * body at all for the same reason — the pairing response is one.
 *
 * # No polling, no timers, no scheduling
 *
 * Waiting for the link button is the host driving the `awaitAction` step: it
 * calls `connect` on the declared interval until it stops returning `pending`.
 * That is why the contract has no timer capability at all, and why
 * `__tests__/no-ambient-io.test.ts` can assert this driver contains no
 * `setInterval` in any spelling.
 */

import type {
  ActivateFn,
  ConfigSchema,
  ConnectOutcome,
  ConnectionConfig,
  DeviceRef,
  DriverDevice,
  DriverPlugin,
  LightState,
  LightStatePatch,
  PluginContext,
  PluginModule,
  Result,
} from "@monkideck/plugin-api";

import {
  IPV4_PATTERN,
  V2_DEVICE_PATH,
  V2_LIGHT_PATH,
  baseUrl,
  contractError,
  deviceError,
  isIpv4,
  readDevices,
  readLights,
  readOneLight,
  send,
  type WireLight,
} from "./clip-v2.js";
import {
  bridgeMismatch,
  loadApplicationKey,
  loadPairedBridgeId,
  readAuthenticatedBridgeId,
  readClaimedBridgeId,
  requestApplicationKey,
  savePairedBridgeId,
  saveApplicationKey,
} from "./pairing.js";
import {
  profileOf,
  supportsFor,
  toLightState,
  toWirePatch,
  type LightProfile,
} from "./normalise.js";

export const DRIVER_ID = "hue-light";

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Two steps: an address, then a physical button press.
 *
 * The second step is the whole reason `ConfigAwaitActionStep` exists. The host
 * calls `connect` every `pollIntervalMs` until it answers something other than
 * `pending`, so the plugin never schedules anything and never blocks.
 *
 * 60 s is the window for someone to walk to the bridge and press the button. The
 * bridge's own link window is about 30 s once pressed, which fits comfortably
 * inside. The host clamps this value; a pairing flow may not hang indefinitely.
 */
const configSchema: ConfigSchema = {
  steps: [
    {
      kind: "form",
      title: "Add a Hue bridge",
      description:
        "Find the bridge's IP address in the Hue app under Settings → My hue system → your bridge, or in your router's client list. A static address is worth setting up — this connection is looked up by address.",
      fields: [
        {
          kind: "text",
          key: "ip",
          label: "Bridge IP address",
          help: "On the same network as this computer. The bridge answers on HTTPS.",
          required: true,
          placeholder: "192.168.x.x",
          pattern: IPV4_PATTERN,
          patternMessage:
            "Enter an IPv4 address, four numbers separated by dots. Host names are not supported yet.",
        },
      ],
    },
    {
      kind: "awaitAction",
      title: "Press the link button",
      instruction:
        "Press the large round button on top of your Hue bridge. This proves you are standing next to it, which is the only thing the bridge accepts as permission.",
      pollIntervalMs: 2000,
      timeoutMs: 60_000,
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Connection state                                                           */
/* -------------------------------------------------------------------------- */

type Connection = {
  readonly ip: string;
  readonly bridgeId: string;
  /**
   * Held to put in a header on every request. Never logged, never stored
   * anywhere but the keychain, never included in an error message.
   */
  readonly applicationKey: string;
  /**
   * Keyed by light id. **Capability only** — `LightProfile` structurally cannot
   * hold `on` or `brightness`, so there is no path by which a stale copy of a
   * light's state could reach a write. See normalise.ts.
   */
  readonly profiles: Map<string, LightProfile>;
};

function toDriverDevice(profile: LightProfile): DriverDevice {
  return {
    // The bridge's own resource id, which is what it natively calls this light.
    // Inventing a globally unique id is the host's job.
    key: profile.id,
    name: profile.name,
    ...(profile.model === undefined ? {} : { model: profile.model }),
    supports: supportsFor(profile),
  };
}

/* -------------------------------------------------------------------------- */
/* Driver                                                                     */
/* -------------------------------------------------------------------------- */

export function createDriver(ctx: PluginContext): DriverPlugin {
  /** Keyed by `connectionId`, which is the bridge ID. */
  const connections = new Map<string, Connection>();

  function connectionFor(connectionId: string): Result<Connection> {
    const connection = connections.get(connectionId);
    if (!connection) {
      return {
        ok: false,
        error: contractError(
          `no open connection ${JSON.stringify(connectionId)} — connect() was not called for it`,
        ),
      };
    }
    return { ok: true, value: connection };
  }

  function profileFor(connection: Connection, key: string): Result<LightProfile> {
    const profile = connection.profiles.get(key);
    if (!profile) {
      return {
        ok: false,
        error: deviceError(
          `this bridge has no light ${JSON.stringify(key)} — it may have been removed`,
        ),
      };
    }
    return { ok: true, value: profile };
  }

  /**
   * Product names, keyed by device id, for the `model` field.
   *
   * **Best effort on purpose.** A model string is cosmetic; the lights are not.
   * A bridge that fails this request still produces a working connection with
   * every light in it, because functional data and decorative data should not
   * share a failure mode.
   */
  async function fetchModels(
    connection: Connection,
  ): Promise<ReadonlyMap<string, string>> {
    const models = new Map<string, string>();
    const body = await send(ctx, "GET", `${baseUrl(connection.ip)}${V2_DEVICE_PATH}`, {
      applicationKey: connection.applicationKey,
    });
    if (!body.ok) {
      ctx.log("debug", "could not read device names; lights will have no model", {
        connectionId: connection.bridgeId,
        reason: body.error.kind,
      });
      return models;
    }
    const devices = readDevices(body.value);
    if (!devices.ok) return models;

    for (const device of devices.value) {
      const id = device.id;
      const name = device.product_data?.product_name;
      if (typeof id === "string" && typeof name === "string") models.set(id, name);
    }
    return models;
  }

  /** Every light on the bridge, with `model` joined in where it is available. */
  async function fetchProfiles(
    connection: Connection,
  ): Promise<Result<readonly LightProfile[]>> {
    const body = await send(ctx, "GET", `${baseUrl(connection.ip)}${V2_LIGHT_PATH}`, {
      applicationKey: connection.applicationKey,
    });
    if (!body.ok) return body;
    const lights = readLights(body.value);
    if (!lights.ok) return lights;

    const models = await fetchModels(connection);
    const profiles = lights.value.flatMap((light: WireLight) => {
      // A light with no id cannot be addressed, so it cannot be offered. This is
      // not a failure of the whole connection — the other lights are fine.
      if (typeof light.id !== "string" || light.id.length === 0) return [];
      const ownerId = light.owner?.rid;
      const model = typeof ownerId === "string" ? models.get(ownerId) : undefined;
      return [profileOf(light, model)];
    });

    // Replaced wholesale rather than merged: a light removed in the Hue app must
    // disappear here too, and a merge would keep it forever.
    connection.profiles.clear();
    for (const profile of profiles) connection.profiles.set(profile.id, profile);
    return { ok: true, value: profiles };
  }

  return {
    configSchema,

    connect: async (config: ConnectionConfig): Promise<Result<ConnectOutcome>> => {
      const ip = config.ip;
      if (typeof ip !== "string" || !isIpv4(ip)) {
        // `contract`, not `device`: the host renders `configSchema` and applies
        // its `pattern`, so a value that fails it never should have arrived.
        return {
          ok: false,
          error: contractError(
            `config.ip is ${JSON.stringify(ip)}, which is not an IPv4 address`,
          ),
        };
      }

      // 1. Who is at this address? No credential is sent by this call, which is
      //    the point of doing it first — see pairing.ts.
      const claimed = await readClaimedBridgeId(ctx, ip);
      if (!claimed.ok) return claimed;

      // 2. Is it the bridge we paired with? This is the check that catches DHCP
      //    handing the bridge's old address to some other device, and it runs
      //    before the application key exists in this function.
      const expected = await loadPairedBridgeId(ctx, ip);
      if (!expected.ok) return expected;
      if (expected.value !== null) {
        const match = bridgeMismatch(ip, expected.value, claimed.value);
        if (!match.ok) return match;
      }

      // 3. Do we already hold a key for *this* bridge? The key is namespaced by
      //    bridge ID, so a key for another bridge is unreachable by construction.
      const stored = await loadApplicationKey(ctx, claimed.value);
      if (!stored.ok) return stored;

      let applicationKey = stored.value;
      if (applicationKey === null) {
        const outcome = await requestApplicationKey(ctx, ip);
        if (!outcome.ok) return outcome;
        if (outcome.value.status === "pending") {
          // Nothing is written and nothing is cached: the contract requires a
          // `pending` result to accumulate no state, because the host is about
          // to call this again in two seconds.
          return {
            ok: true,
            value: { status: "pending", reason: outcome.value.reason },
          };
        }

        const saved = await saveApplicationKey(
          ctx,
          claimed.value,
          outcome.value.applicationKey,
        );
        if (!saved.ok) {
          // The bridge has issued a key we cannot keep. Say so plainly: the
          // whitelist entry exists and can be removed in the Hue app, and
          // pretending to succeed would mean another button press after the
          // next restart with no explanation of why.
          ctx.log("warn", "paired with the bridge but could not store the key", {
            connectionId: claimed.value,
            reason: saved.error.kind,
          });
          return saved;
        }
        applicationKey = outcome.value.applicationKey;
      }

      const connection: Connection = {
        ip,
        bridgeId: claimed.value,
        applicationKey,
        profiles: new Map(),
      };

      // 4. The authenticated identity, now that the key is accepted. Catches a
      //    bridge whose two endpoints name different IDs.
      const verified = await readAuthenticatedBridgeId(ctx, ip, applicationKey);
      if (!verified.ok) return verified;
      const consistent = bridgeMismatch(ip, claimed.value, verified.value);
      if (!consistent.ok) return consistent;

      // 5. Record the binding only once it has been verified end to end.
      const remembered = await savePairedBridgeId(ctx, ip, claimed.value);
      if (!remembered.ok) return remembered;

      const profiles = await fetchProfiles(connection);
      if (!profiles.ok) return profiles;

      // Safe to call more than once with the same config, as the contract
      // requires: this replaces rather than accumulates.
      connections.set(connection.bridgeId, connection);

      ctx.log("info", "connected to a Hue bridge", {
        connectionId: connection.bridgeId,
        lights: profiles.value.length,
      });

      return {
        ok: true,
        value: {
          status: "connected",
          connectionId: connection.bridgeId,
          devices: profiles.value.map(toDriverDevice),
        },
      };
    },

    disconnect: async (connectionId: string): Promise<Result<void>> => {
      // Must tolerate unknown ids, per the contract. Nothing is held open — no
      // socket, no timer, no session — so this is just forgetting.
      //
      // Deliberately does **not** delete the application key or the
      // address→bridge record. Disconnecting is not unpairing; making it so
      // would mean walking to the bridge and pressing the button again every
      // time the app closed a connection.
      connections.delete(connectionId);
      return { ok: true, value: undefined };
    },

    listDevices: async (
      connectionId: string,
    ): Promise<Result<readonly DriverDevice[]>> => {
      const connection = connectionFor(connectionId);
      if (!connection.ok) return connection;
      // Re-read rather than replay the cache: a bridge gains and loses bulbs
      // while the connection stays valid, which is exactly why the contract has
      // this method separate from `connect`.
      const profiles = await fetchProfiles(connection.value);
      if (!profiles.ok) return profiles;
      return { ok: true, value: profiles.value.map(toDriverDevice) };
    },

    readState: async (ref: DeviceRef): Promise<Result<LightState>> => {
      const connection = connectionFor(ref.connectionId);
      if (!connection.ok) return connection;

      const body = await send(
        ctx,
        "GET",
        `${baseUrl(connection.value.ip)}${V2_LIGHT_PATH}/${ref.key}`,
        { applicationKey: connection.value.applicationKey },
      );
      if (!body.ok) return body;
      const light = readOneLight(body.value, ref.key);
      if (!light.ok) return light;

      // Polling keeps the cached capability fresh for free: a bulb swapped for a
      // different model at the same id would otherwise keep its old `supports`
      // until the next `listDevices`.
      connection.value.profiles.set(
        ref.key,
        profileOf(light.value, connection.value.profiles.get(ref.key)?.model),
      );

      return toLightState(light.value);
    },

    applyState: async (
      ref: DeviceRef,
      patch: LightStatePatch,
    ): Promise<Result<LightState>> => {
      const connection = connectionFor(ref.connectionId);
      if (!connection.ok) return connection;
      const profile = profileFor(connection.value, ref.key);
      if (!profile.ok) return profile;

      const wire = toWirePatch(profile.value, patch);
      if (!wire.ok) return wire;

      const url = `${baseUrl(connection.value.ip)}${V2_LIGHT_PATH}/${ref.key}`;
      const put = await send(ctx, "PUT", url, {
        applicationKey: connection.value.applicationKey,
        body: wire.value,
      });
      if (!put.ok) return put;

      // A CLIP v2 PUT answers with a reference, not with state, so the resulting
      // state has to be read back. Returning an echo of the patch instead would
      // hide every clamp the bridge applied.
      const body = await send(ctx, "GET", url, {
        applicationKey: connection.value.applicationKey,
      });
      if (!body.ok) return body;
      const light = readOneLight(body.value, ref.key);
      if (!light.ok) return light;
      return toLightState(light.value);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Module                                                                     */
/* -------------------------------------------------------------------------- */

export const activate: ActivateFn = (ctx) => ({
  drivers: { [DRIVER_ID]: createDriver(ctx) },
});

/**
 * Nothing to release — no sockets, no timers, no handles. The application key is
 * held in a closure that goes with the module. Present anyway so the shape is
 * complete and a future resource has an obvious home.
 */
export const deactivate = (): void => undefined;

const _module: PluginModule = { activate, deactivate };
void _module;
