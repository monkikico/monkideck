/**
 * The plugin boundary: serialisability checks and the call guard.
 *
 * Everything here exists to make one sentence true — *nothing a plugin does can
 * corrupt or crash the host* — while plugins still share the webview realm and
 * could trivially do both. It is the enforcement half of the contract that
 * `@monkideck/plugin-api` only describes.
 *
 * # Why not just `structuredClone`
 *
 * The plan asked for "a dev-mode `structuredClone` round-trip assertion on all
 * boundary payloads". Measured against this runtime, that check is almost
 * entirely decorative. Of the values the contract's compile-time
 * `IsSerialisable` rejects, `structuredClone` accepts all but one:
 *
 * | value            | structuredClone | JSON                                 |
 * |------------------|-----------------|--------------------------------------|
 * | `new Date()`     | clones          | becomes a string, never a Date back  |
 * | `new Map()`      | clones          | becomes `{}` — data silently lost    |
 * | `new Set()`      | clones          | becomes `{}` — data silently lost    |
 * | `new Error()`    | clones          | becomes `{}` — kind and message lost |
 * | `1n` (bigint)    | clones          | **throws** at stringify time         |
 * | class instance   | clones          | methods silently stripped            |
 * | `NaN`/`Infinity` | clones          | becomes `null` — silent corruption   |
 * | `() => {}`       | **throws**      | key dropped                          |
 *
 * So `structuredClone` catches functions and nothing else, while v0's actual
 * transport is JSON — Tauri serialises IPC with serde_json. A `Map` returned
 * from a driver would pass the assertion and arrive as `{}`: precisely the
 * "looks like it worked, behaves differently" failure the assertion was meant
 * to prevent.
 *
 * The primary check is therefore a JSON-representability walk that reports the
 * **path** to the offending value — `result.value.devices[0].supports` rather
 * than `DataCloneError: could not be cloned`. `structuredClone` still runs
 * afterwards as a transferability sanity check, because the day plugins move to
 * a Worker that becomes the transport, and a bug in the walk should not be the
 * only thing between a payload and a silent data loss.
 *
 * Both are dev-only — see `boundaryChecksEnabled`.
 */

import type {
  ConnectOutcome,
  ConnectionConfig,
  DeviceRef,
  DriverDevice,
  DriverPlugin,
  LightState,
  LightStatePatch,
  PluginError,
  PluginErrorKind,
  Result,
} from "@monkideck/plugin-api";

/* -------------------------------------------------------------------------- */
/* Dev-only gate                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Whether boundary checks run.
 *
 * Read from `import.meta.env.DEV`, which Vite replaces with a literal at build
 * time, so the guarded bodies below become unreachable and are dropped by the
 * minifier in a production build. Verified by building a bundle and grepping
 * for a marker string rather than assumed — see docs/knowledges.
 *
 * True under Vitest (`import.meta.env.DEV === true`, `MODE === "test"`), so the
 * suite exercises the checks.
 */
export const boundaryChecksEnabled: boolean = import.meta.env.DEV;

/* -------------------------------------------------------------------------- */
/* JSON representability                                                      */
/* -------------------------------------------------------------------------- */

export type SerialisationProblem = {
  /** Dotted path to the offending value, e.g. `result.value.devices[0].name`. */
  readonly path: string;
  readonly problem: string;
};

/** Names the real type of a non-plain object, so the message is actionable. */
function describeObject(value: object): string {
  const tag = Object.prototype.toString.call(value).slice(8, -1);
  const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
  return ctor && ctor !== tag ? `${ctor} (a ${tag})` : `a ${tag}`;
}

/**
 * Find the first reason `value` would not survive a JSON round-trip, or null.
 *
 * Stricter than "`JSON.stringify` did not throw": values JSON *silently
 * mangles* are rejected too, because a brightness of `NaN` arriving as `null`
 * is worse than an error.
 *
 * `undefined` as an *object property value* is legal and deliberate — the
 * contract's `JsonValue` allows it, `exactOptionalPropertyTypes` produces it,
 * and `JSON.stringify` drops the key, which is exactly what an absent optional
 * field means.
 */
