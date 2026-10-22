//! Table-driven allowlist tests.
//!
//! The ACL is the one component where a subtle mistake is a security hole rather
//! than a bug, so the cases are written as data: every row states a plugin's
//! declared patterns, the URL it tries, and whether that is allowed. A new rule
//! is a new row, and the table is meant to be read as the specification.
//!
//! The rows deliberately include the cases that would be *convenient* to get
//! wrong — a hostname that resolves into the allowlisted range, a non-standard
//! port under an allowlisted address, a wildcard spanning more labels than
//! intended.

use monkideck_core::acl::{Acl, HostRule, TlsPolicy};
use monkideck_core::error::ErrorKind;

struct Case {
    /// What the row is checking. Printed on failure.
    what: &'static str,
    patterns: &'static [&'static str],
    url: &'static str,
    allowed: bool,
}

const CASES: &[Case] = &[
    // ---------------------------------------------------------------- exact
    Case {
        what: "exact host and port",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.1.5:9123/elgato/lights",
        allowed: true,
    },
    Case {
        what: "a different address in the same subnet",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.1.6:9123/elgato/lights",
        allowed: false,
    },
    Case {
        what: "an exact hostname on the default port",
        patterns: &["bridge.local"],
        url: "http://bridge.local/api",
        allowed: true,
    },
    Case {
        what: "host matching is case-insensitive",
        patterns: &["bridge.local"],
        url: "http://BRIDGE.LOCAL/api",
        allowed: true,
    },
    Case {
        what: "a trailing dot is the same host",
        patterns: &["bridge.local"],
        url: "http://bridge.local./api",
        allowed: true,
    },
    Case {
        what: "a path does not affect matching",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.1.5:9123/a/b/c?d=e#f",
        allowed: true,
    },
    Case {
        what: "no path at all",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.1.5:9123",
        allowed: true,
    },
    // ------------------------------------------------------------- wildcard
    Case {
        what: "an octet wildcard inside the declared subnet",
        patterns: &["192.168.*.*:9123"],
        url: "http://192.168.1.5:9123/elgato/lights",
        allowed: true,
    },
    Case {
        what: "an octet wildcard does not span subnets",
        patterns: &["192.168.*.*:9123"],
        url: "http://10.0.0.1:9123/elgato/lights",
        allowed: false,
    },
    Case {
        // NOT a bug, and the row that taught it: `192.168.1` is an *abbreviated*
        // IPv4 address per the WHATWG URL standard, and parses to 192.168.0.1 -
        // four labels, inside the declared subnet. Allowing it is correct,
        // because that URL genuinely addresses a host in the range.
        what: "an abbreviated IPv4 address expands and matches",
        patterns: &["192.168.*.*:9123"],
        url: "http://192.168.1:9123/x",
        allowed: true,
    },
    Case {
        what: "a leading wildcard matches exactly one label",
        patterns: &["*.example.com"],
        url: "http://a.example.com/x",
        allowed: true,
    },
    Case {
        what: "a leading wildcard does not match two labels",
        patterns: &["*.example.com"],
        url: "http://a.b.example.com/x",
        allowed: false,
    },
    Case {
        what: "a leading wildcard does not match the bare domain",
        patterns: &["*.example.com"],
        url: "http://example.com/x",
        allowed: false,
    },
    Case {
        what: "a bare wildcard matches a single-label host",
        patterns: &["*"],
        url: "http://localhost/x",
        allowed: true,
    },
    Case {
        what: "a bare wildcard cannot be used to grant everything",
        patterns: &["*"],
        url: "http://example.com/x",
        allowed: false,
    },
    // ----------------------------------------------------------------- port
    Case {
        what: "a portless pattern matches the https default port",
        patterns: &["192.168.1.5"],
        url: "https://192.168.1.5/clip/v2/resource",
        allowed: true,
    },
    Case {
        what: "a portless pattern matches the http default port",
        patterns: &["192.168.1.5"],
        url: "http://192.168.1.5/x",
        allowed: true,
    },
    Case {
        what: "a portless pattern does NOT match a non-standard port",
        patterns: &["192.168.1.5"],
        url: "https://192.168.1.5:9123/x",
        allowed: false,
    },
    Case {
        // The lateral-movement case. Without the default-port rule, one manifest
        // line granting "talk to my light" would also grant SSH on the same host.
        what: "a portless pattern does NOT reach ssh on the same host",
        patterns: &["192.168.1.5"],
        url: "http://192.168.1.5:22/",
        allowed: false,
    },
    Case {
        what: "a portless pattern does NOT reach a router admin panel",
        patterns: &["192.168.*.*"],
        url: "http://192.168.1.1:8080/admin",
        allowed: false,
    },
    Case {
        what: "an explicit port does not match the default port",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.1.5/x",
        allowed: false,
    },
    Case {
        what: "an explicitly written default port still matches",
        patterns: &["192.168.1.5:443"],
        url: "https://192.168.1.5/x",
        allowed: true,
    },
    Case {
        what: "an explicitly written port in the URL matches an explicit pattern",
        patterns: &["192.168.1.5:443"],
        url: "https://192.168.1.5:443/x",
        allowed: true,
    },
    // --------------------------------------------------------------- scheme
    Case {
        what: "file:// is refused however the allowlist reads",
        patterns: &["*", "*.*.*.*", "192.168.1.5"],
        // Deliberately not a path under a home directory: the secret scanner's
        // `absolute-home-path` rule blocks those, and it is right to — a real
        // `C:\Users\<name>` leaks the OS username. `System32\config\SAM` is the
        // Windows credential database, so it makes the same point about what a
        // `file://` grant would be worth to an attacker, with nobody's name in it.
        url: "file:///C:/Windows/System32/config/SAM",
        allowed: false,
    },
    Case {
        what: "ftp:// is refused",
        patterns: &["192.168.1.5"],
        url: "ftp://192.168.1.5/x",
        allowed: false,
    },
    Case {
        // Mutation testing earned this row. The other scheme rows all happen to
        // be denied by something *else* as well -- `file:`, `data:` and
        // `javascript:` have no host at all, and a portless `ftp://` fails the
        // default-port check because ftp's default is 21, not 80. Widening the
        // scheme allowlist therefore left them passing, and only one test outside
        // the table noticed. Here the host and port both match exactly, so the
        // scheme check is the only thing standing in the way.
        what: "ftp:// is refused even when host and port match exactly",
        patterns: &["192.168.1.5:9123"],
        url: "ftp://192.168.1.5:9123/x",
        allowed: false,
    },
    Case {
        what: "data: is refused",
        patterns: &["192.168.1.5"],
        url: "data:text/plain,hello",
        allowed: false,
    },
    Case {
        what: "javascript: is refused",
        patterns: &["192.168.1.5"],
        url: "javascript:alert(1)",
        allowed: false,
    },
    Case {
        what: "a scheme-relative URL is refused",
        patterns: &["192.168.1.5"],
        url: "//192.168.1.5/x",
        allowed: false,
    },
    // ------------------------------------------------------ IP vs hostname
    Case {
        // Textual matching: an IP pattern does not cover a name, even one that
        // resolves to that IP. See the DNS-rebinding note in acl.rs.
        what: "an IP pattern does not match a hostname",
        patterns: &["192.168.1.5"],
        url: "http://bridge.local/x",
        allowed: false,
    },
    Case {
        what: "a hostname pattern does not match an IP",
        patterns: &["bridge.local"],
        url: "http://192.168.1.5/x",
        allowed: false,
    },
    Case {
        what: "a two-label wildcard does not match a dotted quad",
        patterns: &["*.local"],
        url: "http://192.168.1.5/x",
        allowed: false,
    },
    // ------------------------------------------------------------- userinfo
    Case {
        what: "a username in the URL is refused",
        patterns: &["192.168.1.5"],
        url: "http://someone@192.168.1.5/x",
        allowed: false,
    },
    Case {
        what: "a username and password in the URL are refused",
        patterns: &["192.168.1.5"],
        url: "http://user:pass@192.168.1.5/x",
        allowed: false,
    },
    // ----------------------------------------------------------------- IPv6
    Case {
        what: "an IPv6 literal is refused in v0",
        patterns: &["*"],
        url: "http://[::1]/x",
        allowed: false,
    },
    // -------------------------------------------------- redirect bypass target
    Case {
        // The host a 302 from an allowlisted device would try to send us to.
        // http_policy.rs proves the redirect is never followed; this proves the
        // target would have been denied anyway.
        what: "the host a redirect would point at is not allowlisted",
        patterns: &["192.168.1.5:9123"],
        url: "https://evil.example.com/collect",
        allowed: false,
    },
    // ------------------------------------- IPv4 spelling / canonicalisation
    // Every row here exists because a matcher doing its own string surgery on the
    // URL would get it wrong. Matching the parsed, canonical host makes the whole
    // class a non-issue - in both directions, which is what the pairs check.
    Case {
        what: "a 32-bit decimal address is the same host and is allowed",
        patterns: &["192.168.1.5:9123"],
        url: "http://3232235781:9123/x",
        allowed: true,
    },
    Case {
        what: "a 32-bit decimal address cannot EVADE a different allowlist",
        patterns: &["10.0.0.1:9123"],
        url: "http://3232235781:9123/x",
        allowed: false,
    },
    Case {
        what: "hex octets are the same host and are allowed",
        patterns: &["192.168.1.5:9123"],
        url: "http://0xc0.0xa8.0x01.0x05:9123/x",
        allowed: true,
    },
    Case {
        what: "hex octets cannot EVADE a different allowlist",
        patterns: &["10.0.0.1:9123"],
        url: "http://0xc0.0xa8.0x01.0x05:9123/x",
        allowed: false,
    },
    Case {
        what: "octal octets are the same host and are allowed",
        patterns: &["192.168.1.5:9123"],
        url: "http://0300.0250.1.5:9123/x",
        allowed: true,
    },
    Case {
        what: "zero-padded octets are the same host",
        patterns: &["192.168.1.5:9123"],
        url: "http://192.168.01.05:9123/x",
        allowed: true,
    },
    Case {
        what: "a zero-padded port is the default port",
        patterns: &["192.168.1.5"],
        url: "http://192.168.1.5:0080/x",
        allowed: true,
    },
    Case {
        what: "five numeric labels is not a host at all",
        patterns: &["*", "*.*.*.*", "*.*.*.*.*"],
        url: "http://192.168.1.5.6/x",
        allowed: false,
    },
    Case {
        // Reaches the same device, and is refused because v0 refuses all IPv6.
        what: "an IPv4-mapped IPv6 address does not inherit an IPv4 grant",
        patterns: &["192.168.1.5"],
        url: "http://[::ffff:192.168.1.5]/x",
        allowed: false,
    },
    Case {
        // Looks like it targets the allowlisted address; the real host is the
        // one after the @.
        what: "userinfo shaped like the allowlisted host does not confuse it",
        patterns: &["192.168.1.5"],
        url: "http://192.168.1.5%2f@evil.example.com/x",
        allowed: false,
    },
    Case {
        what: "a fragment shaped like the allowlisted host does not confuse it",
        patterns: &["192.168.1.5"],
        url: "http://evil.example.com#@192.168.1.5/x",
        allowed: false,
    },
    Case {
        what: "an internationalised host matches its punycode pattern",
        patterns: &["xn--b1a.xn--p1ai"],
        url: "http://\u{432}.\u{440}\u{444}/x",
        allowed: true,
    },
    Case {
        what: "an internationalised host does not match an unrelated pattern",
        patterns: &["xn--e1afmkfd.xn--p1ai"],
        url: "http://\u{432}.\u{440}\u{444}/x",
        allowed: false,
    },
    // ------------------------------------------------------ several patterns
    Case {
        what: "the second of several patterns matches",
        patterns: &["192.168.1.5:9123", "bridge.local"],
        url: "http://bridge.local/api",
        allowed: true,
    },
    Case {
        what: "none of several patterns matches",
        patterns: &["192.168.1.5:9123", "bridge.local"],
        url: "http://192.168.1.5:9124/x",
        allowed: false,
    },
];

