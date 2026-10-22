//! The HTTP allowlist. The single most security-sensitive file in the project.
//!
//! A plugin is TypeScript running in the webview. It cannot open a socket, so
//! every outbound request comes through here, carrying a `plugin_id` that
//! **the host supplies and the plugin never sees a way to set**. This module
//! answers one question: may *that* plugin reach *that* URL, and with which TLS
//! policy.
//!
//! # Five decisions worth understanding before changing anything here
//!
//! ## 1. Patterns are validated when the ACL is built, not when a request arrives
//!
//! A malformed pattern like `19*.168.*.*` could be handled two ways at match
//! time: skip it, or deny everything. Skipping fails closed but *silently* — the
//! plugin appears to have a grant it does not have, which is the exact failure
//! mode `manifest.ts` calls out ("a capability that appears to work but does
//! not"). Denying everything punishes the plugin's other, valid rules.
//!
//! Neither is necessary, because a pattern is data that arrives at load time.
//! `Acl::grant` validates and rejects, so the plugin is refused up front with a
//! message naming the bad pattern, and by the time `authorise` runs every
//! pattern is known-good. Same discipline as manifest validation on the TS side.
//!
//! ## 2. A pattern without a port matches only the scheme's default port
//!
//! `192.168.*.*` grants `https://192.168.1.5` (port 443) and **not**
//! `http://192.168.1.5:22`. This is the same rule browsers use for origins, and
//! it closes a real hole: without it, a plugin allowlisted for a LAN address
//! range could reach SSH on 22, SMB on 445, or a router admin panel on 8080 —
//! lateral movement across the user's network, granted by a manifest line that
//! looks like it only permits talking to a light.
//!
//! It costs the launch devices nothing, because both need an explicit port
//! anyway: Elgato is `:9123`, Hue is `:443`.
//!
//! ## 3. `*` is a whole segment or it is a syntax error
//!
//! `192.168.*.*` and `*.example.com` work; `19*.168.*.*` is rejected rather than
//! quietly treated as a prefix match. Segment-wise matching also means
//! `*.example.com` matches `a.example.com` but **not** `a.b.example.com` and not
//! `example.com` — the TLS wildcard convention, and the least surprising one. A
//! bare `*` matches a single-label host such as `localhost`, and cannot match
//! `example.com`, so no pattern a plugin can write grants everything.
//!
//! ## 4. Matching happens on the *parsed, canonicalised* host
//!
//! This is the load-bearing reason the `url` crate is a dependency rather than a
//! convenience. A matcher that does its own string surgery on a URL is bypassed
//! by arithmetic, because the WHATWG URL standard accepts many spellings of the
//! same IPv4 address — all of these parse to exactly `192.168.1.5`:
//!
//! ```text
//! http://192.168.1.5/     http://3232235781/            (32-bit decimal)
//! http://192.168.01.05/   http://0xc0.0xa8.0x01.0x05/   (hex octets)
//! http://0300.0250.1.5/   http://192.168.1.5:0080/      (octal, padded port)
//! ```
//!
//! and `http://192.168.1/` parses to `192.168.0.1`, because a three-part address
//! is abbreviated, not malformed. A textual matcher comparing the raw authority
//! would let every one of those slip past a `192.168.1.5` deny, or fail to match
//! a legitimate allow. Matching `Host::Ipv4(..).to_string()` — the canonical
//! form, after parsing — makes the entire class a non-issue in both directions.
//!
//! The same applies to authority-confusion tricks:
//! `http://192.168.1.5%2f@evil.example.com/` has host `evil.example.com` and
//! `192.168.1.5%2f` as *userinfo*. The parser gets that right; userinfo is
//! rejected outright as well, so it is wrong twice over.
//!
//! Internationalised hosts are canonicalised to punycode (`в.рф` becomes
//! `xn--b1a.xn--p1ai`), so a pattern must be written in punycode too — non-ASCII
//! is refused at parse time rather than silently never matching.
//!
//! ## 5. Names and addresses are different things
//!
//! `192.168.1.5` does not match `bridge.local` even if that name resolves to
//! `192.168.1.5`, and vice versa. **This does not defend against DNS
//! rebinding**: a hostname allowlisted here could resolve to anything, including
//! a LAN address, and could change between the check and the connection.
//!
//! Note also that `http://[::ffff:192.168.1.5]/` is an IPv4-mapped IPv6 address
//! that reaches the same device. It is denied — not because it is a bypass that
//! was spotted, but because all IPv6 literals are refused in v0. If IPv6 support
//! is added, that mapping has to be handled deliberately or it becomes a real way
//! around an IPv4 allowlist. See AD-4 in the task 6 logbook entry.
//!
//! ## 5. The first matching rule wins, in declaration order
//!
//! Overlapping rules with different TLS policies resolve by order, not by
//! specificity or by strictness. The manifest is the authority on what a plugin
//! may do — if it declares `accept-invalid-cert` for a host, granting it is
//! exactly what it asked for and what a reviewer of that manifest saw. Ordering
//! is documented so a plugin author can put specific rules first.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::error::{CoreError, CoreResult};
use crate::naming::validate_plugin_id;

