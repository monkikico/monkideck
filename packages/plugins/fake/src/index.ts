/**
 * `plugin-fake` — synthetic devices for development and contract conformance.
 *
 * Two jobs, and it is worth being clear that they are different:
 *
 * 1. **Conformance.** It is the first real implementation of
 *    `@monkideck/plugin-api`, so it is the first honest test of whether the
 *    contract is implementable. Anywhere this file has to work *around* the
 *    contract rather than *with* it is a contract bug, not a fake-driver quirk.
 * 2. **UI fixture.** The control panel (plan task 13) is built against this, so
 *    the panel can be finished before either real driver exists — and so
 *    offline, pending and faulted states can be triggered on demand rather than
 *    by unplugging hardware.
 *
 * It has no network and no hardware. It imports nothing but the contract.
 *
 * # Why latency is injected rather than slept
 *
 * The plan asks this driver to simulate latency, and the obvious way is
 * `setTimeout`. Plugins are forbidden from scheduling (see CLAUDE.md invariant
 * 2 — the host owns polling, debounce and rate limiting), and `setTimeout` is a
 * lint error under `packages/plugins/**`.
 *
 * Rather than carve out an exception, the delay function is a constructor
 * argument. This file never names a timer; whoever builds the driver supplies
 * one. The default is instant, which makes every test deterministic without
 * fake timers, and a UI harness can pass a real `setTimeout` wrapper from
 * outside the plugin boundary where scheduling is allowed.
 *
 * The constraint produced a better design than the obvious implementation
 * would have.
 */

import type {
  ActivateFn,
  ConfigSchema,
  ConnectOutcome,
  ConnectionConfig,
  DeviceRef,
  DriverDevice,
  DriverPlugin,
  JsonValue,
  LightColor,
  LightState,
  LightStatePatch,
  PluginContext,
  PluginError,
  PluginErrorKind,
  PluginExports,
  PluginModule,
  Result,
} from "@monkideck/plugin-api";

/** The driver id this plugin contributes. Must match manifest.json. */
export const FAKE_DRIVER_ID = "fake-lights";

/** Key under which the fake stores its pretend pairing credential. */
const SECRET_KEY = "pairing-token";

/**
 * Supplied by the caller so this file never schedules anything.
 * `(ms) => Promise<void>`.
 */
export type Delay = (ms: number) => Promise<void>;

const instant: Delay = () => Promise.resolve();

/* -------------------------------------------------------------------------- */
/* Device catalogue                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Three devices covering every combination the thin `supports` block can
 * express, so the UI's conditional rendering has something to exercise:
 * brightness only, brightness + colour temperature, and all three.
 */
const CATALOGUE: readonly DriverDevice[] = [
  {
    key: "dimmer",
    name: "Fake Dimmer",
    model: "MD-DIM-1",
    supports: { brightness: true, color: false },
  },
  {
    key: "warm",
    name: "Fake Key Light",
    model: "MD-KEY-1",
    // Mirrors an Elgato Key Light: brightness and colour temperature, no colour.
    // Range expressed in Kelvin — the driver owns the mired conversion.
    supports: { brightness: true, ct: { minK: 2900, maxK: 7000 }, color: false },
  },
  {
    key: "rgb",
    name: "Fake Colour Bulb",
    model: "MD-RGB-1",
    supports: { brightness: true, ct: { minK: 2000, maxK: 6500 }, color: true },
  },
];

