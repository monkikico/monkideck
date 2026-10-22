/**
 * The two implementations of `CapabilityBackends`, and the error mapping both
 * sides of the IPC boundary share.
 *
 * `createTauriTransport` and `createMockTransport` are interchangeable: both
 * produce backends that go through the same `createPluginContext`, so a driver
 * cannot tell them apart. That is the property that lets tasks 10 and 11 write
 * real drivers against recorded fixtures and have them work unchanged against
 * hardware.
 *
 * Note that importing this barrel pulls in `@tauri-apps/api`, because
 * `tauri-transport` is re-exported here. That costs nothing today — the package
 * has no import-time side effects, and it resolves from this package's own
 * dependencies — but if the host ever needs to be consumed somewhere Tauri must
 * not appear at all, the fix is a subpath export (`@monkideck/host/transport/tauri`)
 * rather than a restructure.
 */

export { createMockTransport } from "./mock-transport.js";
export type {
  MockHttpFixture,
  MockLogLine,
  MockTransport,
  MockTransportOptions,
  RecordedRequest,
} from "./mock-transport.js";

export { createTauriTransport, isTauriAvailable } from "./tauri-transport.js";
export type {
  InvokeFn,
  TauriTransport,
  TauriTransportOptions,
} from "./tauri-transport.js";

export type { HostStoreBackend } from "./host-store.js";

export { isPluginErrorLike, toPluginError } from "./errors.js";
