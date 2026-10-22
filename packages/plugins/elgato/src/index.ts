/**
 * The Elgato driver.
 *
 * One connection is one device at one IPv4 address, so `connectionId` **is** the
 * address. That is unusually literal for a connection id and it is the right call
 * here: there is no session, no token and no handshake to key on, the address is
 * what every request needs anyway, and it is meaningful in a log line. The
 * `accessory-info` serial number would be more stable across DHCP changes, but
 * nothing can act on that in v0 — see the note on identity below.
 *
 * # No secrets, no store, no timers
 *
 * The manifest declares `http` and nothing else. That is not minimalism for its
 * own sake: the asymmetry with Hue — which needs an application key in the OS
 * keychain — is precisely what the per-plugin capability declaration exists to
 * express, and it is visible by reading the two manifests side by side.
 *
 * Polling is the host's job. This driver never schedules anything; it answers
 * `readState` when asked. ESLint blocks `setInterval` and `fetch` by name in
 * `packages/plugins/**`, and `__tests__/no-ambient-io.test.ts` catches the
 * spellings a name-based rule cannot see.
 *
 * # Device identity is not verified, and that is a known gap
 *
 * If DHCP moves a Key Light and hands its old address to a different one, this
 * driver will happily control the new device under the old connection. Hue
 * defends against the equivalent by recording the bridge ID at pairing. Doing the
 * same here needs somewhere to persist the serial number, which means declaring
 * `store` — deliberately deferred rather than forgotten, because v0 has no
 * reconnect-across-restart path for it to protect yet.
 */

import type {
  ActivateFn,
  ConfigSchema,
  ConnectOutcome,
  ConnectionConfig,
  DeviceRef,
  DeviceSupports,
  DriverDevice,
  DriverPlugin,
  LightState,
  LightStatePatch,
  PluginContext,
  PluginError,
  PluginModule,
  Result,
} from "@monkideck/plugin-api";

import {
  ACCESSORY_INFO_PATH,
  IPV4_PATTERN,
  LIGHTS_PATH,
  baseUrl,
  getJson,
  isIpv4,
  lightAt,
  putJson,
  readAccessoryInfo,
  readLights,
  type WireLight,
} from "./api.js";
import { applyPatchToWire, toLightState } from "./normalise.js";
import {
  describeVariant,
  evidenceFrom,
  guessVariant,
  supportsFor,
  type VariantGuess,
} from "./variants.js";

export const DRIVER_ID = "key-light";

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * One field. There is nothing else to ask for: the device has no account, no
 * pairing step and no credential.
 */