/// TLS verification policy for one host pattern.
///
/// `AcceptInvalidCert` exists for exactly one device: the Philips Hue bridge
/// serves its local API over HTTPS with a self-signed certificate, so strict
/// verification cannot succeed. It is only safe because the Hue driver records
/// the bridge ID at pairing and verifies it on every reconnect — without that,
/// this setting reduces to "trust any server on the LAN". The two must always
/// ship together.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TlsPolicy {
    #[default]
    Strict,
    AcceptInvalidCert,
}

/// One entry in a plugin's allowlist, as declared in its manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostRule {
    /// Host or `host:port` pattern, e.g. `192.168.*.*:9123`.
    pub pattern: String,
    #[serde(default)]
    pub tls: TlsPolicy,
}

impl HostRule {
    pub fn strict(pattern: impl Into<String>) -> Self {
        Self {
            pattern: pattern.into(),
            tls: TlsPolicy::Strict,
        }
    }

    pub fn accept_invalid_cert(pattern: impl Into<String>) -> Self {
        Self {
            pattern: pattern.into(),
            tls: TlsPolicy::AcceptInvalidCert,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    /// `*` — matches exactly one non-empty label.
    Any,
    /// An exact, already-lowercased label.
    Literal(String),
}

/// A validated pattern. Constructing one is the only way to get a matchable rule.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HostPattern {
    segments: Vec<Segment>,
    /// `None` means "the scheme's default port only" — see decision 2 above.
    port: Option<u16>,
}

impl HostPattern {
    fn parse(pattern: &str) -> CoreResult<Self> {
        let denied = |message: String| CoreError::capability_denied(message);

        if pattern.is_empty() {
            return Err(denied("host pattern must not be empty".into()));
        }
        if pattern.contains('[') || pattern.contains(']') {
            return Err(denied(format!(
                "host pattern {pattern:?} looks like an IPv6 literal; IPv6 is not supported in v0"
            )));
        }
        if pattern.contains(char::is_whitespace) {
            return Err(denied(format!(
                "host pattern {pattern:?} contains whitespace"
            )));
        }
        if pattern.contains('/') || pattern.contains('@') {
            return Err(denied(format!(
                "host pattern {pattern:?} must be a host or host:port, not a URL"
            )));
        }

        let (host_part, port) = match pattern.split_once(':') {
            Some((host, port_text)) => {
                if port_text.contains(':') {
                    return Err(denied(format!(
                        "host pattern {pattern:?} has more than one colon"
                    )));
                }
                let port: u16 = port_text
                    .parse()
                    .map_err(|_| denied(format!("host pattern {pattern:?} has an invalid port")))?;
                if port == 0 {
                    return Err(denied(format!("host pattern {pattern:?} has port 0")));
                }
                (host, Some(port))
            }
            None => (pattern, None),
        };

        if host_part.is_empty() {
            return Err(denied(format!("host pattern {pattern:?} has no host part")));
        }

        let mut segments = Vec::new();
        for segment in host_part.split('.') {
            if segment == "*" {
                segments.push(Segment::Any);
                continue;
            }
            if segment.is_empty() {
                return Err(denied(format!(
                    "host pattern {pattern:?} has an empty label; a trailing dot or `..` is not a pattern"
                )));
            }
            if segment.contains('*') {
                // Deliberately not a prefix match: see decision 3.
                return Err(denied(format!(
                    "host pattern {pattern:?} mixes `*` with other characters in the label {segment:?}; `*` must be a whole label"
                )));
            }
            if let Some(bad) = segment
                .chars()
                .find(|c| !(c.is_ascii_alphanumeric() || *c == '-' || *c == '_'))
            {
                return Err(denied(format!(
                    "host pattern {pattern:?} contains {bad:?} in the label {segment:?}"
                )));
            }
            segments.push(Segment::Literal(segment.to_ascii_lowercase()));
        }

        Ok(Self { segments, port })
    }

