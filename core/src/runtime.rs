//! `Runtime` — the object the shell adapter holds, and the only way in.
//!
//! Everything in this crate so far has taken a `plugin_id: &str`. That is fine
//! for a Rust API whose callers are trusted. It is **not** fine as an IPC
//! surface, and this module is the reason.
//!
//! # The problem: `plugin_id` is just an argument
//!
//! Plan task 7 requires that "the plugin ID is supplied by the host, never
//! accepted from plugin-controlled input, so a plugin cannot impersonate another
//! plugin's allowlist", and notes the risk: *if it can be spoofed from the
//! webview the capability model is decorative.*
//!
//! In v0 plugins are TypeScript sharing the webview realm, so `invoke` is
//! reachable from plugin code. If the IPC command were
//! `store_get(pluginId, key)`, the Hue plugin could read Elgato's stored state by
//! typing `"elgato"`. The host wrapper supplies the right id for well-behaved
//! plugins, and does nothing at all about a badly-behaved one.
//!
//! # The answer: an opaque capability token
//!
//! `grant` mints 32 bytes of OS randomness and returns it as a
//! [`CapabilityToken`]. Core keeps the token → plugin-id mapping; **no entry
//! point on this type accepts a plugin id.** The host holds the tokens in module
//! scope and hands each plugin a context whose methods close over its own token.
//!
//! A plugin therefore cannot name another plugin, because there is no argument
//! to name it with. To impersonate one it would have to extract a private
//! variable from another module's closure. That is a substantially harder thing
//! than typing a string, and it is the most that can be achieved while plugins
//! share a realm.
//!
//! **What this still does not fix:** a plugin in the same realm may be able to
//! reach the host's internals by other means, and it necessarily has its *own*
//! token. Real isolation arrives with the runtime loader (phase 1), when a
//! plugin lives in a Worker and receives only a message port. Until then the
//! capability model is strong defence in depth against *bugs* and imperfect
//! defence against *malice*.
//!
//! # Sealing
//!
//! `grant` stops working once [`Runtime::seal`] is called. Combined with the
//! host loading in two phases — validate every manifest and grant every
//! allowlist first, seal, and only then import and activate any plugin code —
//! this means **no plugin code has ever run while the capability table was still
//! open**. Without the seal, a plugin could simply call `acl_grant` for itself
//! with a wildcard pattern.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acl::{Acl, HostRule};
use crate::error::{CoreError, CoreResult};
use crate::naming::validate_plugin_id;
use crate::transport::http::{HttpRequest, HttpResponse, HttpTransport};
use crate::transport::secrets::{KeyringStore, SecretStore, SecretsTransport};
use crate::transport::store::StoreTransport;

/// Bytes of entropy per token. 32 bytes is 256 bits; guessing one over IPC is
/// not a threat model, so the map lookup does not need to be constant-time.
const TOKEN_BYTES: usize = 32;

/// An opaque bearer token identifying one plugin.
///
/// Serialises as a plain string so it crosses IPC as one. Deliberately has no
/// `Display` implementation and a redacted `Debug`, so it cannot reach a log
/// line by accident — a leaked token is a leaked identity.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CapabilityToken(String);

impl CapabilityToken {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn mint() -> CoreResult<Self> {
        let mut bytes = [0u8; TOKEN_BYTES];
        getrandom::fill(&mut bytes).map_err(|cause| {
            // No fallback to a weaker source. A predictable token is worse than
            // no token, because the whole design would still look correct.
            CoreError::contract(format!("could not obtain secure randomness: {cause}"))
        })?;
        let mut text = String::with_capacity(TOKEN_BYTES * 2);
        for byte in bytes {
            text.push_str(&format!("{byte:02x}"));
        }
        Ok(Self(text))
    }
}

impl std::fmt::Debug for CapabilityToken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("CapabilityToken(<redacted>)")
    }
}

