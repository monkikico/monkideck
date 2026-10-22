/**
 * `@monkideck/plugin-api` — the plugin contract.
 *
 * The single most load-bearing file in MonkiDeck: every later decision either
 * follows from this contract or fights it.
 *
 * # Rules this package lives by
 *
 * 1. **Zero runtime dependencies.** No `dependencies` in package.json, and no
 *    imports that are not relative. An ESLint boundary rule enforces it.
 * 2. **No behaviour.** One exported constant (`PLUGIN_API_VERSION`); everything
 *    else is a type and vanishes at compile time. Runtime validation of
 *    untrusted manifests lives in `packages/host`, which is allowed
 *    dependencies.
 * 3. **Payloads are JSON-serialisable.** Enforced at compile time by
 *    `IsSerialisable` — see json.ts for why, and for why `PluginContext` and
 *    `DriverPlugin` are exempt.
 * 4. **Written as though plugins were already remote.** They are not, in v0 —
 *    they share the webview realm. The contract pretends otherwise so that the
 *    day they do not, nothing here has to change.
 */

export { PLUGIN_API_VERSION } from "./version.js";

export type {
  Expect,
  IsSerialisable,
  JsonObject,
  JsonPrimitive,
  JsonValue,
} from "./json.js";

export type { Err, Ok, PluginError, PluginErrorKind, Result } from "./errors.js";

export type {
  DriverId,
  HttpHostRule,
  PluginCapabilities,
  PluginContributions,
  PluginId,
  PluginManifest,
  TlsPolicy,
} from "./manifest.js";

export type {
  HttpCapability,
  HttpMethod,
  HttpRequest,
  HttpResponse,
  LogFn,
  LogLevel,
  PluginContext,
  SecretsCapability,
  StoreCapability,
} from "./context.js";

export type {
  DeviceDescriptor,
  DeviceRef,
  DeviceSupports,
  DriverDevice,
  LightColor,
  LightState,
  LightStatePatch,
} from "./state.js";

export type {
  ConfigAwaitActionStep,
  ConfigField,
  ConfigFormStep,
  ConfigSchema,
  ConfigStep,
  ConnectionConfig,
} from "./config-schema.js";

export type {
  ActivateFn,
  ConnectOutcome,
  DeactivateFn,
  DriverPlugin,
  PluginExports,
  PluginModule,
} from "./driver.js";
