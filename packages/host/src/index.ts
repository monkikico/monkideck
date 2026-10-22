/**
 * `@monkideck/host` — the trusted side of the plugin boundary.
 *
 * Where `@monkideck/plugin-api` *describes* the contract, this package
 * *enforces* it. The division is deliberate and load-bearing: the contract must
 * stay dependency-free so plugins can be built against it and, later, loaded at
 * runtime; enforcement needs a schema validator, knowledge of what this
 * particular host can back, and the authority to refuse.
 *
 * The one rule to keep in mind when adding to this package: **a plugin's code
 * runs, but a plugin's data is never trusted.** Manifests are parsed, return
 * values are shape-checked, payloads are walked, and every call is wrapped.
 */

export { discoverBundledPlugins } from "./discovery.js";

export {
  CONNECTIONS_KEY,
  SCHEMA_VERSION,
  createConnectionsStore,
  needsReRegistration,
  parseConnections,
  restoreConnections,
  toFile,
} from "./connections/index.js";
export type {
  ConnectionsFile,
  ConnectionsStore,
  ConnectionsStoreOptions,
  NewConnection,
  ParseOutcome,
  ParsedConnections,
  RejectedRecord,
  ResolveDriver,
  RestoreOutcome,
  StoredConnection,
} from "./connections/index.js";

export { loadPlugins } from "./loader.js";
export type { DiscoveredPlugin, LoadOptions } from "./loader.js";

export { PluginRegistry, composeDeviceId, toDeviceDescriptors } from "./registry.js";
export type { DriverEntry, LoadedPlugin, PluginRefusal } from "./registry.js";

export {
  boundaryChecksEnabled,
  capabilityDenied,
  checkBoundaryPayload,
  contractError,
  findSerialisationProblem,
  guardDriver,
  messageOf,
} from "./boundary.js";
export type {
  FaultSink,
  GuardOptions,
  PluginFault,
  SerialisationProblem,
} from "./boundary.js";

export { createPluginContext, unbackedCapabilities } from "./context.js";
export type {
  CapabilityBackends,
  HttpBackend,
  LogBackend,
  SecretsBackend,
  StoreBackend,
} from "./context.js";

export { checkApiVersion, parseManifest } from "./manifest-schema.js";
export type { ManifestParse, VersionCheck } from "./manifest-schema.js";

export {
  createMockTransport,
  createTauriTransport,
  isPluginErrorLike,
  isTauriAvailable,
  toPluginError,
} from "./transport/index.js";
export type {
  HostStoreBackend,
  InvokeFn,
  MockHttpFixture,
  MockLogLine,
  MockTransport,
  MockTransportOptions,
  RecordedRequest,
  TauriTransport,
  TauriTransportOptions,
} from "./transport/index.js";

export {
  BRIGHTNESS_STEPS,
  ELGATO_MIRED_RANGE,
  HUE_MIREK_RANGE,
  MIRED_SCALE,
  clamp,
  clampBrightness,
  clampKelvin,
  kelvinStepAt,
  kelvinToMired,
  miredRangeToKelvin,
  miredToKelvin,
  sameBrightness,
  sameHue,
  sameKelvin,
  wrapHue,
} from "./model/units.js";
export type { KelvinRange, MiredRange } from "./model/units.js";

export { normalisePatch, normaliseState } from "./model/normalise.js";
export type {
  Adjustment,
  NormalisedPatch,
  NormalisedState,
} from "./model/normalise.js";

export {
  abandonPending,
  beginApply,
  initialEntry,
  mergePatch,
  sameLightState,
  settleApply,
  settlePoll,
  statusForError,
} from "./model/device.js";
export type {
  BeginApply,
  DeviceEntry,
  DeviceStatus,
  ReadOutcome,
} from "./model/device.js";

export {
  DEFAULT_BACKOFF,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_POLICY,
  DEFAULT_POLL_INTERVAL_MS,
  backoffDelay,
  createCommandQueue,
  createCoordinator,
  createLimiter,
  createScheduler,
  domVisibility,
  mergePatches,
} from "./coordinator/index.js";
export type {
  BackoffPolicy,
  CommandQueue,
  CommandQueueOptions,
  Coordinator,
  CoordinatorOptions,
  CoordinatorPolicy,
  CycleOutcome,
  DeviceStoreHandle,
  Lane,
  Limiter,
  LimiterOptions,
  RandomFn,
  Scheduler,
  SchedulerOptions,
  SendPatch,
  VisibilitySource,
} from "./coordinator/index.js";

export {
  createDevicesStore,
  deviceActions,
  devicesStore,
  useDevice,
  useDeviceIds,
  useDevices,
} from "./store/useDevices.js";
export type {
  DeviceOrigin,
  DevicesActions,
  DevicesState,
  DevicesStore,
} from "./store/useDevices.js";
