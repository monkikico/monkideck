export { CONNECTIONS_KEY, SCHEMA_VERSION, parseConnections, toFile } from "./schema.js";
export type {
  ConnectionsFile,
  ParseOutcome,
  ParsedConnections,
  RejectedRecord,
  StoredConnection,
} from "./schema.js";

export { createConnectionsStore } from "./store.js";
export type {
  ConnectionsStore,
  ConnectionsStoreOptions,
  NewConnection,
} from "./store.js";

export { needsReRegistration, restoreConnections } from "./restore.js";
export type { ResolveDriver, RestoreOutcome } from "./restore.js";