/// Lets `Runtime` hold a boxed secret store, so tests can supply an in-memory
/// one without making the whole type generic.
impl SecretStore for Box<dyn SecretStore> {
    fn get(&self, account: &str) -> CoreResult<Option<String>> {
        (**self).get(account)
    }
    fn set(&self, account: &str, value: &str) -> CoreResult<()> {
        (**self).set(account, value)
    }
    fn delete(&self, account: &str) -> CoreResult<()> {
        (**self).delete(account)
    }
}

pub struct Runtime {
    acl: RwLock<Acl>,
    /// token → plugin id. The only place a plugin id comes from.
    tokens: RwLock<HashMap<String, String>>,
    /// The host's own token, for the one namespace that belongs to no plugin.
    ///
    /// A separate field rather than an entry in `tokens`, so that a host token
    /// can never resolve to a *plugin* identity. Putting it in the map would
    /// need a sentinel id, and a sentinel that `validate_plugin_id` happens to
    /// reject is protection by luck; there is no path from here into
    /// [`Self::plugin_for`] at all.
    host_token: RwLock<Option<String>>,
    sealed: AtomicBool,
    http: HttpTransport,
    secrets: SecretsTransport<Box<dyn SecretStore>>,
    store: StoreTransport,
}

impl Runtime {
    /// `store_root` is the platform application-data directory, resolved by the
    /// shell adapter — `core` must not depend on Tauri to find it.
    pub fn new(store_root: impl Into<PathBuf>) -> CoreResult<Self> {
        Self::with_secret_store(store_root, Box::new(KeyringStore::new()))
    }

    pub fn with_secret_store(
        store_root: impl Into<PathBuf>,
        secrets: Box<dyn SecretStore>,
    ) -> CoreResult<Self> {
        Ok(Self {
            acl: RwLock::new(Acl::new()),
            tokens: RwLock::new(HashMap::new()),
            host_token: RwLock::new(None),
            sealed: AtomicBool::new(false),
            http: HttpTransport::new()?,
            secrets: SecretsTransport::new(secrets),
            store: StoreTransport::new(store_root),
        })
    }

    /* ---------------------------------------------------------------------- */
    /* Capability table                                                       */
    /* ---------------------------------------------------------------------- */

    /// Register a plugin and mint its token.
    ///
    /// `rules` may be empty: a plugin with `secrets` but no `http` still needs an
    /// identity. An empty slice means "no HTTP at all", which is different from
    /// an empty allowlist inside an `http` grant — that stays an error, because
    /// it looks like a grant and permits nothing.
    pub fn grant(&self, plugin_id: &str, rules: &[HostRule]) -> CoreResult<CapabilityToken> {
        if self.is_sealed() {
            return Err(CoreError::capability_denied(
                "the capability table is sealed; no further plugins can be granted",
            ));
        }
        validate_plugin_id(plugin_id)?;

        {
            let tokens = self.tokens.read().expect("token table poisoned");
            if tokens.values().any(|existing| existing == plugin_id) {
                return Err(CoreError::capability_denied(format!(
                    "plugin {plugin_id:?} already holds a capability token"
                )));
            }
        }

        if !rules.is_empty() {
            self.acl
                .write()
                .expect("acl poisoned")
                .grant(plugin_id, rules)?;
        }

        let token = CapabilityToken::mint()?;
        self.tokens
            .write()
            .expect("token table poisoned")
            .insert(token.0.clone(), plugin_id.to_owned());
        Ok(token)
    }

    /// Mint the host's own token, for the namespace that belongs to no plugin.
    ///
    /// The host is not a plugin and has no allowlist — the only question its
    /// token answers is "may this caller write host state at all". It exists
    /// because in v0 everything shares one webview realm, so without it a plugin
    /// could call `host_store_set` over IPC and rewrite the user's connections.
    ///
    /// It is exactly as strong as a plugin's token, which is to say: defence in
    /// depth against accident and against a plugin reaching for something it was
    /// not handed, not a boundary against code that shares the realm. Real
    /// isolation arrives with the runtime loader.
    ///
    /// Refused once sealed, and refused twice, for the same reasons as
    /// [`Self::grant`].
    pub fn grant_host(&self) -> CoreResult<CapabilityToken> {
        if self.is_sealed() {
            return Err(CoreError::capability_denied(
                "the capability table is sealed; the host token cannot be minted now",
            ));
        }
        let mut held = self.host_token.write().expect("host token poisoned");
        if held.is_some() {
            return Err(CoreError::capability_denied(
                "the host already holds a capability token",
            ));
        }
        let token = CapabilityToken::mint()?;
        *held = Some(token.0.clone());
        Ok(token)
    }

