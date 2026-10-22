/**
 * The loader: untrusted manifest in, guarded driver out.
 *
 * # One plugin failing must never cost another
 *
 * Every step below is isolated per plugin. A malformed manifest, an unparseable
 * module, an `activate` that throws, a driver missing a method — each produces a
 * `PluginRefusal` recorded on the registry, and the loop continues. That is the
 * whole reason the return value is a registry with a `refusals` list rather than
 * a thrown error: with a single throw, one bad plugin means the user's Hue lights
 * stop working and the app cannot say why.
 *
 * # Sequential on purpose
 *
 * Activation is cheap by contract ("do no I/O here beyond constructing
 * drivers"), so there is nothing to gain from concurrency, and two things to
 * lose: duplicate-id detection becomes order-dependent, and refusal order stops
 * being reproducible — which makes the tests flaky and the logs harder to read.
 */

import type {
  DriverPlugin,
  PluginExports,
  PluginManifest,
} from "@monkideck/plugin-api";

import { guardDriver, messageOf, type PluginFault } from "./boundary.js";
import {
  createPluginContext,
  unbackedCapabilities,
  type CapabilityBackends,
} from "./context.js";
import { checkApiVersion, parseManifest } from "./manifest-schema.js";
import { PluginRegistry, type PluginRefusal } from "./registry.js";

/**
 * A candidate plugin, before anything about it is trusted.
 *
 * `manifest` is `unknown` and `load` returns `unknown` because that is the
 * truth: both come from outside. Typing them any tighter would move the cast
 * upstream, where nothing checks it.
 */
export type DiscoveredPlugin = {
  /** Where it came from. Appears in refusal messages, so make it a path. */
  readonly source: string;
  /** Straight from disk. `undefined` when no manifest was found. */
  readonly manifest: unknown;
  readonly load: () => Promise<unknown>;
};

export type LoadOptions = {
  readonly backends?: CapabilityBackends;
  /** Override the host's contract version. Tests use it; production does not. */
  readonly hostApiVersion?: string;
  /** Called as each refusal is recorded, for dev-time logging. */
  readonly onRefusal?: (refusal: PluginRefusal) => void;
  /**
   * Register every accepted plugin's capabilities, then close the table.
   *
   * Called **exactly once**, after every manifest has been validated and
   * **before any plugin module is imported**. That ordering is the whole point:
   * `monkideck-core` refuses further grants once sealed, so if no plugin code has
   * run by the time this returns, no plugin can ever have granted itself an
   * allowlist. Without it, a plugin could simply invoke `acl_grant` for itself
   * with a wildcard pattern — see `core/src/runtime.rs`.
   *
   * If it throws, nothing is loaded at all: continuing would mean activating
   * plugins whose capabilities are in an unknown state.
   */
  readonly grantCapabilities?: (
    manifests: readonly PluginManifest[],
  ) => void | Promise<void>;
  /**
   * Withdraw one plugin's capabilities.
   *
   * Needed because capabilities are granted from the manifest in the first pass,
   * and a plugin can still be refused in the second for a reason only its *code*
   * reveals — `activate` throwing, a driver missing a method. Leaving a token
   * live for a plugin that never loaded would be a grant with no owner.
   */
  readonly revokeCapability?: (pluginId: string) => void | Promise<void>;
};

const DRIVER_METHODS = [
  "connect",
  "disconnect",
  "listDevices",
  "readState",
  "applyState",
] as const;

/**
 * Why a driver object cannot be trusted to have its methods.
 *
 * Checked at load rather than at call time. A driver missing `applyState`
 * otherwise fails as a `TypeError` inside the coordinator the first time a user
 * drags a slider — long after the information needed to diagnose it is gone.
 */
