//! Secrets, in the OS keychain, namespaced per plugin.
//!
//! This is where the Hue application key lives, and the only place it may live.
//! Never the JSON store, never a log line, never a fixture.
//!
//! # Why there is a trait here
//!
//! The interesting logic in this module is the namespacing and the size check.
//! The keychain itself is the operating system's, and testing it would mean
//! writing real credentials into the developer's Windows Credential Manager on
//! every `cargo test` — polluting their machine, failing in CI where no keychain
//! exists, and testing Microsoft's code rather than ours.
//!
//! So [`SecretStore`] is the seam. [`KeyringStore`] is the real one;
//! [`MemoryStore`] is used by the tests and is also what a headless harness
//! would want. One `#[ignore]`d test exercises the real keychain for manual
//! verification, which is the right place for a check that needs a logged-in
//! desktop session.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::error::{CoreError, CoreResult};
use crate::naming::{namespaced, validate_key, validate_plugin_id};

/// Windows Credential Manager's `CRED_MAX_CREDENTIAL_BLOB_SIZE` is 2560 bytes,
/// and `keyring` stores the password as UTF-16 there, so the budget is measured
/// in UTF-16 bytes rather than in characters or UTF-8 length.
///
/// Enforced on **every** platform, not just Windows. A secret that fits on Linux
/// but not on Windows would be a bug that only reproduces on one machine, and
/// the contract documents a single limit.
pub const MAX_SECRET_UTF16_BYTES: usize = 2560;

/// The keychain service name every MonkiDeck credential is filed under.
pub const SERVICE: &str = "MonkiDeck";

/// Somewhere a string can be kept confidentially, addressed by account name.
///
/// Implementors receive an **already-namespaced** account name and should not
/// attempt any validation of their own.
pub trait SecretStore: Send + Sync {
    fn get(&self, account: &str) -> CoreResult<Option<String>>;
    fn set(&self, account: &str, value: &str) -> CoreResult<()>;
    fn delete(&self, account: &str) -> CoreResult<()>;
}

/// The real thing: Windows Credential Manager, macOS Keychain, or Secret Service.
#[derive(Debug, Clone)]
pub struct KeyringStore {
    service: String,
}

impl KeyringStore {
    pub fn new() -> Self {
        Self {
            service: SERVICE.to_owned(),
        }
    }

    /// A distinct service name, so a test or a second build can be isolated from
    /// the real credentials.
    pub fn with_service(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, account: &str) -> CoreResult<keyring::Entry> {
        keyring::Entry::new(&self.service, account).map_err(map_keyring_error)
    }
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, account: &str) -> CoreResult<Option<String>> {
        match self.entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            // Absent is a normal state, not an error — the contract is explicit
            // that `get` answers `Ok(null)` when nothing is stored.
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(cause) => Err(map_keyring_error(cause)),
        }
    }

    fn set(&self, account: &str, value: &str) -> CoreResult<()> {
        self.entry(account)?
            .set_password(value)
            .map_err(map_keyring_error)
    }

    fn delete(&self, account: &str) -> CoreResult<()> {
        match self.entry(account)?.delete_credential() {
            // Deleting something already absent is success: teardown paths call
            // this without knowing whether pairing ever completed.
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(cause) => Err(map_keyring_error(cause)),
        }
    }
}

/// The keychain being unavailable is a failure to complete an operation, not a
/// rejected credential — so it maps to `transport`, and `auth` is reserved for
/// what it means in the contract: a credential the *device* refused.
fn map_keyring_error(cause: keyring::Error) -> CoreError {
    match cause {
        keyring::Error::NoEntry => CoreError::transport_permanent("no such credential"),
        keyring::Error::TooLong(what, limit) => CoreError::contract(format!(
            "the OS keychain refused the {what}: it exceeds {limit} bytes"
        )),
        keyring::Error::Invalid(what, why) => {
            CoreError::contract(format!("the OS keychain rejected the {what}: {why}"))
        }
        other => CoreError::transport(format!("the OS keychain is unavailable: {other}")),
    }
}