#[test]
fn allowlist_table() {
    for case in CASES {
        let rules: Vec<HostRule> = case
            .patterns
            .iter()
            .map(|pattern| HostRule::strict(*pattern))
            .collect();
        let mut acl = Acl::new();
        acl.grant("subject", &rules)
            .unwrap_or_else(|error| panic!("[{}] grant failed: {error}", case.what));

        let outcome = acl.authorise("subject", case.url);
        assert_eq!(
            outcome.is_ok(),
            case.allowed,
            "[{}] patterns {:?} vs {:?}: expected {}, got {:?}",
            case.what,
            case.patterns,
            case.url,
            if case.allowed { "allowed" } else { "denied" },
            outcome.map(|authorised| authorised.url.to_string()),
        );
    }
}

/// A denial has to be `capability-denied` so the host can surface it loudly as a
/// manifest bug rather than retrying it as a transient network failure.
#[test]
fn denials_use_the_capability_denied_kind() {
    let mut acl = Acl::new();
    acl.grant("subject", &[HostRule::strict("192.168.1.5:9123")])
        .expect("grant");

    for url in [
        "http://192.168.1.6:9123/x",
        "http://192.168.1.5:22/",
        "ftp://192.168.1.5:9123/x",
        "http://user@192.168.1.5:9123/x",
        "http://[::1]:9123/x",
    ] {
        let error = acl
            .authorise("subject", url)
            .expect_err(&format!("{url} should be denied"));
        assert_eq!(
            error.kind,
            ErrorKind::CapabilityDenied,
            "{url} produced the wrong kind: {error:?}"
        );
        assert_eq!(error.retryable, Some(false), "{url} was marked retryable");
    }
}