const configSchema: ConfigSchema = {
  steps: [
    {
      kind: "form",
      title: "Add a Key Light",
      description:
        "Find the light's IP address in the Elgato Control Center app, or in your router's client list. Give the light a static address if you can — this connection is stored by address.",
      fields: [
        {
          kind: "text",
          key: "ip",
          label: "IP address",
          help: "On the same network as this computer. The light listens on port 9123.",
          required: true,
          placeholder: "192.168.x.x",
          pattern: IPV4_PATTERN,
          patternMessage:
            "Enter an IPv4 address, four numbers separated by dots. Host names are not supported yet.",
        },
      ],
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Connection state                                                           */
/* -------------------------------------------------------------------------- */

type Connection = {
  readonly ip: string;
  readonly displayName: string;
  readonly variantLabel: string;
  /** Kept so `supports` can be recomputed from fresh evidence at `listDevices`. */
  readonly guess: VariantGuess | undefined;
  readonly supports: DeviceSupports;
};

function contractError(message: string): PluginError {
  return { kind: "contract", message, retryable: false };
}

/** Name a light. Sole device takes the accessory name; several get numbered. */
function deviceName(connection: Connection, index: number, total: number): string {
  return total > 1
    ? `${connection.displayName} ${String(index + 1)}`
    : connection.displayName;
}

function toDriverDevices(
  connection: Connection,
  lights: readonly WireLight[],
): readonly DriverDevice[] {
  return lights.map((_light, index) => ({
    // The key is the index in the device's own array — what the device natively
    // calls this light. Inventing a globally unique id is the host's job, and a
    // driver that guessed at one would eventually collide with another plugin.
    key: String(index),
    name: deviceName(connection, index, lights.length),
    model: connection.variantLabel,
    supports: connection.supports,
  }));
}

/* -------------------------------------------------------------------------- */
/* Driver                                                                     */
/* -------------------------------------------------------------------------- */

export function createDriver(ctx: PluginContext): DriverPlugin {
  /**
   * Keyed by `connectionId`, which is the address.
   *
   * Holds only what cannot be recomputed cheaply: the variant and its `supports`,
   * both derived at `connect` from two round-trips. The light *state* is never
   * cached — the host owns that, and a driver-side copy would be a second source
   * of truth to keep in step.
   */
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

  /**
   * Recompute `supports` from a payload just fetched, and remember it.
   *
   * `readState` and `applyState` read `supports` to decide how to interpret a
   * light, so the cached copy must not go stale behind them.
   */
  function refreshed(connection: Connection, lights: readonly WireLight[]): Connection {
    const supports = supportsFor(connection.guess, evidenceFrom(lights));
    const next: Connection = { ...connection, supports };
    connections.set(connection.ip, next);
    return next;
  }

  /** GET the light array for an open connection. */
  async function fetchLights(
    connection: Connection,
  ): Promise<Result<readonly WireLight[]>> {
    const body = await getJson(ctx, `${baseUrl(connection.ip)}${LIGHTS_PATH}`);
    if (!body.ok) return body;
    return readLights(body.value);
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

      const infoBody = await getJson(ctx, `${baseUrl(ip)}${ACCESSORY_INFO_PATH}`);
      if (!infoBody.ok) return infoBody;
      const info = readAccessoryInfo(infoBody.value);
      if (!info.ok) return info;

      const lightsBody = await getJson(ctx, `${baseUrl(ip)}${LIGHTS_PATH}`);
      if (!lightsBody.ok) return lightsBody;
      const lights = readLights(lightsBody.value);
      if (!lights.ok) return lights;

      const guess = guessVariant(info.value.productName);
      const connection: Connection = {
        ip,
        displayName:
          info.value.displayName ?? describeVariant(guess, info.value.productName),
        variantLabel: describeVariant(guess, info.value.productName),
        guess,
        // Evidence from the lights themselves, not just the product name — see
        // variants.ts for why the name alone is not enough.
        supports: supportsFor(guess, evidenceFrom(lights.value)),
      };
      // Safe to call more than once with the same config, as the contract
      // requires: this replaces rather than accumulates.
      connections.set(ip, connection);

      ctx.log("info", "connected to an Elgato light", {
        connectionId: ip,
        variant: connection.variantLabel,
        lights: lights.value.length,
        color: connection.supports.color,
      });

      return {
        ok: true,
        value: {
          status: "connected",
          connectionId: ip,
          devices: toDriverDevices(connection, lights.value),
        },
      };
    },

    disconnect: async (connectionId: string): Promise<Result<void>> => {
      // Must tolerate unknown ids, per the contract. Nothing is held open —
      // there is no socket, no timer and no session — so this is just forgetting.
      connections.delete(connectionId);
      return { ok: true, value: undefined };
    },

    listDevices: async (
      connectionId: string,
    ): Promise<Result<readonly DriverDevice[]>> => {
      const connection = connectionFor(connectionId);
      if (!connection.ok) return connection;
      const lights = await fetchLights(connection.value);
      if (!lights.ok) return lights;
      // Recomputed rather than reused: a Light Strip switched from colour to
      // temperature mode reports different fields, and `supports` is the thing
      // the UI draws its controls from. The host compares descriptors and only
      // re-renders when one actually changed, so refreshing costs nothing when
      // nothing moved.
      return {
        ok: true,
        value: toDriverDevices(refreshed(connection.value, lights.value), lights.value),
      };
    },

    readState: async (ref: DeviceRef): Promise<Result<LightState>> => {
      const connection = connectionFor(ref.connectionId);
      if (!connection.ok) return connection;
      const lights = await fetchLights(connection.value);
      if (!lights.ok) return lights;
      const light = lightAt(lights.value, ref.key);
      if (!light.ok) return light;
      return toLightState(light.value, connection.value.supports);
    },

    applyState: async (
      ref: DeviceRef,
      patch: LightStatePatch,
    ): Promise<Result<LightState>> => {
      const connection = connectionFor(ref.connectionId);
      if (!connection.ok) return connection;

      // Read–modify–write, and the whole array goes back. See normalise.ts: the
      // device's merge semantics for a partial PUT are undocumented and there is
      // no hardware here to establish them, so nothing depends on them.
      const lights = await fetchLights(connection.value);
      if (!lights.ok) return lights;
      const current = lightAt(lights.value, ref.key);
      if (!current.ok) return current;

      const index = Number(ref.key);
      const next = lights.value.map((light, at) =>
        at === index ? applyPatchToWire(current.value, patch) : light,
      );

      const body = await putJson(ctx, `${baseUrl(connection.value.ip)}${LIGHTS_PATH}`, {
        numberOfLights: next.length,
        lights: next,
      });
      if (!body.ok) return body;

      // The device's own answer is what gets returned, not an echo of the patch.
      // The host reconciles against it, and devices clamp.
      const applied = readLights(body.value);
      if (!applied.ok) return applied;
      const light = lightAt(applied.value, ref.key);
      if (!light.ok) return light;
      return toLightState(light.value, connection.value.supports);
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
 * Nothing to release — no sockets, no timers, no handles. Present anyway so the
 * shape is complete and a future resource has an obvious home.
 */
export const deactivate = (): void => undefined;

const _module: PluginModule = { activate, deactivate };
void _module;
