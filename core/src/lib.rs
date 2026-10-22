//! MonkiDeck core — the privileged logic layer.
//!
//! # Invariant
//!
//! **This crate must never depend on `tauri`.** Everything here is plain Rust
//! that can be tested with `cargo test -p monkideck-core`, with no windowing
//! layer, no webview, and no application lifecycle. The Tauri-specific glue
//! lives in the `monkideck-app` crate (`src-tauri/`), which is deliberately
//! thin: argument mapping and error conversion only.
//!
//! Two things follow from that:
//!
//! 1. The allowlist, TLS policy and store logic are unit-testable directly,
//!    which is the whole reason the split exists.
//! 2. Swapping the shell (Electron, Electrobun, a CLI, a headless test harness)
//!    means rewriting the adapter, not this crate.
//!
//! Verify the invariant with:
//!
//! ```text
//! cargo tree -p monkideck-core | grep tauri   # must print nothing
//! ```
//!
//! # What lives here
//!
//! The three capability-gated transports a plugin is allowed to reach, and the
//! ACL that gates the first of them:
//!
//! | module      | capability     | gate                                        |
//! |-------------|----------------|---------------------------------------------|
//! | [`acl`]     | —              | per-plugin host allowlist and TLS policy    |
//! | [`http`]    | `ctx.http`     | [`acl`], then a TLS-policy-keyed client     |
//! | [`secrets`] | `ctx.secrets`  | per-plugin keychain namespace               |
//! | [`store`]   | `ctx.store`    | per-plugin JSON file, keys never hit the FS |
//!
//! Logging (`ctx.log`) needs no privilege and stays in the host.
//!
//! [`Runtime`] wires those three together and is what the shell adapter holds.
//! It is also where `plugin_id` stops being an argument — see the next section.
//!
//! # The one rule
//!
//! **A caller never names a plugin.** The module-level functions take a
//! `plugin_id` because their callers are trusted Rust, but the surface the shell
//! exposes over IPC is [`Runtime`], whose every method takes an opaque
//! [`CapabilityToken`] instead. Core owns the token → plugin-id mapping, so there
//! is no argument through which one plugin could name another. See
//! [`runtime`] for what that does and does not achieve while plugins share a
//! webview realm.
//!
//! [`http`]: transport::http
//! [`secrets`]: transport::secrets
//! [`store`]: transport::store

pub mod acl;
pub mod error;
pub mod naming;
pub mod runtime;
pub mod transport;

pub use acl::{Acl, Authorisation, HostRule, TlsPolicy};
pub use error::{CoreError, CoreResult, ErrorKind};
pub use runtime::{CapabilityToken, Runtime};

use serde::{Deserialize, Serialize};

/// The version of this crate, as compiled.
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Result of a core health probe.
///
/// Deliberately serialisable: the scaffold round-trips this through Tauri IPC
/// to the webview, which proves the whole
/// `webview -> IPC -> adapter -> core -> back` path works before any real
/// transport exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    /// Version of `monkideck-core` that answered.
    pub core_version: String,
    /// Whether core considers itself operational.
    pub ok: bool,
}

/// Probe core and report what answered.
pub fn health() -> Health {
    Health {
        core_version: version().to_string(),
        ok: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_not_empty() {
        assert!(!version().is_empty());
    }

    #[test]
    fn health_reports_ok_and_its_own_version() {
        let h = health();
        assert!(h.ok);
        assert_eq!(h.core_version, version());
    }

    /// The IPC boundary is JSON, so anything crossing it must round-trip
    /// through serde without loss. Guarding this in core keeps the adapter
    /// free of serialisation concerns.
    #[test]
    fn health_round_trips_through_json() {
        let h = health();
        let json = serde_json::to_string(&h).expect("serialise");
        let back: Health = serde_json::from_str(&json).expect("deserialise");
        assert_eq!(h, back);
    }

    /// The frontend reads `coreVersion`, not `core_version` — lock the casing
    /// so a future field rename cannot silently break the webview contract.
    #[test]
    fn health_serialises_as_camel_case() {
        let json = serde_json::to_value(health()).expect("serialise");
        assert!(json.get("coreVersion").is_some(), "expected camelCase key");
        assert!(json.get("core_version").is_none(), "snake_case leaked");
    }
}
