//! The three capability-gated transports.
//!
//! Each one mirrors a capability group on the contract's `PluginContext`, and
//! each takes `plugin_id` as its first argument — supplied by the host, never
//! reachable from plugin input. The fourth group, `log`, needs no privilege and
//! stays in the host.
//!
//! | module      | contract capability | what gates it                          |
//! |-------------|---------------------|----------------------------------------|
//! | [`http`]    | `ctx.http`          | [`crate::acl`] + TLS-keyed client pool |
//! | [`secrets`] | `ctx.secrets`       | keychain account namespace             |
//! | [`store`]   | `ctx.store`         | one JSON file per plugin               |
//!
//! Nothing here decides *whether* a plugin holds a capability — that is the
//! host's job, from the manifest. These modules assume the caller has the
//! capability and enforce its boundaries.

pub mod http;
pub mod secrets;
pub mod store;

pub use http::{HttpRequest, HttpResponse, HttpTransport};
pub use secrets::{KeyringStore, MemoryStore, SecretStore, SecretsTransport};
pub use store::StoreTransport;