    /// `host` must already be normalised (lowercased, trailing dot stripped).
    fn matches(&self, host: &str, port: u16, default_port: u16) -> bool {
        if self.port.unwrap_or(default_port) != port {
            return false;
        }
        let labels: Vec<&str> = host.split('.').collect();
        if labels.len() != self.segments.len() {
            return false;
        }
        self.segments
            .iter()
            .zip(labels)
            .all(|(segment, label)| match segment {
                Segment::Any => !label.is_empty(),
                Segment::Literal(expected) => expected == label,
            })
    }
}

#[derive(Debug, Clone)]
struct CompiledRule {
    pattern: HostPattern,
    /// Kept for error messages, so a denial can quote what the manifest declared.
    source: String,
    tls: TlsPolicy,
}

/// The outcome of a successful authorisation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorisation {
    /// The parsed URL. Callers must use *this*, not the string they passed in, so
    /// what was checked is what gets requested.
    pub url: Url,
    pub tls: TlsPolicy,
}

/// Per-plugin HTTP allowlists.
///
/// A plugin with no entry has no `http` capability at all, which is a denial
/// rather than an empty allowlist — the distinction matters only for the error
/// message, and the error message is how a plugin author finds their bug.
#[derive(Debug, Clone, Default)]
pub struct Acl {
    plugins: HashMap<String, Vec<CompiledRule>>,
}