function driverShapeProblem(candidate: unknown): string | null {
  if (typeof candidate !== "object" || candidate === null) {
    return `is ${candidate === undefined ? "undefined" : typeof candidate}, not an object`;
  }
  const driver = candidate as Record<string, unknown>;
  for (const method of DRIVER_METHODS) {
    if (typeof driver[method] !== "function") return `has no ${method}() method`;
  }
  const schema = driver.configSchema as { steps?: unknown } | undefined;
  if (typeof schema !== "object" || schema === null || !Array.isArray(schema.steps)) {
    // Shallow on purpose: the *renderer* owns what a valid schema is, because it
    // is the only component that knows which field kinds it can draw. Full
    // validation lands with it in plan task 12, next to the code it constrains.
    return "has no configSchema with a steps array";
  }
  return null;
}

function exportsProblem(candidate: unknown): string | null {
  if (typeof candidate !== "object" || candidate === null) {
    return `activate() returned ${
      candidate === undefined ? "undefined" : typeof candidate
    }, expected an object`;
  }
  const drivers = (candidate as { drivers?: unknown }).drivers;
  if (drivers !== undefined && (typeof drivers !== "object" || drivers === null)) {
    return "activate() returned a `drivers` field that is not an object";
  }
  return null;
}

/**
 * Cross-check the manifest against what `activate` actually registered.
 *
 * Both directions matter, and for the same reason. Capabilities are granted from
 * the manifest, so the manifest has to remain a truthful description of the
 * plugin. A driver registered but not declared is undeclared code running with
 * declared privileges; a driver declared but not registered means the manifest
 * describes a plugin that does not exist. Either way the document the host makes
 * security decisions from is wrong, so the plugin is refused rather than
 * partially trusted.
 */
function contributionProblem(
  manifest: PluginManifest,
  drivers: Readonly<Record<string, unknown>>,
): string | null {
  const declared = new Set(manifest.contributes.drivers ?? []);
  const registered = new Set(Object.keys(drivers));

  const missing = [...declared].filter((id) => !registered.has(id));
  if (missing.length > 0) {
    return `declares driver(s) ${missing.map((id) => `"${id}"`).join(", ")} in contributes.drivers but activate() did not register them`;
  }
  const undeclared = [...registered].filter((id) => !declared.has(id));
  if (undeclared.length > 0) {
    return `activate() registered driver(s) ${undeclared.map((id) => `"${id}"`).join(", ")} that contributes.drivers does not declare`;
  }
  return null;
}

/**
 * Load every discovered plugin into a registry.
 *
 * Never throws for a plugin's sake. The only way out is a populated registry —
 * check `registry.refusals` to find out what did not make it.
 */
