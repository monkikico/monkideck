/**
 * The coordinator: the only thing in monkideck that talks to a driver on a
 * schedule.
 *
 * CLAUDE.md invariant 2 — "the host owns polling, debounce and rate limiting;
 * plugins get no `fetch` and no `setInterval`" — is enforced negatively by
 * ESLint in the plugin packages. This module is the positive half: the place all
 * that behaviour actually lives, so that forbidding it in drivers leaves nothing
 * missing.
 *
 * Four pieces, each failing for its own reasons and tested on its own:
 *
 * | Module | Owns |
 * | --- | --- |
 * | `limiter.ts` | Never two requests at once on one connection; commands before polls. |
 * | `debounce.ts` | A drag becomes as few writes as the device needs. |
 * | `scheduler.ts` | One timer per connection; backoff; pause while hidden. |
 * | this file | Revisions, the store, per-device offline counting, per-plugin policy. |
 *
 * # Where the offline counter lives, and why not in the model
 *
 * The plan asks for "N consecutive failures marks the device offline; a success
 * clears it". `model/device.ts` already maps a *single* transport error to
 * `offline` through `statusForError`, so at first reading the criterion is either
 * already met or contradicted.
 *
 * It is neither: `statusForError` answers "which status does this *reported*
 * error imply", which is a different question from "how many failures before we
 * report one". The count belongs here for two reasons. It is policy, and policy
 * is per-vendor — a cloud API behind someone's flaky uplink wants a higher N than
 * a bulb on the LAN — so it has to sit where `policies` can reach it. And putting
 * a `misses` field on `DeviceEntry` would add state that only this file ever
 * writes to the one type shared by every reader of a device.
 *
 * So a suppressed failure is simply *not reported*: the entry keeps its last
 * known state and `idle` status while the count builds. That is honest — one
 * dropped UDP packet is not evidence a light is unplugged — and it is why the
 * threshold exists at all.
 *
 * **Only `transport` errors are counted.** Everything else settles at once. An
 * `auth` error means the bridge forgot us and the user has to re-pair; hiding
 * that for five polling cycles delays the one thing they can act on. Retrying it
 * would also burn the connection's budget on a request that cannot start
 * succeeding, which is the reasoning `statusForError`'s own comment gives.
 *
 * **Write failures are never suppressed.** The user pressed something; if it did
 * not work they need to know now, not on the third attempt.
 */

import type {
  LightState,
  LightStatePatch,
  PluginError,
  Result,
} from "@monkideck/plugin-api";

import { contractError, messageOf } from "../boundary.js";
// The same lookup `restoreConnections` takes, deliberately shared rather than
// restated: a second identical alias is a second thing to keep in step.
import type { ResolveDriver } from "../connections/restore.js";
import type {
  DeviceOrigin,
  DevicesActions,
  DevicesState,
} from "../store/useDevices.js";
import { DEFAULT_BACKOFF, type BackoffPolicy } from "./backoff.js";
import {
  DEFAULT_DEBOUNCE_MS,
  createCommandQueue,
  type CommandQueue,
} from "./debounce.js";
import { DEFAULT_MIN_INTERVAL_MS, createLimiter, type Limiter } from "./limiter.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  createScheduler,
  type CycleOutcome,
  type Scheduler,
  type VisibilitySource,
} from "./scheduler.js";

export type CoordinatorPolicy = {
  readonly pollIntervalMs: number;
  readonly minRequestIntervalMs: number;
  readonly commandDebounceMs: number;
  readonly backoff: BackoffPolicy;
  /** Consecutive *transport* read failures before a device is marked offline. */
  readonly offlineAfter: number;
};

export const DEFAULT_POLICY: CoordinatorPolicy = {
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  minRequestIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  commandDebounceMs: DEFAULT_DEBOUNCE_MS,
  backoff: DEFAULT_BACKOFF,
  // Three: two dropped packets are noise on a LAN, three in a row at 5s spacing
  // means fifteen seconds of silence, which is a light that is genuinely gone.
  offlineAfter: 3,
};

/**
 * The store, read and written.
 *
 * A handle rather than the actions alone, because a poll cycle has to *find* a
 * connection's devices and `DevicesActions` is write-only. Typed structurally so
 * this file does not import zustand.
 */
export type DeviceStoreHandle = {
  getState(): DevicesState & DevicesActions;
};