/// An in-memory store for tests and headless harnesses.
///
/// Not `cfg(test)`: `packages/host`'s eventual integration harness and any
/// non-desktop build need a working `SecretStore` too, and gating it on `test`
/// would mean maintaining a second copy elsewhere.
#[derive(Debug, Default)]
pub struct MemoryStore {
    entries: Mutex<HashMap<String, String>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Every account name currently held. Lets a test assert on the *namespaced*
    /// keys rather than trusting the transport's own report of them.
    pub fn accounts(&self) -> Vec<String> {
        let mut accounts: Vec<String> = self
            .entries
            .lock()
            .expect("memory store poisoned")
            .keys()
            .cloned()
            .collect();
        accounts.sort();
        accounts
    }
}

impl SecretStore for MemoryStore {
    fn get(&self, account: &str) -> CoreResult<Option<String>> {
        Ok(self
            .entries
            .lock()
            .expect("memory store poisoned")
            .get(account)
            .cloned())
    }

    fn set(&self, account: &str, value: &str) -> CoreResult<()> {
        self.entries
            .lock()
            .expect("memory store poisoned")
            .insert(account.to_owned(), value.to_owned());
        Ok(())
    }

    fn delete(&self, account: &str) -> CoreResult<()> {
        self.entries
            .lock()
            .expect("memory store poisoned")
            .remove(account);
        Ok(())
    }
}

/// The capability itself: validation, namespacing, and the size ceiling.
pub struct SecretsTransport<S: SecretStore> {
    store: S,
}

