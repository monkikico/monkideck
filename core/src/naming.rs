//! Validation of the two identifiers everything else is namespaced by.
//!
//! # Why core re-validates what TypeScript already checked
//!
//! `packages/host/src/manifest-schema.ts` constrains plugin ids and
//! `context.ts` constrains store and secret keys. Both checks are real and both
//! are tested. Neither is trusted here.
//!
//! The reason is not distrust of that code, it is where the code *runs*. The
//! host is TypeScript in a webview: it is the layer a compromised or malicious
//! plugin shares a realm with, so anything it enforces is enforced by a
//! neighbour of the attacker. Core is across an IPC boundary and is the last
//! place a check can be made that a plugin cannot reach around. If only one of
//! the two layers were allowed to have this check, it would have to be this one.
//!
//! # Constraining the alphabet instead of escaping downstream
//!
//! Both rules are whitelists, and both are deliberately narrower than they
//! strictly need to be, because these strings become:
//!
//! * a filename (`{root}/plugins/{plugin_id}.json`),
//! * an OS keychain account name (`{plugin_id}/{key}`),
//! * and a segment of a composed device id.
//!
//! Every one of those is a context with its own escaping rules. Restricting the
//! input alphabet once means none of them need escaping at all — no separator can
//! appear inside a segment, and `..` is not merely filtered but *unspellable*,
//! because every path segment must begin with an alphanumeric.

use crate::error::{CoreError, CoreResult};

const MAX_PLUGIN_ID: usize = 64;
const MAX_KEY: usize = 200;

/// `hue`, `elgato`, `hue-bridge-v2`. Lowercase, no separators of any kind.
///
/// Matches the rule in `manifest-schema.ts` exactly. If the two ever disagree,
/// this one wins and the plugin simply stops working — which is the correct
/// failure direction for a check that exists to contain an attacker.
pub fn validate_plugin_id(plugin_id: &str) -> CoreResult<()> {
    if plugin_id.is_empty() {
        return Err(CoreError::capability_denied("plugin id must not be empty"));
    }
    if plugin_id.len() > MAX_PLUGIN_ID {
        return Err(CoreError::capability_denied(format!(
            "plugin id is longer than {MAX_PLUGIN_ID} characters"
        )));
    }

    let mut chars = plugin_id.chars();
    let first = chars.next().unwrap_or_default();
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err(CoreError::capability_denied(format!(
            "plugin id {plugin_id:?} must start with a lowercase letter or digit"
        )));
    }
    if let Some(bad) = plugin_id
        .chars()
        .find(|c| !(c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-'))
    {
        return Err(CoreError::capability_denied(format!(
            "plugin id {plugin_id:?} contains {bad:?}; only lowercase letters, digits and hyphens are allowed"
        )));
    }
    Ok(())
}

/// `token`, `app-key`, `connection/fake-1/states`.
///
/// `/` separates segments; every segment must begin with an alphanumeric, which
/// is what makes `..`, `.hidden`, a leading slash, a trailing slash and an empty
/// segment all unrepresentable rather than individually blacklisted.
pub fn validate_key(kind: &str, key: &str) -> CoreResult<()> {
    if key.is_empty() {
        return Err(CoreError::capability_denied(format!(
            "{kind} key must not be empty"
        )));
    }
    if key.len() > MAX_KEY {
        return Err(CoreError::capability_denied(format!(
            "{kind} key is longer than {MAX_KEY} characters"
        )));
    }

    for segment in key.split('/') {
        let mut chars = segment.chars();
        match chars.next() {
            None => {
                return Err(CoreError::capability_denied(format!(
                    "{kind} key {key:?} has an empty path segment"
                )));
            }
            Some(first) if !first.is_ascii_alphanumeric() => {
                return Err(CoreError::capability_denied(format!(
                    "{kind} key {key:?} has a segment starting with {first:?}; every segment must start with a letter or digit"
                )));
            }
            Some(_) => {}
        }
        if let Some(bad) = segment
            .chars()
            .find(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
        {
            return Err(CoreError::capability_denied(format!(
                "{kind} key {key:?} contains {bad:?}; allowed characters are letters, digits, dot, underscore, hyphen, and / as a separator"
            )));
        }
    }
    Ok(())
}

/// Compose the keychain account name for one plugin's secret.
///
/// Unambiguous because `plugin_id` cannot contain `/` — enforced above, in this
/// crate, rather than assumed from the caller.
pub fn namespaced(plugin_id: &str, key: &str) -> String {
    format!("{plugin_id}/{key}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_realistic_plugin_ids() {
        for id in ["hue", "elgato", "fake", "hue-bridge-v2", "x9"] {
            assert!(validate_plugin_id(id).is_ok(), "should accept {id:?}");
        }
    }

    #[test]
    fn rejects_plugin_ids_that_could_escape_a_namespace() {
        for id in [
            "",
            "Hue",
            "com.philips.hue",
            "philips/hue",
            "..",
            "-hue",
            "hue:1",
            "hue bridge",
            "hue\\bridge",
            "hue\0",
        ] {
            assert!(validate_plugin_id(id).is_err(), "should reject {id:?}");
        }
    }

    #[test]
    fn accepts_realistic_keys() {
        for key in [
            "token",
            "app-key",
            "connection/fake-1/states",
            "a.b_c-d",
            "bridge.id",
        ] {
            assert!(validate_key("store", key).is_ok(), "should accept {key:?}");
        }
    }

    /// The traversal cases are the point of the whole module.
    #[test]
    fn rejects_keys_that_could_escape_a_namespace() {
        for key in [
            "",
            "..",
            "../elgato/token",
            "/etc/passwd",
            "connection/",
            "connection//states",
            "connection\\states",
            "connection/.hidden",
            "connection/../elgato",
            "hue:token",
            "tok\0en",
            "tok en",
        ] {
            assert!(validate_key("store", key).is_err(), "should reject {key:?}");
        }
    }

    #[test]
    fn key_length_is_bounded() {
        assert!(validate_key("secret", &"x".repeat(MAX_KEY)).is_ok());
        assert!(validate_key("secret", &"x".repeat(MAX_KEY + 1)).is_err());
    }

    #[test]
    fn denials_are_capability_denied_and_never_retryable() {
        let error = validate_key("store", "../escape").expect_err("should deny");
        assert_eq!(error.kind, crate::error::ErrorKind::CapabilityDenied);
        assert_eq!(error.retryable, Some(false));
    }

    /// A denial message must name what was wrong, or it teaches the plugin author
    /// nothing and they retry the same thing.
    #[test]
    fn denial_messages_quote_the_offending_input() {
        let error = validate_key("store", "../escape").expect_err("should deny");
        assert!(
            error.message.contains("../escape"),
            "message did not include the key: {}",
            error.message
        );
    }

    #[test]
    fn namespacing_is_unambiguous_because_ids_cannot_contain_a_slash() {
        // The collision this prevents: plugin "a" with key "b/c" versus a
        // hypothetical plugin "a/b" with key "c".
        assert_eq!(namespaced("a", "b/c"), "a/b/c");
        assert!(validate_plugin_id("a/b").is_err());
    }
}