export type CoordinatorOptions = {
  readonly devices: DeviceStoreHandle;
  readonly resolveDriver: ResolveDriver;
  /**
   * Per-plugin overrides, merged over `DEFAULT_POLICY`.
   *
   * The seam the vendor-specific policy work needs, present now so that adding
   * a plugin with a different rate budget is a config change rather than a
   * refactor. A manifest-declared, host-clamped version of this is designed in
   * `docs/plans/2026-08-30-system-integration-and-wasm-design.md` and is not v0.
   */
  readonly policies?: Readonly<Record<string, Partial<CoordinatorPolicy>>>;
  readonly visibility?: VisibilitySource;
  readonly random?: () => number;
};

export type Coordinator = {
  /** Begin polling a connection, and read its devices once immediately. */
  watch(origin: DeviceOrigin): void;
  /** Stop polling a connection and drop its queued work. */
  unwatch(origin: DeviceOrigin): void;
  /** Record a user intent. Debounced, coalesced, and sent ahead of polls. */
  apply(deviceId: string, patch: LightStatePatch): void;
  /** Read one connection now, out of band. Resolves when the cycle finishes. */
  refresh(connectionId: string): Promise<void>;
  stop(): void;
};

function missingDriver(pluginId: string, driverId: string, id: string): PluginError {
  return contractError(
    `${pluginId}/${driverId} is not loaded, so ${id} cannot be reached`,
  );
}

/**
 * `pluginId` + `connectionId`. A connection id is only unique within a plugin.
 *
 * `JSON.stringify` of a pair rather than string concatenation with a separator,
 * because the driver chooses its own connection id — see `ConnectOutcome`. With
 * a separator, `("hue", "a b")` and `("hue a", "b")` produce the same key, so a
 * driver returning an id containing the separator could reach another plugin's
 * limiter. There is no separator that is provably absent from an arbitrary
 * string, and escaping is what `JSON.stringify` already does correctly.
 */
function connectionKey(pluginId: string, connectionId: string): string {
  return JSON.stringify([pluginId, connectionId]);
}

