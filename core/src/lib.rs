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
//! The capability-gated transport (`http`, `secrets`, `store`) and the ACL
//! arrive in plan task 6. This file currently carries only the health probe
//! used to prove the IPC path end to end.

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
