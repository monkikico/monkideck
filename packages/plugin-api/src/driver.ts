/**
 * The driver interface, and the module-level lifecycle around it.
 *
 * # Lifecycle sits on the module, behaviour sits on the driver
 *
 * The plan sketched `activate`/`deactivate` as members of `DriverPlugin`. They
 * are separated here: a plugin *module* activates once and may contribute
 * several drivers, each of which is stateless with respect to activation. That
 * is the VS Code shape the design chose, and merging the two would mean a
 * two-driver plugin has two activation points and an ambiguous ordering.
 */

import type { ConfigSchema, ConnectionConfig } from "./config-schema.js";
import type { PluginContext } from "./context.js";
import type { Result } from "./errors.js";
import type { DriverId } from "./manifest.js";
import type { DeviceRef, DriverDevice, LightState, LightStatePatch } from "./state.js";

/**
 * Outcome of a connection attempt.
 *
 * `pending` is the interesting member: it lets a driver say "the user has not
 * pressed the button yet" without waiting, blocking, or scheduling anything.
 * The host drives the retry loop from the `awaitAction` step's declared
 * interval. This is what removes the need for a timer capability.
 *
 * `pending` means *keep asking*. A genuine failure returns `Err` instead, which
 * stops the loop immediately — a wrong IP address should not make the user
 * watch a 60-second countdown.
 */
export type ConnectOutcome =
  | {
      readonly status: "connected";
      /** Stable for the life of the connection; the driver chooses it. */
      readonly connectionId: string;
      readonly devices: readonly DriverDevice[];
    }
  | {
      readonly status: "pending";
      /** Shown to the user while waiting, e.g. "Waiting for link button". */
      readonly reason: string;
    };

/**
 * One device driver.
 *
 * Every method returns `Result`. See errors.ts for why the contract does not
 * use exceptions — briefly: a thrown `Error` loses the error kind across a
 * Worker boundary, and "the light is unplugged" is a normal outcome for LAN
 * hardware rather than an exceptional one.
 */
export type DriverPlugin = {
  /** Rendered by the host to collect connection details. Static. */
  readonly configSchema: ConfigSchema;

  /**
   * Establish a connection.
   *
   * Called repeatedly during an `awaitAction` step, so it must be safe to call
   * more than once with the same config, and must not accumulate state on a
   * `pending` result.
   *
   * Secret-typed fields are absent from `config` by design; read them from
   * `ctx.secrets`.
   */
  connect(config: ConnectionConfig): Promise<Result<ConnectOutcome>>;

  /** Release anything held for this connection. Must tolerate unknown ids. */
  disconnect(connectionId: string): Promise<Result<void>>;

  /**
   * Re-enumerate devices.
   *
   * Separate from `connect` because a Hue bridge gains and loses bulbs while
   * the connection stays valid.
   */
  listDevices(connectionId: string): Promise<Result<readonly DriverDevice[]>>;

  readState(ref: DeviceRef): Promise<Result<LightState>>;

  /**
   * Apply a patch and return the resulting state.
   *
   * Returning the new state rather than `void` lets the host reconcile
   * immediately instead of waiting for the next poll, which is what makes the
   * optimistic-update path feel instant. Return the device's own view of its
   * state where it reports one, not an echo of the patch — devices clamp, and
   * the UI should show what actually happened.
   */
  applyState(ref: DeviceRef, patch: LightStatePatch): Promise<Result<LightState>>;
};

/**
 * What `activate` hands back.
 *
 * Keys must match the `DriverId`s the manifest declares in
 * `contributes.drivers`. The host cross-checks and refuses a plugin that
 * declares a driver it does not register, or registers one it did not declare —
 * a mismatch means the manifest is no longer a trustworthy description, which
 * defeats the point of granting capabilities from it.
 */
export type PluginExports = {
  readonly drivers?: Readonly<Record<DriverId, DriverPlugin>>;
};

/**
 * A plugin module's entry point.
 *
 * Called once, with a context scoped to the manifest's declared capabilities.
 * Do no I/O here beyond what is needed to construct drivers — activation
 * happens on the UI's critical path, and a driver's real work belongs in
 * `connect`.
 */
export type ActivateFn = (ctx: PluginContext) => PluginExports | Promise<PluginExports>;

/** Optional teardown, called on unload. Must not throw. */
export type DeactivateFn = () => void | Promise<void>;

/**
 * The full module shape a plugin is expected to export.
 *
 * Declared as a type rather than enforced by the loader's signature, so that a
 * plugin file can be checked against it with
 * `satisfies PluginModule` — which catches a misspelled export at compile time
 * instead of at load time.
 */
export type PluginModule = {
  readonly activate: ActivateFn;
  readonly deactivate?: DeactivateFn;
};