export function createCoordinator(options: CoordinatorOptions): Coordinator {
  const { devices, resolveDriver } = options;

  /** Watched connections, by `connectionKey`. */
  const watched = new Map<string, DeviceOrigin>();
  const limiters = new Map<string, Limiter>();
  /** Consecutive suppressed transport failures, by device id. */
  const misses = new Map<string, number>();

  const policyFor = (pluginId: string): CoordinatorPolicy => ({
    ...DEFAULT_POLICY,
    ...options.policies?.[pluginId],
  });

  const limiterFor = (origin: DeviceOrigin): Limiter => {
    const key = connectionKey(origin.pluginId, origin.connectionId);
    const existing = limiters.get(key);
    if (existing) return existing;
    const created = createLimiter({
      minIntervalMs: policyFor(origin.pluginId).minRequestIntervalMs,
    });
    limiters.set(key, created);
    return created;
  };

  /** Every device the store currently holds for one connection. */
  const devicesOf = (origin: DeviceOrigin) => {
    const state = devices.getState();
    return state.order
      .map((id) => state.byId[id])
      .filter((entry) => entry !== undefined)
      .filter(
        (entry) =>
          entry.descriptor.pluginId === origin.pluginId &&
          entry.descriptor.connectionId === origin.connectionId,
      );
  };

  const originOfDevice = (deviceId: string): DeviceOrigin | undefined => {
    const entry = devices.getState().byId[deviceId];
    if (!entry) return undefined;
    return {
      pluginId: entry.descriptor.pluginId,
      driverId: entry.descriptor.driverId,
      connectionId: entry.descriptor.connectionId,
    };
  };

  /* ---------------------------------------------------------------------- */
  /* Writing                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Send one coalesced patch.
   *
   * Never rejects, which `createCommandQueue` requires: every failure path ends
   * in a `settleApply` and a resolved promise. A rejection would leave the
   * device's slot marked in-flight for ever.
   *
   * Same order as `session.ts`'s `applyToDevice`, and for the same reason:
   * `beginApply` first so the intent exists and can be settled, *then* the
   * missing-driver check. Failing before an intent exists leaves nothing to
   * settle and the press vanishes.
   */
  const commands: CommandQueue = createCommandQueue({
    waitMs: DEFAULT_POLICY.commandDebounceMs,
    send: async (deviceId, patch) => {
      const origin = originOfDevice(deviceId);
      if (!origin) return;

      const actions = devices.getState();
      const begun = actions.beginApply(deviceId, patch);
      if (!begun.ok) return;

      const driver = resolveDriver(origin.pluginId, origin.driverId);
      if (!driver) {
        actions.settleApply(deviceId, begun.value.revision, {
          kind: "failed",
          error: missingDriver(origin.pluginId, origin.driverId, deviceId),
        });
        return;
      }

      const key = devices.getState().byId[deviceId]?.descriptor.key;
      if (key === undefined) {
        actions.settleApply(deviceId, begun.value.revision, {
          kind: "failed",
          error: contractError(`${deviceId} disappeared before its write was sent`),
        });
        return;
      }

      // `beginApply` has already moved the device to `pending`, so every exit
      // from here has to settle it. The limiter *rejects* a queued task when
      // `clear` drops it — which is what `unwatch` does to a connection with a
      // write still waiting — and an unhandled rejection here would leave the
      // card spinning for ever with no write in flight to answer it. That is
      // exactly the stranding `abandonPending` exists for, reached from the
      // queue rather than from a driver.
      //
      // A guarded driver cannot throw (see boundary.ts), so a rejection means
      // the queue was cleared, not that the device misbehaved.
      let result: Result<LightState>;
      try {
        result = await limiterFor(origin).run("command", () =>
          driver.applyState(
            { connectionId: origin.connectionId, key },
            begun.value.patch,
          ),
        );
      } catch (error: unknown) {
        actions.abandon(deviceId, {
          kind: "transport",
          message: messageOf(error),
          retryable: true,
        });
        return;
      }

      // A successful write proves the connection is up, so the offline count is
      // cleared here too. Without this a device that failed twice, then was
      // driven successfully, would go offline on its next single dropped poll.
      if (result.ok) misses.delete(deviceId);

      actions.settleApply(
        deviceId,
        begun.value.revision,
        result.ok
          ? { kind: "state", state: result.value }
          : { kind: "failed", error: result.error },
      );
    },
  });

  /* ---------------------------------------------------------------------- */
  /* Reading                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Read one device and settle it.
   *
   * The revision is captured *before* the request and handed to `settlePoll`,
   * which is what lets the model drop a read that the user has since overtaken.
   * Capturing it after would defeat the check entirely.
   *
   * `"skipped"` is not `"ok"` and not `"failed"`: a device with a write in
   * flight was never asked, so counting it either way would tell the scheduler
   * something the cycle did not learn. A cycle in which everything was skipped
   * reports `attempted: 0`, which leaves a real backoff alone — counting skips
   * as attempts would read as a success and wipe it every time the user touched
   * a slider.
   */
  const readOne = async (
    origin: DeviceOrigin,
    deviceId: string,
  ): Promise<"ok" | "failed" | "skipped"> => {
    const entry = devices.getState().byId[deviceId];
    if (!entry) return "skipped";

    const actions = devices.getState();
    const driver = resolveDriver(origin.pluginId, origin.driverId);
    if (!driver) {
      actions.settlePoll(deviceId, entry.revision, {
        kind: "failed",
        error: missingDriver(origin.pluginId, origin.driverId, deviceId),
      });
      return "failed";
    }

    // Skipped, not queued: a device with a write in flight or waiting would have
    // its read dropped by `settlePoll` anyway, and spending a slot in the
    // connection's budget to produce a result that is discarded is the one thing
    // the limiter exists to prevent.
    if (entry.pendingRevision !== undefined || commands.busy(deviceId))
      return "skipped";

    const revision = entry.revision;

    // No `try` here, unlike the write path above, and the asymmetry is the
    // point. A rejected *write* leaves a device stranded in `pending` and has
    // to be settled. A rejected *read* has nothing to settle — the entry keeps
    // whatever it had — so the cheapest correct thing is to let it abort the
    // cycle and be absorbed by the scheduler's own catch, which turns it into
    // "this cycle told us nothing".
    //
    // Confirmed by mutation rather than assumed: catching here as well survives
    // the suite, because the scheduler's catch already holds the line.
    const result: Result<LightState> = await limiterFor(origin).run("poll", () =>
      driver.readState({
        connectionId: origin.connectionId,
        key: entry.descriptor.key,
      }),
    );

    if (result.ok) {
      misses.delete(deviceId);
      actions.settlePoll(deviceId, revision, { kind: "state", state: result.value });
      return "ok";
    }

    // Non-transport errors are definitive; report at once. See the header.
    if (result.error.kind !== "transport") {
      misses.delete(deviceId);
      actions.settlePoll(deviceId, revision, { kind: "failed", error: result.error });
      return "failed";
    }

    const seen = (misses.get(deviceId) ?? 0) + 1;
    misses.set(deviceId, seen);
    if (seen >= policyFor(origin.pluginId).offlineAfter) {
      actions.settlePoll(deviceId, revision, { kind: "failed", error: result.error });
    }
    return "failed";
  };

  /**
   * One poll cycle for one connection.
   *
   * Sequential `await` in a loop, which a linter will flag as a missed
   * `Promise.all`. It is deliberate: the limiter would serialise them anyway, and
   * firing all eight at once only moves the queue from here into the limiter
   * while making the skip check above read a snapshot that is eight round trips
   * stale. Devices whose state changed under a concurrent write would then be
   * polled pointlessly.
   */
  const runCycle = async (connectionId: string): Promise<CycleOutcome> => {
    const origin = [...watched.values()].find(
      (candidate) => candidate.connectionId === connectionId,
    );
    if (!origin) return { attempted: 0, failed: 0 };

    let attempted = 0;
    let failed = 0;
    for (const entry of devicesOf(origin)) {
      if (!watched.has(connectionKey(origin.pluginId, connectionId))) break;
      const outcome = await readOne(origin, entry.descriptor.id);
      if (outcome === "skipped") continue;
      attempted += 1;
      if (outcome === "failed") failed += 1;
    }
    return { attempted, failed };
  };

  const scheduler: Scheduler = createScheduler({
    runCycle,
    // Resolved per cycle from whichever plugin owns the connection, so two
    // vendors with different budgets can be watched at once.
    pacing: (connectionId) => {
      const origin = [...watched.values()].find(
        (candidate) => candidate.connectionId === connectionId,
      );
      const policy = policyFor(origin?.pluginId ?? "");
      return { intervalMs: policy.pollIntervalMs, backoff: policy.backoff };
    },
    ...(options.visibility ? { visibility: options.visibility } : {}),
    ...(options.random ? { random: options.random } : {}),
  });

  /* ---------------------------------------------------------------------- */
  /* Surface                                                                */
  /* ---------------------------------------------------------------------- */

  return {
    watch: (origin) => {
      watched.set(connectionKey(origin.pluginId, origin.connectionId), origin);
      scheduler.add(origin.connectionId);
    },

    unwatch: (origin) => {
      const key = connectionKey(origin.pluginId, origin.connectionId);
      watched.delete(key);
      scheduler.remove(origin.connectionId);
      limiters
        .get(key)
        ?.clear(new Error(`connection ${origin.connectionId} was closed`));
      limiters.delete(key);
      for (const entry of devicesOf(origin)) {
        commands.forget(entry.descriptor.id);
        misses.delete(entry.descriptor.id);
      }
    },

    apply: (deviceId, patch) => {
      commands.push(deviceId, patch);
      // Nothing is poked here. The write returns the device's own state, which
      // `settleApply` records — so a poll on top of it would ask a question that
      // has just been answered.
    },

    refresh: async (connectionId) => {
      await runCycle(connectionId);
    },

    stop: () => {
      scheduler.stop();
      commands.stop();
      for (const limiter of limiters.values()) {
        limiter.clear(new Error("coordinator stopped"));
      }
      limiters.clear();
      watched.clear();
      misses.clear();
    },
  };
}

export { DEFAULT_BACKOFF, backoffDelay } from "./backoff.js";
export type { BackoffPolicy, RandomFn } from "./backoff.js";
export { DEFAULT_MIN_INTERVAL_MS, createLimiter } from "./limiter.js";
export type { Lane, Limiter, LimiterOptions } from "./limiter.js";
export { DEFAULT_DEBOUNCE_MS, createCommandQueue, mergePatches } from "./debounce.js";
export type { CommandQueue, CommandQueueOptions, SendPatch } from "./debounce.js";
export {
  DEFAULT_POLL_INTERVAL_MS,
  createScheduler,
  domVisibility,
} from "./scheduler.js";
export type {
  CycleOutcome,
  Scheduler,
  SchedulerOptions,
  VisibilitySource,
} from "./scheduler.js";