/// A URL the driver built wrong is a plugin bug, not a network condition, so it
/// is reported as `contract` — which the host attributes to the plugin by name.
#[test]
fn an_unparseable_url_is_a_contract_error_not_a_denial() {
    let mut acl = Acl::new();
    acl.grant("subject", &[HostRule::strict("*")])
        .expect("grant");
    let error = acl
        .authorise("subject", "not a url at all")
        .expect_err("should fail");
    assert_eq!(error.kind, ErrorKind::Contract);
}

/// The whole point of per-plugin allowlists.
#[test]
fn one_plugins_allowlist_is_not_another_plugins() {
    let mut acl = Acl::new();
    acl.grant("elgato", &[HostRule::strict("192.168.1.5:9123")])
        .expect("grant");
    acl.grant("hue", &[HostRule::accept_invalid_cert("192.168.1.9")])
        .expect("grant");

    assert!(
        acl.authorise("elgato", "http://192.168.1.5:9123/elgato/lights")
            .is_ok()
    );
    assert!(
        acl.authorise("hue", "http://192.168.1.5:9123/elgato/lights")
            .is_err(),
        "hue reached a host only elgato declared"
    );
    assert!(
        acl.authorise("elgato", "https://192.168.1.9/clip/v2/resource")
            .is_err(),
        "elgato reached a host only hue declared"
    );
}