function initialState(device: DriverDevice): LightState {
  switch (device.key) {
    case "dimmer":
      return { on: false, brightness: 0.5 };
    case "warm":
      return { on: true, brightness: 0.8, color: { mode: "ct", kelvin: 4000 } };
    default:
      return {
        on: true,
        brightness: 1,
        color: { mode: "hsv", h: 210, s: 0.6, v: 1 },
      };
  }
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

const ERROR_KINDS: readonly PluginErrorKind[] = [
  "transport",
  "auth",
  "device",
  "capability-denied",
  "contract",
];

type FakeOperation = "connect" | "list" | "read" | "apply";

const OPERATIONS: readonly FakeOperation[] = ["connect", "list", "read", "apply"];

type FakeOptions = {
  /**
   * How many devices one connection yields.
   *
   * This is the topology knob. `1` is Elgato-shaped (one connection, one
   * light); `3` is Hue-bridge-shaped (one connection, many lights). Expressed
   * as a count rather than a named mode because the count *is* the difference,
   * and because a number field avoided adding a `select` variant to
   * `ConfigField` that nothing else needs yet.
   */
  readonly deviceCount: number;
  readonly latencyMs: number;
  /**
   * Return `pending` this many times before connecting.
   *
   * Simulates the Hue link-button wait **by attempt count rather than by
   * elapsed time**, which keeps it deterministic and keeps scheduling out of
   * the plugin. The host drives the retry loop from the `awaitAction` step.
   */
  readonly pendingAttempts: number;
  readonly failOperation?: FakeOperation;
  readonly failKind?: PluginErrorKind;
};

function readNumber(config: ConnectionConfig, key: string, fallback: number): number {
  const raw = config[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function readEnum<T extends string>(
  config: ConnectionConfig,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const raw = config[key];
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw)
    ? (raw as T)
    : undefined;
}

function parseOptions(config: ConnectionConfig): FakeOptions {
  const failOperation = readEnum<FakeOperation>(config, "failOperation", OPERATIONS);
  const failKind = readEnum<PluginErrorKind>(config, "failKind", ERROR_KINDS);
  return {
    deviceCount: Math.max(
      1,
      Math.min(CATALOGUE.length, readNumber(config, "deviceCount", 3)),
    ),
    latencyMs: Math.max(0, readNumber(config, "latencyMs", 0)),
    pendingAttempts: Math.max(0, readNumber(config, "pendingAttempts", 0)),
    ...(failOperation ? { failOperation } : {}),
    ...(failKind ? { failKind } : {}),
  };
}

const CONFIG_SCHEMA: ConfigSchema = {
  steps: [
    {
      kind: "form",
      title: "Fake devices",
      description:
        "Synthetic devices with no network. Use this to develop the UI and to reproduce failure states on demand.",
      fields: [
        {
          kind: "number",
          key: "deviceCount",
          label: "Devices in this connection",
          help: "1 behaves like a single light. 3 behaves like a bridge with several bulbs.",
          min: 1,
          max: 3,
          step: 1,
        },
        {
          kind: "number",
          key: "latencyMs",
          label: "Simulated latency (ms)",
          help: "Applied to every operation, so slow-device states can be seen in the UI.",
          min: 0,
          max: 5000,
          step: 50,
        },
        {
          kind: "number",
          key: "pendingAttempts",
          label: "Pending attempts before connecting",
          help: "Simulates a device that needs a physical confirmation, like the Hue link button.",
          min: 0,
          max: 10,
          step: 1,
        },
        {
          kind: "text",
          key: "failOperation",
          label: "Fail which operation",
          help: "Leave blank for none.",
          placeholder: "connect | list | read | apply",
          pattern: "^(connect|list|read|apply)?$",
          patternMessage: "Must be one of connect, list, read, apply — or blank.",
        },
        {
          kind: "text",
          key: "failKind",
          label: "Fail with which error kind",
          help: "Leave blank for none.",
          placeholder: "transport | auth | device | capability-denied | contract",
          pattern: "^(transport|auth|device|capability-denied|contract)?$",
          patternMessage: "Must be one of the five PluginError kinds — or blank.",
        },
      ],
    },
    {
      kind: "awaitAction",
      title: "Confirm on device",
      instruction:
        "Pretend to press the button on your device. This step resolves once the configured number of pending attempts has elapsed.",
      pollIntervalMs: 500,
      timeoutMs: 30_000,
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

function fail(
  kind: PluginErrorKind,
  message: string,
  extra?: Partial<PluginError>,
): Result<never> {
  return { ok: false, error: { kind, message, ...extra } };
}

function injectedFailure(
  options: FakeOptions,
  operation: FakeOperation,
): Result<never> | undefined {
  if (options.failOperation !== operation || !options.failKind) return undefined;
  return fail(
    options.failKind,
    `plugin-fake was configured to fail "${operation}" with kind "${options.failKind}"`,
    { retryable: options.failKind === "transport" },
  );
}

/* -------------------------------------------------------------------------- */
/* State clamping                                                             */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Apply a patch the way a real device would: clamp what it can, refuse what it
 * cannot, and report what actually happened rather than echoing the request.
 *
 * The contract says `applyState` returns the device's own view of its state.
 * Honouring that here is what lets the host reconcile an optimistic update
 * against reality instead of trusting its own guess.
 */
function applyPatch(
  device: DriverDevice,
  current: LightState,
  patch: LightStatePatch,
): Result<LightState> {
  let color: LightColor | undefined = current.color;

  if (patch.color) {
    if (patch.color.mode === "hsv") {
      if (!device.supports.color) {
        return fail("device", `${device.name} has no colour channel`, { status: 400 });
      }
      color = {
        mode: "hsv",
        h: ((patch.color.h % 360) + 360) % 360,
        s: clamp(patch.color.s, 0, 1),
        v: clamp(patch.color.v, 0, 1),
      };
    } else {
      const range = device.supports.ct;
      if (!range) {
        return fail("device", `${device.name} has no colour temperature control`, {
          status: 400,
        });
      }
      color = {
        mode: "ct",
        kelvin: clamp(patch.color.kelvin, range.minK, range.maxK),
      };
    }
  }

  const brightness = device.supports.brightness
    ? clamp(patch.brightness ?? current.brightness, 0, 1)
    : current.brightness;

  return {
    ok: true,
    value: {
      on: patch.on ?? current.on,
      brightness,
      ...(color ? { color } : {}),
    },
  };
}

/* -------------------------------------------------------------------------- */
/* The driver                                                                 */
/* -------------------------------------------------------------------------- */

type Connection = {
  readonly options: FakeOptions;
  readonly devices: readonly DriverDevice[];
  readonly states: Map<string, LightState>;
};

/**
 * Build the fake driver.
 *
 * `delay` defaults to instant. Pass a real one only from outside the plugin
 * boundary — see the note at the top of this file.
 */
export function createFakeDriver(
  ctx: PluginContext,
  delay: Delay = instant,
): DriverPlugin {
  const connections = new Map<string, Connection>();
  // Keyed by a stable signature of the config, so repeated `connect` calls
  // during an awaitAction step are recognised as the same attempt sequence.
  const attempts = new Map<string, number>();
  let nextConnectionId = 1;

  const storeKey = (connectionId: string) => `connection/${connectionId}/states`;

  async function persist(connectionId: string, conn: Connection): Promise<void> {
    if (!ctx.store) return;
    const snapshot: Record<string, JsonValue> = {};
    for (const [key, state] of conn.states) snapshot[key] = state;
    const result = await ctx.store.set(storeKey(connectionId), snapshot);
    if (!result.ok) {
      ctx.log("warn", "failed to persist fake device state", {
        connectionId,
        error: result.error.message,
      });
    }
  }

  async function restore(connectionId: string, conn: Connection): Promise<void> {
    if (!ctx.store) return;
    const result = await ctx.store.get<Record<string, LightState>>(
      storeKey(connectionId),
    );
    if (!result.ok || !result.value) return;
    for (const device of conn.devices) {
      const saved = result.value[device.key];
      // Stored data is unvalidated by contract, so narrow before trusting it.
      if (
        saved &&
        typeof saved.on === "boolean" &&
        typeof saved.brightness === "number"
      ) {
        conn.states.set(device.key, saved);
      }
    }
  }

  function resolve(
    ref: DeviceRef,
  ): { conn: Connection; device: DriverDevice; state: LightState } | Result<never> {
    const conn = connections.get(ref.connectionId);
    if (!conn) {
      return fail("contract", `unknown connectionId "${ref.connectionId}"`);
    }
    const device = conn.devices.find((d) => d.key === ref.key);
    if (!device) {
      return fail("device", `unknown device "${ref.key}"`, { status: 404 });
    }
    const state = conn.states.get(ref.key) ?? initialState(device);
    return { conn, device, state };
  }

  function isFailure(x: unknown): x is Result<never> {
    return typeof x === "object" && x !== null && "ok" in x;
  }

  return {
    configSchema: CONFIG_SCHEMA,

    async connect(config: ConnectionConfig): Promise<Result<ConnectOutcome>> {
      const options = parseOptions(config);
      await delay(options.latencyMs);

      const injected = injectedFailure(options, "connect");
      if (injected) return injected;

      const signature = JSON.stringify(config);
      const seen = (attempts.get(signature) ?? 0) + 1;
      attempts.set(signature, seen);

      if (seen <= options.pendingAttempts) {
        return {
          ok: true,
          value: {
            status: "pending",
            reason: `Waiting for confirmation (attempt ${seen} of ${options.pendingAttempts})`,
          },
        };
      }

      // Mirrors Hue: a credential is issued once the user confirms, and it goes
      // to the keychain, never to the store.
      if (ctx.secrets) {
        const written = await ctx.secrets.set(SECRET_KEY, `fake-token-${seen}`);
        if (!written.ok) return { ok: false, error: written.error };
      }

      const connectionId = `fake-${nextConnectionId++}`;
      const devices = CATALOGUE.slice(0, options.deviceCount);
      const conn: Connection = {
        options,
        devices,
        states: new Map(devices.map((d) => [d.key, initialState(d)])),
      };
      connections.set(connectionId, conn);
      await restore(connectionId, conn);

      ctx.log("info", "fake connection established", {
        connectionId,
        deviceCount: devices.length,
      });

      return { ok: true, value: { status: "connected", connectionId, devices } };
    },

    async disconnect(connectionId: string): Promise<Result<void>> {
      // The contract requires tolerating unknown ids — disconnect is called on
      // teardown paths where the connection may already be gone.
      connections.delete(connectionId);
      return { ok: true, value: undefined };
    },

    async listDevices(connectionId: string): Promise<Result<readonly DriverDevice[]>> {
      const conn = connections.get(connectionId);
      if (!conn) return fail("contract", `unknown connectionId "${connectionId}"`);
      await delay(conn.options.latencyMs);
      const injected = injectedFailure(conn.options, "list");
      if (injected) return injected;
      return { ok: true, value: conn.devices };
    },

    async readState(ref: DeviceRef): Promise<Result<LightState>> {
      const found = resolve(ref);
      if (isFailure(found)) return found;
      await delay(found.conn.options.latencyMs);
      const injected = injectedFailure(found.conn.options, "read");
      if (injected) return injected;
      return { ok: true, value: found.state };
    },

    async applyState(
      ref: DeviceRef,
      patch: LightStatePatch,
    ): Promise<Result<LightState>> {
      const found = resolve(ref);
      if (isFailure(found)) return found;
      await delay(found.conn.options.latencyMs);
      const injected = injectedFailure(found.conn.options, "apply");
      if (injected) return injected;

      const applied = applyPatch(found.device, found.state, patch);
      if (!applied.ok) return applied;

      found.conn.states.set(ref.key, applied.value);
      await persist(ref.connectionId, found.conn);
      return applied;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Module lifecycle                                                           */
/* -------------------------------------------------------------------------- */

export const activate: ActivateFn = (ctx: PluginContext): PluginExports => ({
  drivers: { [FAKE_DRIVER_ID]: createFakeDriver(ctx) },
});

export const deactivate = (): void => {
  // Nothing held outside the driver instance.
};

// Compile-time check that this file is a valid plugin module. Catches a
// misspelled or wrongly-typed export here rather than at load time.
const _module: PluginModule = { activate, deactivate };
void _module;