export async function loadPlugins(
  discovered: readonly DiscoveredPlugin[],
  options: LoadOptions = {},
): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  const backends = options.backends ?? {};

  const refuse = (source: string, reason: string, pluginId?: string): void => {
    const refusal: PluginRefusal = {
      source,
      ...(pluginId ? { pluginId } : {}),
      reason,
    };
    registry.refuse(refusal);
    options.onRefusal?.(refusal);
  };

  const onFault = (fault: PluginFault): void => registry.recordFault(fault);

  /* ---------------------------------------------------------------------- */
  /* Phase 1 — manifests only. No plugin code runs in this phase.           */
  /* ---------------------------------------------------------------------- */

  const accepted: { candidate: DiscoveredPlugin; manifest: PluginManifest }[] = [];
  const claimedIds = new Set<string>();

  for (const candidate of discovered) {
    const { source } = candidate;
    try {
      if (candidate.manifest === undefined) {
        refuse(source, "no manifest.json was found for this plugin");
        continue;
      }

      const parsed = parseManifest(candidate.manifest);
      if (!parsed.ok) {
        refuse(source, parsed.reason);
        continue;
      }
      const { manifest } = parsed;

      const version = checkApiVersion(manifest.apiVersion, options.hostApiVersion);
      if (!version.ok) {
        refuse(source, version.reason, manifest.id);
        continue;
      }

      // `claimedIds`, not `registry.has` — registration does not happen until
      // phase 3, so the registry is still empty here.
      if (claimedIds.has(manifest.id)) {
        // First wins. Ids are the namespace for keychain entries and stored
        // state, so a second plugin claiming an existing id would read and
        // overwrite the first one's secrets.
        refuse(
          source,
          `plugin id "${manifest.id}" is already loaded — ids must be unique because they namespace secrets and stored state`,
          manifest.id,
        );
        continue;
      }

      const unbacked = unbackedCapabilities(manifest, backends);
      if (unbacked.length > 0) {
        refuse(
          source,
          `declares capability/capabilities ${unbacked.join(", ")} that this host has no backend for`,
          manifest.id,
        );
        continue;
      }

      claimedIds.add(manifest.id);
      accepted.push({ candidate, manifest });
    } catch (thrown) {
      refuse(
        source,
        `unexpected failure while reading the manifest: ${messageOf(thrown)}`,
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Phase 2 — grant capabilities and seal, still with no plugin code run.   */
  /* ---------------------------------------------------------------------- */

  if (options.grantCapabilities) {
    try {
      await options.grantCapabilities(accepted.map((entry) => entry.manifest));
    } catch (thrown) {
      // Deliberately fatal for the whole load. Activating plugins whose
      // capabilities are in an unknown state is worse than starting with none.
      for (const entry of accepted) {
        refuse(
          entry.candidate.source,
          `capabilities could not be granted: ${messageOf(thrown)}`,
          entry.manifest.id,
        );
      }
      return registry;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Phase 3 — import and activate. The first plugin code to run.            */
  /* ---------------------------------------------------------------------- */

  for (const { candidate, manifest } of accepted) {
    const { source } = candidate;
    // A plugin refused from here on already holds granted capabilities.
    const refuseAndRevoke = async (reason: string): Promise<void> => {
      refuse(source, reason, manifest.id);
      await options.revokeCapability?.(manifest.id);
    };
    try {
      let moduleValue: unknown;
      try {
        moduleValue = await candidate.load();
      } catch (thrown) {
        await refuseAndRevoke(`failed to import: ${messageOf(thrown)}`);
        continue;
      }

      const activate = (moduleValue as { activate?: unknown } | null | undefined)
        ?.activate;
      if (typeof activate !== "function") {
        await refuseAndRevoke("exports no activate() function");
        continue;
      }

      const context = createPluginContext(manifest, backends);

      let exportsValue: unknown;
      try {
        exportsValue = await (activate as (ctx: unknown) => unknown)(context);
      } catch (thrown) {
        await refuseAndRevoke(`activate() threw: ${messageOf(thrown)}`);
        continue;
      }

      const shape = exportsProblem(exportsValue);
      if (shape) {
        await refuseAndRevoke(shape);
        continue;
      }

      const rawDrivers =
        ((exportsValue as PluginExports).drivers as
          Readonly<Record<string, unknown>> | undefined) ?? {};

      const contribution = contributionProblem(manifest, rawDrivers);
      if (contribution) {
        await refuseAndRevoke(contribution);
        continue;
      }

      const guarded = new Map<string, DriverPlugin>();
      let driverProblem: string | null = null;
      for (const [driverId, raw] of Object.entries(rawDrivers)) {
        const problem = driverShapeProblem(raw);
        if (problem) {
          driverProblem = `driver "${driverId}" ${problem}`;
          break;
        }
        guarded.set(
          driverId,
          guardDriver(raw as DriverPlugin, {
            pluginId: manifest.id,
            driverId,
            onFault,
          }),
        );
      }
      if (driverProblem) {
        await refuseAndRevoke(driverProblem);
        continue;
      }

      const deactivate = (moduleValue as { deactivate?: unknown }).deactivate;
      registry.register({
        manifest,
        drivers: guarded,
        ...(typeof deactivate === "function"
          ? { deactivate: deactivate as () => void | Promise<void> }
          : {}),
      });
    } catch (thrown) {
      // A plugin should not be able to reach here — every step above handles its
      // own failure. If one does, it still costs only itself.
      await refuseAndRevoke(`unexpected failure while loading: ${messageOf(thrown)}`);
    }
  }

  return registry;
}