#[test]
fn revoking_a_grant_denies_immediately() {
    let mut acl = Acl::new();
    acl.grant("hue", &[HostRule::strict("192.168.1.9")])
        .expect("grant");
    assert!(acl.has_grant("hue"));
    acl.revoke("hue");
    assert!(!acl.has_grant("hue"));
    assert!(acl.authorise("hue", "https://192.168.1.9/x").is_err());
}

/// The relaxed policy exists for one device. It must be reachable only by a
/// plugin whose manifest declared it, for the host it declared it on.
#[test]
fn the_relaxed_tls_policy_is_reachable_only_where_declared() {
    let mut acl = Acl::new();
    acl.grant(
        "hue",
        &[
            HostRule::accept_invalid_cert("192.168.1.9"),
            HostRule::strict("192.168.*.*"),
        ],
    )
    .expect("grant");
    acl.grant("elgato", &[HostRule::strict("192.168.*.*:9123")])
        .expect("grant");

    // Declared host: relaxed.
    assert_eq!(
        acl.authorise("hue", "https://192.168.1.9/clip/v2/resource")
            .expect("allowed")
            .tls,
        TlsPolicy::AcceptInvalidCert
    );
    // Same plugin, a host it declared strictly: strict.
    assert_eq!(
        acl.authorise("hue", "https://192.168.1.20/clip/v2/resource")
            .expect("allowed")
            .tls,
        TlsPolicy::Strict
    );
    // A plugin that declared no relaxation cannot obtain one for the same host.
    assert_eq!(
        acl.authorise("elgato", "https://192.168.1.9:9123/elgato/lights")
            .expect("allowed")
            .tls,
        TlsPolicy::Strict
    );
}

/// Every pattern is validated when the ACL is built, so `authorise` never has to
/// decide what a malformed pattern means. The plugin is refused up front instead.
#[test]
fn a_malformed_pattern_is_refused_at_grant_time_with_the_pattern_quoted() {
    let mut acl = Acl::new();
    let error = acl
        .grant(
            "hue",
            &[
                HostRule::strict("192.168.1.5"),
                HostRule::strict("19*.168.*.*"),
            ],
        )
        .expect_err("should refuse");
    assert!(
        error.message.contains("19*.168.*.*"),
        "message did not name the bad pattern: {}",
        error.message
    );
    // Nothing was granted, so the plugin has no partial allowlist.
    assert!(!acl.has_grant("hue"));
}

/// The most likely confusion given the default-port rule, so the message has to
/// explain it rather than just saying no.
#[test]
fn a_port_denial_explains_the_default_port_rule() {
    let mut acl = Acl::new();
    acl.grant("elgato", &[HostRule::strict("192.168.*.*")])
        .expect("grant");
    let error = acl
        .authorise("elgato", "http://192.168.1.5:9123/elgato/lights")
        .expect_err("should deny");

    assert!(
        error.message.contains("192.168.1.5:9123"),
        "{}",
        error.message
    );
    assert!(error.message.contains("192.168.*.*"), "{}", error.message);
    assert!(
        error.message.contains("default port"),
        "the message must explain the port rule: {}",
        error.message
    );
}