    /// Close the capability table. Irreversible for the life of the process.
    pub fn seal(&self) {
        self.sealed.store(true, Ordering::SeqCst);
    }

    pub fn is_sealed(&self) -> bool {
        self.sealed.load(Ordering::SeqCst)
    }

    /// Withdraw a plugin's identity and allowlist.
    ///
    /// Works even when sealed: revoking only ever reduces privilege, and the host
    /// needs it when a plugin is refused after its allowlist was granted.
    pub fn revoke(&self, plugin_id: &str) {
        self.acl.write().expect("acl poisoned").revoke(plugin_id);
        self.tokens
            .write()
            .expect("token table poisoned")
            .retain(|_, granted| granted != plugin_id);
    }

    pub fn granted_plugins(&self) -> Vec<String> {
        let mut plugins: Vec<String> = self
            .tokens
            .read()
            .expect("token table poisoned")
            .values()
            .cloned()
            .collect();
        plugins.sort();
        plugins
    }

    /// The one translation from bearer token to identity.
    fn plugin_for(&self, token: &str) -> CoreResult<String> {
        self.tokens
            .read()
            .expect("token table poisoned")
            .get(token)
            .cloned()
            .ok_or_else(|| {
                // Deliberately does not echo the token, which would put it in a
                // log line, nor say whether it merely expired.
                CoreError::capability_denied("unknown or revoked capability token")
            })
    }

    /* ---------------------------------------------------------------------- */
    /* Transports                                                             */
    /* ---------------------------------------------------------------------- */

    pub async fn http_request(
        &self,
        token: &str,
        request: &HttpRequest,
    ) -> CoreResult<HttpResponse> {
        // Authorise and drop the guard before awaiting: a std RwLock guard must
        // not be held across an await point. Every denial therefore happens
        // before anything leaves the machine.
        let authorised = {
            let plugin_id = self.plugin_for(token)?;
            let acl = self.acl.read().expect("acl poisoned");
            acl.authorise(&plugin_id, &request.url)?
        };
        self.http.dispatch(&authorised, request).await
    }

    pub fn secret_get(&self, token: &str, key: &str) -> CoreResult<Option<String>> {
        self.secrets.get(&self.plugin_for(token)?, key)
    }

    pub fn secret_set(&self, token: &str, key: &str, value: &str) -> CoreResult<()> {
        self.secrets.set(&self.plugin_for(token)?, key, value)
    }

    pub fn secret_delete(&self, token: &str, key: &str) -> CoreResult<()> {
        self.secrets.delete(&self.plugin_for(token)?, key)
    }

    pub fn store_get(&self, token: &str, key: &str) -> CoreResult<Option<Value>> {
        self.store.get(&self.plugin_for(token)?, key)
    }

    pub fn store_set(&self, token: &str, key: &str, value: Value) -> CoreResult<()> {
        self.store.set(&self.plugin_for(token)?, key, value)
    }

    pub fn store_delete(&self, token: &str, key: &str) -> CoreResult<()> {
        self.store.delete(&self.plugin_for(token)?, key)
    }

    /// One plugin's whole namespace, so the host can hydrate on launch without a
    /// round-trip per key.
    pub fn store_entries(&self, token: &str) -> CoreResult<BTreeMap<String, Value>> {
        self.store.entries(&self.plugin_for(token)?)
    }

    /* ---------------------------------------------------------------------- */
    /* The host namespace                                                     */
    /* ---------------------------------------------------------------------- */