export function findSerialisationProblem(
  root: unknown,
  rootLabel = "value",
): SerialisationProblem | null {
  // Ancestors only, not everything seen: one `supports` object shared by two
  // devices is legal JSON, and a visited-set would misreport it as a cycle.
  const ancestors = new Set<object>();

  const walk = (value: unknown, path: string): SerialisationProblem | null => {
    switch (typeof value) {
      case "string":
      case "boolean":
      case "undefined":
        return null;
      case "number":
        return Number.isFinite(value)
          ? null
          : { path, problem: `${String(value)} becomes null in JSON` };
      case "bigint":
        return { path, problem: "a bigint cannot be JSON-stringified — it throws" };
      case "function":
        return { path, problem: "a function cannot cross the plugin boundary" };
      case "symbol":
        return { path, problem: "a symbol cannot cross the plugin boundary" };
      case "object":
        break;
      default:
        return { path, problem: `unsupported type "${typeof value}"` };
    }

    if (value === null) return null;
    const object = value as object;
    if (ancestors.has(object)) return { path, problem: "circular reference" };
    ancestors.add(object);
    try {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          const item: unknown = value[index];
          const itemPath = `${path}[${index}]`;
          if (item === undefined) {
            return {
              path: itemPath,
              problem: "undefined inside an array becomes null in JSON",
            };
          }
          const problem = walk(item, itemPath);
          if (problem) return problem;
        }
        return null;
      }

      // One check rejects Date, Map, Set, Error, RegExp, WeakMap, DOM nodes and
      // every class instance at once: none of them has Object.prototype.
      const proto: unknown = Object.getPrototypeOf(object);
      if (proto !== Object.prototype && proto !== null) {
        return {
          path,
          problem: `${describeObject(object)} is not a plain object — only plain objects and arrays cross the boundary`,
        };
      }

      for (const key of Object.keys(object)) {
        const problem = walk(
          (object as Record<string, unknown>)[key],
          `${path}.${key}`,
        );
        if (problem) return problem;
      }
      return null;
    } finally {
      ancestors.delete(object);
    }
  };

  return walk(root, rootLabel);
}

/**
 * Dev-only check. Returns the problem rather than throwing, so each caller
 * decides whether it is a host bug (throw) or a plugin bug (ContractError).
 *
 * Returns null in production, where the walk is compiled out entirely.
 */
