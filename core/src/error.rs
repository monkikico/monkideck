//! The error taxonomy, shared verbatim with the TypeScript side.
//!
//! # Why the shape is copied rather than invented
//!
//! `packages/plugin-api/src/errors.ts` defines five error kinds, and the reason
//! there are exactly five is that each one demands a different response from the
//! UI: retry with backoff, prompt re-pairing, show the device's own message, fix
//! a manifest, or fault the connection. That only works if the *kind* survives
//! the trip from `reqwest` up through IPC into a React component.
//!
//! So this is deliberately not an idiomatic Rust error enum with one variant per
//! failure site. It is the same struct the webview already understands, with
//! serde attributes chosen so the JSON matches the TypeScript type exactly:
//! `camelCase` fields, `kebab-case` kind values, and absent options omitted
//! rather than serialised as `null` (the contract's optionals mean *absent*).
//!
//! There is a test asserting that byte-for-byte, because a silent rename here
//! would surface as a `contract` error in the webview with no obvious cause.

use serde::{Deserialize, Serialize};

/// The five kinds. Serialises to `"transport"`, `"auth"`, `"device"`,
/// `"capability-denied"`, `"contract"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorKind {
    /// Network, timeout, DNS, or TLS failure. The request did not complete.
    Transport,
    /// A credential was rejected or is missing. Usually means "re-pair".
    Auth,
    /// The device completed the request and reported a failure of its own.
    Device,
    /// The caller asked for something its manifest does not grant.
    CapabilityDenied,
    /// A contract violation: wrong shape, broken rule, impossible state.
    Contract,
}

/// A serialisable error, identical in shape to the TypeScript `PluginError`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{kind:?}: {message}")]
pub struct CoreError {
    pub kind: ErrorKind,
    /// Human-readable and safe to show in the UI. **Must never contain a secret.**
    pub message: String,
    /// Advisory: could a retry plausibly succeed?
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retryable: Option<bool>,
    /// HTTP status, when the error came from a device response.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub status: Option<u16>,
    /// Structured detail for logs. **Must never contain a secret.**
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub detail: Option<serde_json::Value>,
}

impl CoreError {
    fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            retryable: None,
            status: None,
            detail: None,
        }
    }

    /// The request did not complete. `retryable` defaults to true, because that
    /// is what a transport failure usually means for a device on a LAN.
    pub fn transport(message: impl Into<String>) -> Self {
        Self {
            retryable: Some(true),
            ..Self::new(ErrorKind::Transport, message)
        }
    }

    /// A transport failure that retrying cannot fix — a malformed URL, an
    /// unsupported scheme, a body that is not valid text.
    pub fn transport_permanent(message: impl Into<String>) -> Self {
        Self {
            retryable: Some(false),
            ..Self::new(ErrorKind::Transport, message)
        }
    }

    /// The caller asked for something outside its grant. Never retryable: this
    /// always means a manifest is wrong, never that something transient happened.
    pub fn capability_denied(message: impl Into<String>) -> Self {
        Self {
            retryable: Some(false),
            ..Self::new(ErrorKind::CapabilityDenied, message)
        }
    }

    pub fn device(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Device, message)
    }

    pub fn auth(message: impl Into<String>) -> Self {
        Self {
            retryable: Some(false),
            ..Self::new(ErrorKind::Auth, message)
        }
    }

    pub fn contract(message: impl Into<String>) -> Self {
        Self {
            retryable: Some(false),
            ..Self::new(ErrorKind::Contract, message)
        }
    }

    #[must_use]
    pub fn with_detail(mut self, detail: serde_json::Value) -> Self {
        self.detail = Some(detail);
        self
    }

    #[must_use]
    pub fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }
}

pub type CoreResult<T> = Result<T, CoreError>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The wire shape is a contract with the TypeScript side, so it is asserted
    /// literally rather than described. A rename here without a matching change
    /// in `errors.ts` would surface in the webview as an unexplained
    /// `contract` error.
    #[test]
    fn serialises_exactly_as_the_typescript_plugin_error() {
        let error = CoreError::capability_denied("host not allowed");
        assert_eq!(
            serde_json::to_value(&error).expect("serialise"),
            json!({
                "kind": "capability-denied",
                "message": "host not allowed",
                "retryable": false,
            })
        );
    }

    /// `exactOptionalPropertyTypes` on the TypeScript side means an absent
    /// optional must be *absent*, not `null`. A serialised `null` would fail the
    /// host's own boundary check.
    #[test]
    fn absent_options_are_omitted_not_null() {
        let json = serde_json::to_value(CoreError::device("bulb unreachable")).expect("serialise");
        let object = json.as_object().expect("object");
        assert!(!object.contains_key("status"), "status leaked as null");
        assert!(!object.contains_key("detail"), "detail leaked as null");
        assert!(
            !object.contains_key("retryable"),
            "device() should not assert retryability it cannot know"
        );
    }

    #[test]
    fn every_kind_uses_the_contract_spelling() {
        let spellings: Vec<String> = [
            ErrorKind::Transport,
            ErrorKind::Auth,
            ErrorKind::Device,
            ErrorKind::CapabilityDenied,
            ErrorKind::Contract,
        ]
        .iter()
        .map(|kind| {
            serde_json::to_value(kind)
                .expect("serialise")
                .as_str()
                .expect("string")
                .to_owned()
        })
        .collect();

        assert_eq!(
            spellings,
            vec![
                "transport",
                "auth",
                "device",
                "capability-denied",
                "contract"
            ]
        );
    }

    #[test]
    fn round_trips_with_every_field_populated() {
        let error = CoreError::transport("timed out")
            .with_status(504)
            .with_detail(json!({ "elapsedMs": 5000 }));
        let json = serde_json::to_string(&error).expect("serialise");
        let back: CoreError = serde_json::from_str(&json).expect("deserialise");
        assert_eq!(error, back);
    }

    /// A transport failure is retryable by default and a denial never is —
    /// the coordinator's backoff logic reads this field, so the defaults matter.
    #[test]
    fn retryability_defaults_reflect_what_the_coordinator_should_do() {
        assert_eq!(CoreError::transport("x").retryable, Some(true));
        assert_eq!(CoreError::transport_permanent("x").retryable, Some(false));
        assert_eq!(CoreError::capability_denied("x").retryable, Some(false));
        assert_eq!(CoreError::auth("x").retryable, Some(false));
    }
}