impl<S: SecretStore> SecretsTransport<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    fn account(plugin_id: &str, key: &str) -> CoreResult<String> {
        validate_plugin_id(plugin_id)?;
        validate_key("secret", key)?;
        Ok(namespaced(plugin_id, key))
    }

    pub fn get(&self, plugin_id: &str, key: &str) -> CoreResult<Option<String>> {
        self.store.get(&Self::account(plugin_id, key)?)
    }

    pub fn set(&self, plugin_id: &str, key: &str, value: &str) -> CoreResult<()> {
        let account = Self::account(plugin_id, key)?;

        let utf16_bytes = value.encode_utf16().count() * 2;
        if utf16_bytes > MAX_SECRET_UTF16_BYTES {
            // Loudly, never truncated: a silently shortened credential is
            // indistinguishable from a wrong one, and the resulting bug looks
            // like the device rejecting a valid key.
            return Err(CoreError::contract(format!(
                "secret is {utf16_bytes} bytes as UTF-16 and the OS keychain limit is {MAX_SECRET_UTF16_BYTES}"
            )));
        }

        self.store.set(&account, value)
    }

    pub fn delete(&self, plugin_id: &str, key: &str) -> CoreResult<()> {
        self.store.delete(&Self::account(plugin_id, key)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;

    fn transport() -> SecretsTransport<MemoryStore> {
        SecretsTransport::new(MemoryStore::new())
    }

    #[test]
    fn round_trips_a_secret() {
        let transport = transport();
        assert_eq!(transport.get("hue", "app-key").expect("get"), None);
        transport.set("hue", "app-key", "abc123").expect("set");
        assert_eq!(
            transport.get("hue", "app-key").expect("get"),
            Some("abc123".to_owned())
        );
        transport.delete("hue", "app-key").expect("delete");
        assert_eq!(transport.get("hue", "app-key").expect("get"), None);
    }

    #[test]
    fn deleting_an_absent_secret_succeeds() {
        assert!(transport().delete("hue", "never-written").is_ok());
    }

    /// The core promise of the capability, asserted on the real account names
    /// rather than on the transport's own behaviour.
    #[test]
    fn one_plugin_cannot_read_another_plugins_secret() {
        let transport = transport();
        transport.set("hue", "token", "hue-secret").expect("set");
        transport
            .set("elgato", "token", "elgato-secret")
            .expect("set");

        assert_eq!(
            transport.get("hue", "token").expect("get"),
            Some("hue-secret".to_owned())
        );
        assert_eq!(
            transport.get("elgato", "token").expect("get"),
            Some("elgato-secret".to_owned())
        );
        assert_eq!(
            transport.store().accounts(),
            vec!["elgato/token".to_owned(), "hue/token".to_owned()]
        );
    }

    #[test]
    fn deleting_one_plugins_secret_leaves_the_others_alone() {
        let transport = transport();
        transport.set("hue", "token", "a").expect("set");
        transport.set("elgato", "token", "b").expect("set");
        transport.delete("hue", "token").expect("delete");
        assert_eq!(transport.get("hue", "token").expect("get"), None);
        assert_eq!(
            transport.get("elgato", "token").expect("get"),
            Some("b".to_owned())
        );
    }

    #[test]
    fn traversal_in_a_key_cannot_reach_another_namespace() {
        let transport = transport();
        transport
            .set("elgato", "token", "elgato-secret")
            .expect("set");
        let error = transport
            .get("hue", "../elgato/token")
            .expect_err("should deny");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[test]
    fn an_invalid_plugin_id_is_denied() {
        assert!(transport().get("../hue", "token").is_err());
        assert!(transport().set("Hue", "token", "x").is_err());
    }

    #[test]
    fn an_oversized_secret_fails_loudly_rather_than_truncating() {
        let transport = transport();
        let oversized = "a".repeat(MAX_SECRET_UTF16_BYTES / 2 + 1);
        let error = transport
            .set("hue", "app-key", &oversized)
            .expect_err("should refuse");
        assert_eq!(error.kind, ErrorKind::Contract);
        assert_eq!(transport.get("hue", "app-key").expect("get"), None);
    }

    /// The limit is measured in UTF-16 bytes, so a string of two-byte characters
    /// hits it at half the character count a naive UTF-8 check would allow.
    #[test]
    fn the_size_limit_counts_utf16_bytes_not_characters() {
        let transport = transport();
        let at_limit = "a".repeat(MAX_SECRET_UTF16_BYTES / 2);
        assert!(transport.set("hue", "ascii", &at_limit).is_ok());

        // Each of these is one UTF-16 code unit but three UTF-8 bytes; a check
        // written against `str::len()` would wrongly reject this.
        let cyrillic = "\u{0416}".repeat(MAX_SECRET_UTF16_BYTES / 2);
        assert!(transport.set("hue", "cyrillic", &cyrillic).is_ok());

        let over = "\u{0416}".repeat(MAX_SECRET_UTF16_BYTES / 2 + 1);
        assert!(transport.set("hue", "over", &over).is_err());
    }

    #[test]
    fn an_empty_secret_is_storable() {
        // Not a special case, but worth pinning: some keychains dislike it, and
        // a driver clearing a credential by writing "" should not silently fail.
        let transport = transport();
        assert!(transport.set("hue", "token", "").is_ok());
        assert_eq!(
            transport.get("hue", "token").expect("get"),
            Some(String::new())
        );
    }

    /// Touches the real OS keychain, so it is not part of the normal run.
    /// Run with `cargo test -p monkideck-core -- --ignored keyring`.
    #[test]
    #[ignore = "writes to the real OS keychain; run manually on a desktop session"]
    fn real_keyring_round_trips() {
        let transport =
            SecretsTransport::new(KeyringStore::with_service("MonkiDeck-test-do-not-use"));
        transport.set("fake", "probe", "value").expect("set");
        assert_eq!(
            transport.get("fake", "probe").expect("get"),
            Some("value".to_owned())
        );
        transport.delete("fake", "probe").expect("delete");
        assert_eq!(transport.get("fake", "probe").expect("get"), None);
    }
}