export function checkBoundaryPayload(
  value: unknown,
  label: string,
): SerialisationProblem | null {
  if (!boundaryChecksEnabled) return null;

  const problem = findSerialisationProblem(value, label);
  if (problem) return problem;

  // Secondary: prove it survives the transport plugins will actually use once
  // they move to a Worker. Redundant if the walk is correct — which is the
  // point. This is the check that notices when it is not.
  try {
    structuredClone(value);
  } catch (cause) {
    return {
      path: label,
      problem: `structuredClone refused it: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    };
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Errors and faults                                                          */
/* -------------------------------------------------------------------------- */

const ERROR_KINDS: ReadonlySet<string> = new Set<PluginErrorKind>([
  "transport",
  "auth",
  "device",
  "capability-denied",
  "contract",
]);

export function contractError(
  message: string,
  detail?: Record<string, string>,
): PluginError {
  return { kind: "contract", message, retryable: false, ...(detail ? { detail } : {}) };
}

export function capabilityDenied(message: string): PluginError {
  return { kind: "capability-denied", message, retryable: false };
}

/** Best-effort message from an unknown throw. A plugin may throw anything. */
export function messageOf(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message || thrown.name;
  if (typeof thrown === "string") return thrown;
  try {
    return JSON.stringify(thrown) ?? String(thrown);
  } catch {
    return String(thrown);
  }
}

export type PluginFault = {
  readonly pluginId: string;
  readonly driverId?: string;
  readonly method?: string;
  /** Present when the faulting call identified a connection. */
  readonly connectionId?: string;
  readonly error: PluginError;
};

export type FaultSink = (fault: PluginFault) => void;

/* -------------------------------------------------------------------------- */
/* The call guard                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Is this actually a `Result`?
 *
 * A driver returning `undefined`, a bare value, or `{ok: "yes"}` is a contract
 * violation — and one that would otherwise surface as a `TypeError` deep in the
 * coordinator with nothing pointing back at the plugin that caused it.
 */
function resultProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null) {
    return `returned ${value === undefined ? "undefined" : typeof value}, expected a Result`;
  }
  const candidate = value as { ok?: unknown; error?: unknown };
  if (candidate.ok === true) return null;
  if (candidate.ok !== false) {
    return "returned an object without a boolean `ok`, so it is not a Result";
  }
  const error = candidate.error as { kind?: unknown; message?: unknown } | undefined;
  if (typeof error !== "object" || error === null) {
    return "returned `{ok: false}` without an `error` object";
  }
  if (typeof error.kind !== "string" || !ERROR_KINDS.has(error.kind)) {
    // Rejected rather than coerced: a plugin inventing an error kind would
    // otherwise poison the taxonomy the entire UI branches on.
    return `returned an error with kind ${JSON.stringify(
      error.kind,
    )}, which is not one of the five kinds`;
  }
  if (typeof error.message !== "string") {
    return "returned an error without a string `message`";
  }
  return null;
}

type GuardContext<T> = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly method: string;
  readonly onFault?: FaultSink | undefined;
  /** Connection this call concerns, resolved from the arguments or the result. */
  readonly connectionId: (result: Result<T> | undefined) => string | undefined;
};

/**
 * Run one call into a plugin so that no outcome can escape as an exception.
 *
 * Four failure modes collapse into `ContractError`: a synchronous throw, a
 * rejected promise, a return value that is not a `Result`, and (in dev) a
 * `Result` carrying a payload that cannot cross the boundary. All four are the
 * plugin's fault, all four are attributed to it by name, and none propagate.
 */
async function guardedCall<T>(
  invoke: () => Promise<Result<T>>,
  context: GuardContext<T>,
): Promise<Result<T>> {
  const attribute = (message: string): string =>
    `${context.pluginId}/${context.driverId}.${context.method}() ${message}`;

  const faulted = (error: PluginError, result?: Result<T>): Result<T> => {
    const connectionId = context.connectionId(result);
    context.onFault?.({
      pluginId: context.pluginId,
      driverId: context.driverId,
      method: context.method,
      ...(connectionId ? { connectionId } : {}),
      error,
    });
    return { ok: false, error };
  };

  let result: Result<T>;
  try {
    result = await invoke();
  } catch (thrown) {
    return faulted(
      contractError(
        attribute(`threw instead of returning a Result: ${messageOf(thrown)}`),
        { thrown: messageOf(thrown) },
      ),
    );
  }

  const shapeProblem = resultProblem(result);
  if (shapeProblem) return faulted(contractError(attribute(shapeProblem)));

  const payloadProblem = checkBoundaryPayload(result, "result");
  if (payloadProblem) {
    return faulted(
      contractError(
        attribute(
          `returned a value that cannot cross the plugin boundary: ${payloadProblem.problem} (at ${payloadProblem.path})`,
        ),
        { path: payloadProblem.path },
      ),
      result,
    );
  }

  return result;
}

export type GuardOptions = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly onFault?: FaultSink | undefined;
};

/**
 * Wrap a driver so every method is guarded.
 *
 * Written out per method rather than generically over the object's keys: each
 * method identifies its connection differently — `connect` only learns the id
 * from its own result — and a generic wrapper would have to erase the types to
 * find out. Five explicit blocks keep full type safety and put each
 * connection-id rule next to the call it describes.
 */
export function guardDriver(driver: DriverPlugin, options: GuardOptions): DriverPlugin {
  const { pluginId, driverId, onFault } = options;
  const base = { pluginId, driverId, onFault };
  const fixed = (connectionId: string) => () => connectionId;

  return {
    configSchema: driver.configSchema,

    connect: (config: ConnectionConfig) =>
      guardedCall<ConnectOutcome>(() => driver.connect(config), {
        ...base,
        method: "connect",
        // A failed connect has no connection to fault; a successful one names it.
        connectionId: (result) =>
          result?.ok === true && result.value.status === "connected"
            ? result.value.connectionId
            : undefined,
      }),

    disconnect: (connectionId: string) =>
      guardedCall<void>(() => driver.disconnect(connectionId), {
        ...base,
        method: "disconnect",
        connectionId: fixed(connectionId),
      }),

    listDevices: (connectionId: string) =>
      guardedCall<readonly DriverDevice[]>(() => driver.listDevices(connectionId), {
        ...base,
        method: "listDevices",
        connectionId: fixed(connectionId),
      }),

    readState: (ref: DeviceRef) =>
      guardedCall<LightState>(() => driver.readState(ref), {
        ...base,
        method: "readState",
        connectionId: fixed(ref.connectionId),
      }),

    applyState: (ref: DeviceRef, patch: LightStatePatch) =>
      guardedCall<LightState>(() => driver.applyState(ref, patch), {
        ...base,
        method: "applyState",
        connectionId: fixed(ref.connectionId),
      }),
  };
}