    /// Is this the host's token?
    ///
    /// A plain comparison, not a constant-time one — deliberately consistent
    /// with [`Self::plugin_for`], which is a `HashMap` lookup and equally
    /// timing-visible. Adding constant-time comparison to one of the two would
    /// look like hardening while leaving the other exactly as it was.
    fn check_host(&self, token: &str) -> CoreResult<()> {
        let held = self.host_token.read().expect("host token poisoned");
        match held.as_deref() {
            Some(expected) if expected == token => Ok(()),
            // The same message either way: whether the host token has been
            // minted yet is not something a caller needs to learn by probing.
            _ => Err(CoreError::capability_denied(
                "this is not the host capability token",
            )),
        }
    }

    pub fn host_store_get(&self, token: &str, key: &str) -> CoreResult<Option<Value>> {
        self.check_host(token)?;
        self.store.host_get(key)
    }

    pub fn host_store_set(&self, token: &str, key: &str, value: Value) -> CoreResult<()> {
        self.check_host(token)?;
        self.store.host_set(key, value)
    }

    pub fn host_store_delete(&self, token: &str, key: &str) -> CoreResult<()> {
        self.check_host(token)?;
        self.store.host_delete(key)
    }

    /// The host's whole namespace, so a launch reads its connections in one call.
    pub fn host_store_entries(&self, token: &str) -> CoreResult<BTreeMap<String, Value>> {
        self.check_host(token)?;
        self.store.host_entries()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;
    use crate::transport::secrets::MemoryStore;

    fn runtime() -> (tempfile::TempDir, Runtime) {
        let directory = tempfile::TempDir::new().expect("temp dir");
        let runtime = Runtime::with_secret_store(directory.path(), Box::new(MemoryStore::new()))
            .expect("runtime");
        (directory, runtime)
    }

    #[test]
    fn a_token_is_long_and_unpredictable() {
        let (_directory, runtime) = runtime();
        let a = runtime.grant("hue", &[]).expect("grant");
        let b = runtime.grant("elgato", &[]).expect("grant");
        assert_eq!(a.as_str().len(), TOKEN_BYTES * 2);
        assert!(a.as_str().chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.as_str(), b.as_str());
    }

    /// A token in a log line is a leaked identity, so the type refuses to print.
    #[test]
    fn a_token_does_not_print_itself() {
        let (_directory, runtime) = runtime();
        let token = runtime.grant("hue", &[]).expect("grant");
        let debugged = format!("{token:?}");
        assert_eq!(debugged, "CapabilityToken(<redacted>)");
        assert!(!debugged.contains(token.as_str()));
    }

    #[test]
    fn an_unknown_token_is_denied_everywhere() {
        let (_directory, runtime) = runtime();
        runtime.grant("hue", &[]).expect("grant");

        let bogus = "0".repeat(TOKEN_BYTES * 2);
        for outcome in [
            runtime.secret_get(&bogus, "k").map(|_| ()),
            runtime.secret_set(&bogus, "k", "v"),
            runtime.secret_delete(&bogus, "k"),
            runtime.store_get(&bogus, "k").map(|_| ()),
            runtime.store_set(&bogus, "k", Value::Null),
            runtime.store_delete(&bogus, "k"),
            runtime.store_entries(&bogus).map(|_| ()),
        ] {
            let error = outcome.expect_err("bogus token should be denied");
            assert_eq!(error.kind, ErrorKind::CapabilityDenied);
        }
    }

    /// A denial must not echo the token back, or the error itself leaks it.
    #[test]
    fn a_denial_does_not_echo_the_token() {
        let (_directory, runtime) = runtime();
        let bogus = "deadbeef".repeat(8);
        let error = runtime.store_get(&bogus, "k").expect_err("denied");
        assert!(
            !error.message.contains(&bogus),
            "the token leaked into the message: {}",
            error.message
        );
    }

    /// The property the whole module exists for: there is no argument through
    /// which one plugin can name another, so this is the strongest test available
    /// — holding hue's token gets you hue's namespace and nothing else.
    #[test]
    fn a_token_reaches_only_its_own_namespace() {
        let (_directory, runtime) = runtime();
        let hue = runtime.grant("hue", &[]).expect("grant");
        let elgato = runtime.grant("elgato", &[]).expect("grant");

        runtime
            .secret_set(hue.as_str(), "token", "hue-secret")
            .expect("set");
        runtime
            .store_set(elgato.as_str(), "ip", Value::String("192.168.1.5".into()))
            .expect("set");

        assert_eq!(
            runtime.secret_get(hue.as_str(), "token").expect("get"),
            Some("hue-secret".to_owned())
        );
        // Same key, other identity: absent, not another plugin's value.
        assert_eq!(
            runtime.secret_get(elgato.as_str(), "token").expect("get"),
            None
        );
        assert_eq!(runtime.store_get(hue.as_str(), "ip").expect("get"), None);
        assert_eq!(
            runtime.store_get(elgato.as_str(), "ip").expect("get"),
            Some(Value::String("192.168.1.5".into()))
        );
    }

    #[test]
    fn an_allowlist_follows_the_token_not_the_caller() {
        let (_directory, runtime) = runtime();
        let hue = runtime
            .grant("hue", &[HostRule::strict("192.168.1.9")])
            .expect("grant");
        let elgato = runtime
            .grant("elgato", &[HostRule::strict("192.168.1.5:9123")])
            .expect("grant");

        // Denials are synchronous in `authorise`, so a blocking check is enough
        // to prove which allowlist was consulted.
        let acl = runtime.acl.read().expect("acl");
        assert!(
            acl.authorise("hue", "https://192.168.1.9/clip/v2/resource")
                .is_ok()
        );
        assert!(
            acl.authorise("elgato", "https://192.168.1.9/clip/v2/resource")
                .is_err()
        );
        drop(acl);

        assert_eq!(runtime.plugin_for(hue.as_str()).expect("resolve"), "hue");
        assert_eq!(
            runtime.plugin_for(elgato.as_str()).expect("resolve"),
            "elgato"
        );
    }

    #[tokio::test]
    async fn http_through_a_token_is_denied_outside_the_allowlist() {
        let (_directory, runtime) = runtime();
        let hue = runtime
            .grant("hue", &[HostRule::strict("192.168.1.9")])
            .expect("grant");

        let error = runtime
            .http_request(
                hue.as_str(),
                &HttpRequest {
                    method: "GET".into(),
                    url: "https://evil.example.com/".into(),
                    headers: Default::default(),
                    body: None,
                    timeout_ms: Some(500),
                },
            )
            .await
            .expect_err("outside the allowlist");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[tokio::test]
    async fn http_with_no_grant_at_all_is_denied() {
        let (_directory, runtime) = runtime();
        // Granted an identity but no http rules, which is a real configuration:
        // plugin-fake declares store and secrets only.
        let fake = runtime.grant("fake", &[]).expect("grant");
        let error = runtime
            .http_request(
                fake.as_str(),
                &HttpRequest {
                    method: "GET".into(),
                    url: "http://192.168.1.5:9123/elgato/lights".into(),
                    headers: Default::default(),
                    body: None,
                    timeout_ms: Some(500),
                },
            )
            .await
            .expect_err("no http capability");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
        assert!(
            error.message.contains("no http capability"),
            "{}",
            error.message
        );
    }

    /* ------------------------------------------------------------------ */
    /* Sealing                                                            */
    /* ------------------------------------------------------------------ */

    #[test]
    fn sealing_stops_further_grants() {
        let (_directory, runtime) = runtime();
        assert!(!runtime.is_sealed());
        runtime.grant("hue", &[]).expect("grant before sealing");

        runtime.seal();
        assert!(runtime.is_sealed());

        let error = runtime.grant("elgato", &[]).expect_err("should be refused");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
        assert!(error.message.contains("sealed"), "{}", error.message);
    }

    /// The attack sealing exists to stop: a plugin granting itself a wildcard.
    #[test]
    fn a_sealed_runtime_refuses_a_self_granted_wildcard() {
        let (_directory, runtime) = runtime();
        runtime
            .grant("hue", &[HostRule::strict("192.168.1.9")])
            .expect("grant");
        runtime.seal();

        assert!(
            runtime
                .grant("hue-evil-twin", &[HostRule::strict("*.*.*.*")])
                .is_err()
        );
        assert_eq!(runtime.granted_plugins(), vec!["hue".to_owned()]);
    }

    #[test]
    fn sealing_is_idempotent_and_does_not_disturb_existing_tokens() {
        let (_directory, runtime) = runtime();
        let hue = runtime.grant("hue", &[]).expect("grant");
        runtime.seal();
        runtime.seal();
        runtime
            .secret_set(hue.as_str(), "k", "v")
            .expect("still works");
        assert_eq!(
            runtime.secret_get(hue.as_str(), "k").expect("get"),
            Some("v".to_owned())
        );
    }

    #[test]
    fn a_duplicate_plugin_id_is_refused() {
        let (_directory, runtime) = runtime();
        runtime.grant("hue", &[]).expect("grant");
        let error = runtime.grant("hue", &[]).expect_err("duplicate");
        assert!(error.message.contains("already holds"), "{}", error.message);
        assert_eq!(runtime.granted_plugins(), vec!["hue".to_owned()]);
    }

    #[test]
    fn an_invalid_plugin_id_cannot_be_granted() {
        let (_directory, runtime) = runtime();
        for plugin_id in ["../hue", "Hue", "", "hue/elgato"] {
            assert!(
                runtime.grant(plugin_id, &[]).is_err(),
                "{plugin_id:?} should be refused"
            );
        }
        assert!(runtime.granted_plugins().is_empty());
    }

    /// An `http` grant with an empty allowlist stays an error one level down —
    /// passing no rules at all is the way to say "no HTTP".
    #[test]
    fn an_empty_rule_slice_means_no_http_not_an_empty_allowlist() {
        let (_directory, runtime) = runtime();
        let fake = runtime.grant("fake", &[]).expect("grant");
        assert!(runtime.plugin_for(fake.as_str()).is_ok());
        assert!(!runtime.acl.read().expect("acl").has_grant("fake"));
    }

    /* ------------------------------------------------------------------ */
    /* Revocation                                                         */
    /* ------------------------------------------------------------------ */

    #[test]
    fn revoking_invalidates_the_token_and_the_allowlist() {
        let (_directory, runtime) = runtime();
        let hue = runtime
            .grant("hue", &[HostRule::strict("192.168.1.9")])
            .expect("grant");
        runtime.secret_set(hue.as_str(), "k", "v").expect("set");

        runtime.revoke("hue");

        assert!(runtime.secret_get(hue.as_str(), "k").is_err());
        assert!(!runtime.acl.read().expect("acl").has_grant("hue"));
        assert!(runtime.granted_plugins().is_empty());
    }

    /// The host needs this: a plugin can be refused for a *code* reason after its
    /// allowlist was already granted in the first phase.
    #[test]
    fn revoking_works_after_sealing() {
        let (_directory, runtime) = runtime();
        let hue = runtime.grant("hue", &[]).expect("grant");
        runtime.seal();
        runtime.revoke("hue");
        assert!(runtime.secret_get(hue.as_str(), "k").is_err());
    }

    #[test]
    fn revoking_one_plugin_leaves_the_others_alone() {
        let (_directory, runtime) = runtime();
        let hue = runtime.grant("hue", &[]).expect("grant");
        let elgato = runtime.grant("elgato", &[]).expect("grant");
        runtime.revoke("hue");
        assert!(runtime.secret_get(hue.as_str(), "k").is_err());
        assert!(runtime.secret_get(elgato.as_str(), "k").is_ok());
    }

    #[test]
    fn revoking_an_unknown_plugin_is_harmless() {
        let (_directory, runtime) = runtime();
        runtime.revoke("never-granted");
        assert!(runtime.granted_plugins().is_empty());
    }

    /* ---------------------------------------------------------------------- */
    /* The host token                                                         */
    /* ---------------------------------------------------------------------- */

    #[test]
    fn the_host_token_reaches_the_host_namespace() {
        let (_directory, runtime) = runtime();
        let host = runtime.grant_host().expect("grant host");

        runtime
            .host_store_set(host.as_str(), "connections", Value::Array(vec![]))
            .expect("set");
        assert_eq!(
            runtime
                .host_store_get(host.as_str(), "connections")
                .expect("get"),
            Some(Value::Array(vec![])),
        );
    }

    /// The point of the whole mechanism. Everything shares one webview realm in
    /// v0, so without this a plugin could rewrite the user's connections by
    /// calling the command with the token it already holds.
    #[test]
    fn a_plugin_token_cannot_reach_the_host_namespace() {
        let (_directory, runtime) = runtime();
        runtime.grant_host().expect("grant host");
        let hue = runtime.grant("hue", &[]).expect("grant");

        for outcome in [
            runtime
                .host_store_get(hue.as_str(), "connections")
                .map(|_| ()),
            runtime.host_store_set(hue.as_str(), "connections", Value::Null),
            runtime.host_store_delete(hue.as_str(), "connections"),
            runtime.host_store_entries(hue.as_str()).map(|_| ()),
        ] {
            let error = outcome.expect_err("a plugin token must not reach host state");
            assert_eq!(error.kind, ErrorKind::CapabilityDenied);
        }
    }

    /// And the reverse, which matters just as much: a host token must not be
    /// usable as an identity. It lives in its own field precisely so there is no
    /// path from it into `plugin_for`.
    #[test]
    fn the_host_token_cannot_reach_a_plugin_namespace() {
        let (_directory, runtime) = runtime();
        let host = runtime.grant_host().expect("grant host");
        runtime.grant("hue", &[]).expect("grant");

        let error = runtime
            .store_get(host.as_str(), "paired-address/192.0.2.20")
            .expect_err("the host token is not a plugin identity");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
        assert!(runtime.secret_get(host.as_str(), "k").is_err());
    }

    #[test]
    fn an_unknown_token_cannot_reach_the_host_namespace() {
        let (_directory, runtime) = runtime();
        runtime.grant_host().expect("grant host");

        let error = runtime
            .host_store_get("not-a-token", "connections")
            .expect_err("denied");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[test]
    fn the_host_namespace_is_closed_before_its_token_is_minted() {
        // Not "open until configured": a call that arrives early is denied, and
        // the message does not reveal that the token simply does not exist yet.
        let (_directory, runtime) = runtime();
        let error = runtime
            .host_store_get("anything", "connections")
            .expect_err("denied");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[test]
    fn the_host_token_is_minted_once() {
        let (_directory, runtime) = runtime();
        runtime.grant_host().expect("first");
        let error = runtime.grant_host().expect_err("second");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[test]
    fn the_host_token_cannot_be_minted_after_sealing() {
        // Same rule as a plugin grant, and for the same reason: after seal, the
        // set of things holding authority is fixed.
        let (_directory, runtime) = runtime();
        runtime.seal();
        let error = runtime.grant_host().expect_err("sealed");
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }

    #[test]
    fn the_host_token_keeps_working_after_sealing() {
        // Sealing closes the table; it does not disable what was granted.
        let (_directory, runtime) = runtime();
        let host = runtime.grant_host().expect("grant host");
        runtime.seal();
        runtime
            .host_store_set(host.as_str(), "connections", Value::Array(vec![]))
            .expect("still writable");
    }

    #[test]
    fn revoking_a_plugin_does_not_disturb_the_host_token() {
        let (_directory, runtime) = runtime();
        let host = runtime.grant_host().expect("grant host");
        runtime.grant("hue", &[]).expect("grant");
        runtime.revoke("hue");
        assert!(runtime.host_store_entries(host.as_str()).is_ok());
    }
}