impl Acl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record one plugin's allowlist, validating every pattern.
    ///
    /// Call this from the host at load time. A rejection here should refuse the
    /// plugin, exactly as a bad manifest does on the TypeScript side.
    pub fn grant(&mut self, plugin_id: &str, rules: &[HostRule]) -> CoreResult<()> {
        validate_plugin_id(plugin_id)?;
        if rules.is_empty() {
            // An empty allowlist grants nothing while looking like a grant.
            return Err(CoreError::capability_denied(format!(
                "plugin {plugin_id:?} declared an http capability with no host patterns; omit the capability instead"
            )));
        }

        let mut compiled = Vec::with_capacity(rules.len());
        for rule in rules {
            compiled.push(CompiledRule {
                pattern: HostPattern::parse(&rule.pattern)?,
                source: rule.pattern.clone(),
                tls: rule.tls,
            });
        }
        self.plugins.insert(plugin_id.to_owned(), compiled);
        Ok(())
    }

    pub fn revoke(&mut self, plugin_id: &str) {
        self.plugins.remove(plugin_id);
    }

    pub fn has_grant(&self, plugin_id: &str) -> bool {
        self.plugins.contains_key(plugin_id)
    }

    /// May `plugin_id` request `url`, and under which TLS policy?
    ///
    /// `plugin_id` is supplied by the host. If it ever becomes reachable from
    /// plugin-controlled input, the whole capability model becomes decorative —
    /// see the risk note on plan task 7.
    pub fn authorise(&self, plugin_id: &str, url: &str) -> CoreResult<Authorisation> {
        validate_plugin_id(plugin_id)?;

        let parsed = Url::parse(url).map_err(|cause| {
            // A URL the plugin built wrong is a plugin bug, not a network
            // condition, so it is `contract` rather than `transport`.
            CoreError::contract(format!("could not parse request URL: {cause}"))
        })?;

        match parsed.scheme() {
            "http" | "https" => {}
            other => {
                return Err(CoreError::capability_denied(format!(
                    "scheme {other:?} is not permitted; only http and https are"
                )));
            }
        }

        if !parsed.username().is_empty() || parsed.password().is_some() {
            // No device API needs it, and a URL carrying credentials is both a
            // leak risk in logs and a classic host-confusion trick.
            return Err(CoreError::capability_denied(
                "request URL must not contain userinfo".to_owned(),
            ));
        }

        let host = match parsed.host() {
            Some(Host::Domain(domain)) => domain.trim_end_matches('.').to_ascii_lowercase(),
            Some(Host::Ipv4(address)) => address.to_string(),
            Some(Host::Ipv6(_)) => {
                return Err(CoreError::capability_denied(
                    "IPv6 hosts are not supported in v0".to_owned(),
                ));
            }
            None => {
                return Err(CoreError::capability_denied(
                    "request URL has no host".to_owned(),
                ));
            }
        };
        if host.is_empty() {
            return Err(CoreError::capability_denied(
                "request URL has an empty host".to_owned(),
            ));
        }

        let default_port = if parsed.scheme() == "https" { 443 } else { 80 };
        let port = parsed.port_or_known_default().unwrap_or(default_port);

        let Some(rules) = self.plugins.get(plugin_id) else {
            return Err(CoreError::capability_denied(format!(
                "plugin {plugin_id:?} has no http capability"
            )));
        };

        for rule in rules {
            if rule.pattern.matches(&host, port, default_port) {
                return Ok(Authorisation {
                    url: parsed,
                    tls: rule.tls,
                });
            }
        }

        // The message names the port explicitly, because "host allowed, port
        // not" is by far the most likely confusion given decision 2.
        Err(CoreError::capability_denied(format!(
            "plugin {plugin_id:?} is not allowed to reach {host}:{port} — its allowlist is [{}]. \
             A pattern without a port matches only the default port for the scheme, so a \
             non-standard port must be written out.",
            rules
                .iter()
                .map(|rule| rule.source.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pattern_parsing_rejects_malformed_patterns_at_grant_time() {
        let mut acl = Acl::new();
        for pattern in [
            "",
            "19*.168.*.*",
            "192.168..5",
            "192.168.*.*:",
            "192.168.*.*:0",
            "192.168.*.*:99999",
            "192.168.*.*:9123:1",
            "[::1]:8080",
            "http://192.168.1.5",
            "192.168.1.5/elgato",
            "user@192.168.1.5",
            "192.168 .1.5",
            "192.168.1.5.",
        ] {
            assert!(
                acl.grant("hue", &[HostRule::strict(pattern)]).is_err(),
                "should reject pattern {pattern:?}"
            );
        }
    }

    #[test]
    fn pattern_parsing_accepts_realistic_patterns() {
        let mut acl = Acl::new();
        for pattern in [
            "192.168.1.5",
            "192.168.*.*:9123",
            "*.*.*.*:9123",
            "*.example.com",
            "bridge.local",
            "localhost:9123",
            "*",
            "my_host.example.com",
        ] {
            assert!(
                acl.grant("hue", &[HostRule::strict(pattern)]).is_ok(),
                "should accept pattern {pattern:?}"
            );
        }
    }

    #[test]
    fn an_empty_allowlist_is_rejected_rather_than_granting_nothing() {
        let mut acl = Acl::new();
        assert!(acl.grant("hue", &[]).is_err());
    }

    #[test]
    fn a_plugin_with_no_grant_is_denied_by_name() {
        let acl = Acl::new();
        let error = acl
            .authorise("hue", "http://192.168.1.5:9123/elgato/lights")
            .expect_err("should deny");
        assert_eq!(error.kind, crate::error::ErrorKind::CapabilityDenied);
        assert!(error.message.contains("no http capability"));
    }

    #[test]
    fn authorise_validates_the_plugin_id_it_was_handed() {
        let acl = Acl::new();
        assert!(acl.authorise("../elgato", "http://x/").is_err());
    }

    #[test]
    fn first_matching_rule_wins_in_declaration_order() {
        let mut acl = Acl::new();
        acl.grant(
            "hue",
            &[
                HostRule::accept_invalid_cert("192.168.1.5"),
                HostRule::strict("192.168.*.*"),
            ],
        )
        .expect("grant");

        // The specific relaxed rule is declared first, so it wins.
        assert_eq!(
            acl.authorise("hue", "https://192.168.1.5/clip/v2/resource")
                .expect("allowed")
                .tls,
            TlsPolicy::AcceptInvalidCert
        );
        // A different address in the range falls through to the strict rule.
        assert_eq!(
            acl.authorise("hue", "https://192.168.1.9/clip/v2/resource")
                .expect("allowed")
                .tls,
            TlsPolicy::Strict
        );
    }

    #[test]
    fn the_returned_url_is_the_parsed_one() {
        // Callers must request what was checked, not the string they passed in.
        let mut acl = Acl::new();
        acl.grant("elgato", &[HostRule::strict("192.168.1.5:9123")])
            .expect("grant");
        let authorised = acl
            .authorise("elgato", "http://192.168.1.5:9123/elgato/lights")
            .expect("allowed");
        assert_eq!(authorised.url.host_str(), Some("192.168.1.5"));
        assert_eq!(authorised.url.port(), Some(9123));
        assert_eq!(authorised.url.path(), "/elgato/lights");
    }
}
