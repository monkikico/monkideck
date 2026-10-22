# The Rust core transport: the layer a plugin cannot reach around

**Date:** 2026-08-28
**Scope:** v0 plan task 6 (SG-2) — `monkideck-core`: the error taxonomy, the HTTP allowlist, and the three capability-gated transports.
**Delivered:** 7 source files, 3 integration test files, **74 tests** (36 unit + 8 ACL + 13 HTTP + 17 store), 3 ignored by design. Clippy clean. No Tauri dependency.

---

## 1. What changes at this layer

Task 5 built the host loader in TypeScript. It validates manifests, guards every call, and namespaces every key — and all of it runs **in the webview, in the same realm as the plugins it polices**. That is fine as defence in depth and useless as a security boundary: a plugin that wanted to could reach the host's own objects.

Core is across an IPC boundary. It is the last place a check can be made that a plugin cannot reach around, and therefore the only place where a check is load-bearing rather than advisory. Everything in this task follows from that one fact:

> **If only one layer were allowed to have a given check, it would have to be this one.**

That is why `naming.rs` re-validates plugin ids and keys that `manifest-schema.ts` already validated, and why `acl.rs` is the _only_ place host patterns are matched — see AD-6 for why those two answers differ.

---

## 2. The shape of a request

```mermaid
sequenceDiagram
    participant P as plugin (webview)
    participant H as packages/host
    participant A as src-tauri adapter
    participant ACL as core::acl
    participant C as client pool
    participant D as device (LAN)

    P->>H: ctx.http.request({method, url, headers, body})
    Note over H: key/payload checks;<br/>attaches host-resolved pluginId
    H->>A: IPC invoke
    A->>ACL: authorise(plugin_id, url)
    ACL-->>A: Err capability-denied
    Note over ACL,C: nothing has left the machine yet
    ACL-->>A: Ok { parsed url, tls policy }
    A->>C: client_for(policy).request(parsed url)
    C->>D: one request, no redirects followed
    D-->>C: 302 / 404 / 200
    C-->>A: Ok(HttpResponse) — any completed status
    A-->>H: Result<HttpResponse, CoreError>
    H-->>P: Result<HttpResponse, PluginError>
```

Two things to read off that diagram. The request that goes to the device is built from **the URL the ACL parsed**, not from the string the plugin passed — what was checked is what gets sent. And a `302` comes back as `Ok`, because the transport does not follow it.

### The ACL decision

```mermaid
flowchart TD
    START["authorise(plugin_id, url)"] --> PID{"plugin_id valid?"}
    PID -->|no| DENY["Err capability-denied"]
    PID -->|yes| PARSE{"url parses?"}
    PARSE -->|no| CONTRACT["Err contract<br/><i>the driver built it wrong</i>"]
    PARSE -->|yes| SCHEME{"http or https?"}
    SCHEME -->|no| DENY
    SCHEME -->|yes| USER{"userinfo present?"}
    USER -->|yes| DENY
    USER -->|no| HOST{"host kind"}
    HOST -->|IPv6| DENY
    HOST -->|none| DENY
    HOST -->|"IPv4 / domain"| CANON["canonicalise:<br/>lowercase, strip trailing dot,<br/>use the PARSED form"]
    CANON --> GRANT{"plugin has a grant?"}
    GRANT -->|no| DENY
    GRANT -->|yes| MATCH{"first rule matching<br/>host AND port?"}
    MATCH -->|none| DENY
    MATCH -->|"rule R"| OK["Ok { parsed url, R.tls }"]
```

---

## 3. File by file

### `error.rs` — the wire shape, copied deliberately

This is not an idiomatic Rust error enum with a variant per failure site. It is the same five-kind struct the webview already understands, with serde attributes chosen so the JSON matches `packages/plugin-api/src/errors.ts` byte for byte: `camelCase` fields, `kebab-case` kind values, and absent options **omitted rather than serialised as `null`** (the TypeScript side uses `exactOptionalPropertyTypes`, so a `null` would fail the host's own boundary check).

There is a test asserting the serialisation literally, because a rename here without a matching change on the other side surfaces in the webview as an unexplained `contract` error with nothing pointing back at Rust.

The constructors encode retryability rather than leaving it to call sites: `transport()` is retryable, `transport_permanent()`, `capability_denied()` and `auth()` are not. The coordinator's backoff (task 14) reads that field, so a timeout marked non-retryable would put a briefly-slow bridge permanently offline.

### `naming.rs` — a whitelist alphabet instead of escaping downstream

Both identifiers become several things: a filename, an OS keychain account name, a segment of a composed device id. Each has its own escaping rules. Restricting the input alphabet once means **none of them need escaping at all**.

Plugin ids are `[a-z0-9][a-z0-9-]*`: no dots, no separators. Keys are `/`-separated segments, each of which must **begin with an alphanumeric** — which is what makes `..`, `.hidden`, a leading slash, a trailing slash and an empty segment all _unrepresentable_ rather than individually blacklisted. Blacklists are where encoding tricks live; a whitelist has no such surface.

### `acl.rs` — and the finding that reshaped it

Five decisions are documented in the file itself. Four are judgement calls; one is a fact about the world that I got wrong first.

I wrote a table row asserting that `192.168.*.*:9123` should **not** match `http://192.168.1:9123/x`, on the reasoning that three labels is not four. The test failed, reporting the URL as `http://192.168.0.1:9123/x`.

`192.168.1` is not malformed. It is an _abbreviated_ IPv4 address under the WHATWG URL standard, and it means `192.168.0.1`. Probing further, all of these parse to exactly `192.168.1.5`:

| written                           | parsed host                                        |
| --------------------------------- | -------------------------------------------------- |
| `192.168.1.5`                     | `192.168.1.5`                                      |
| `3232235781`                      | `192.168.1.5` (32-bit decimal)                     |
| `0xc0.0xa8.0x01.0x05`             | `192.168.1.5` (hex octets)                         |
| `0300.0250.1.5`                   | `192.168.1.5` (octal octets)                       |
| `192.168.01.05`                   | `192.168.1.5` (zero-padded)                        |
| `192.168.1`                       | `192.168.**0**.1` (abbreviated)                    |
| `192.168.257`                     | `192.168.1.1` (overflowing final part)             |
| `192.168.1.5.6`                   | **parse error** — not a host at all                |
| `[::ffff:192.168.1.5]`            | `[::ffff:c0a8:105]` — IPv6                         |
| `192.168.1.5%2f@evil.example.com` | host `evil.example.com`, userinfo `192.168.1.5%2f` |
| `в.рф`                            | `xn--b1a.xn--p1ai` (punycode)                      |

This is the canonical SSRF-filter bypass family, and it is why the `url` crate is a real dependency and not a convenience. **The implementation was already immune**, because it matches `Host::Ipv4(..).to_string()` — the canonical form, after parsing — rather than the raw authority. A matcher doing its own string surgery would have let every one of those past a deny, or failed to match a legitimate allow.

So the code was right and the test was wrong, but the finding was worth far more than the row: the table gained a whole section asserting the property **in both directions** — that these spellings are _allowed_ under a matching pattern (they are the same host) and _cannot evade_ a non-matching one.

The other decision worth surfacing here is the port rule. **A pattern without a port matches only the scheme's default port.** `192.168.*.*` grants https:443 and http:80 — not 22, not 445, not 8080. Without it, one manifest line that reads like "talk to my light" also grants SSH, SMB and the router admin panel on every host in the range. It costs the launch devices nothing, because both need an explicit port anyway.

### `http.rs`

**A 4xx is not an error.** `request` returns `Ok` for any completed round-trip. Only failure to complete is `Err`. Hue answers 403 when an application key is revoked (an `auth` condition worth prompting re-pairing for); Elgato answers 404 for an unknown endpoint (a `device` condition). The transport cannot tell those apart and must not try.

**Redirects are never followed.** The plan asked that they not be followed _across a host boundary the allowlist would reject_. The obvious implementation — `redirect::Policy::custom` re-checking the ACL per hop — cannot work, and for a structural reason: the policy closure is installed on the `ClientBuilder`, so it cannot see which plugin is making the current request. Clients would have to be per-plugin rather than per-TLS-policy, and the check would live in a callback whose failure mode is a silently-followed hop. `Policy::none()` is stronger and far simpler to be sure of: a bypass is unrepresentable, not merely checked for.

**The client pool exists because `reqwest` cannot do per-request TLS.** `danger_accept_invalid_certs` is a `ClientBuilder` setting. The design doc said "per-request TLS policy"; that was not achievable, so it is per-request _from the caller's point of view_ and implemented as two long-lived clients keyed by policy, with connection pooling preserved. The design doc has been amended.

Four hardening measures were added beyond the criteria, each cheap and each closing something real:

| measure                                                                                       | what it closes                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Methods are an allowlist                                                                      | `CONNECT` would make the transport a tunnel; `TRACE` is a reflection primitive                                                                     |
| `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, proxy headers refused | `Host` is host confusion the ACL cannot see: an allowlisted IP serving virtual hosts would route on a header the plugin chose                      |
| 4 MiB body cap, enforced **while streaming**                                                  | a hostile or broken LAN device could otherwise exhaust memory with an endless answer — no credentials or bypass needed, just one reachable address |
| `system-proxy` compiled out **and** `.no_proxy()` set                                         | a LAN request must never be proxied; an inherited proxy is an exfiltration path                                                                    |

### `secrets.rs` — a trait seam, on purpose

The interesting logic is namespacing and the size ceiling. The keychain is the operating system's. Testing it directly would write real credentials into the developer's Credential Manager on every `cargo test`, fail in CI where no keychain exists, and test Microsoft's code rather than ours. So `SecretStore` is the seam: `KeyringStore` is real, `MemoryStore` serves tests and any headless harness, and one `#[ignore]`d test exercises the real keychain on demand.

The size limit is measured in **UTF-16 bytes**, not UTF-8 and not characters, because that is how `keyring` stores a password on Windows against `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2560). It is enforced on every platform, so a secret that fits on Linux but not Windows cannot become a bug that reproduces on one machine only.

### `store.rs` — keys never touch the filesystem

The obvious layout is a file per key: `{root}/{plugin_id}/{key}.json`. Then `../../elgato/token` is a path traversal and correctness depends on a validator being right forever, against every encoding trick.

Instead there is **one file per plugin**, holding a JSON object, and keys are object keys inside it. A key is a string in a map; it never becomes a path component. The only caller-influenced value that becomes a filename is `plugin_id`, whose alphabet cannot spell `..`. The key validator still runs as defence in depth, but it is no longer the only thing between a plugin and the filesystem — and the tests assert this by **inspecting the directory tree**, not by checking that the validator said no.

Writes are atomic (temp file in the same directory, then rename). This file holds the user's connections; a crash mid-rewrite would otherwise leave truncated JSON and the next launch would find every device gone. A corrupt file is reported rather than silently reset, for the same reason.

---

## 4. What was verified

```
cargo test -p monkideck-core     74 passed, 3 ignored
cargo clippy -p monkideck-core --all-targets     clean
cargo tree -p monkideck-core | grep tauri        (nothing)
```

The HTTP tests run against a **real raw-HTTP server on `127.0.0.1:0`**, not a mock. The properties worth testing are properties of `reqwest`'s configuration — that a 302 is not followed, that a timeout fires, that an endless body is abandoned — and a mock would only assert that the test's own stub behaves as the test wrote it. Each server counts its hits, which is what makes the negative assertions mean something: "the redirect was not followed" is only convincing when the redirect _target_ reports zero arrivals. The same counter proves a denied request never reaches the network at all.

**TLS policy verified end to end** against `self-signed.badssl.com`: the strict client rejects it, the declared-relaxed client accepts it. Those two tests need the internet so they are `#[ignore]`d, but they were run:

```
cargo test -p monkideck-core --test http_policy -- --ignored tls
test tls_strict_rejects_a_self_signed_certificate ... ok
test tls_relaxed_accepts_a_self_signed_certificate ... ok
```

They are a pair on purpose. Either alone proves nothing: if strict does not reject, the relaxed policy is meaningless because everything is already relaxed; if relaxed does not accept, Hue can never pair.

### Failures found and fixed

**1. `default-features = false` on keyring disabled every backend.** keyring 4 renamed its backend features to `*-keyring-store` and already enables the Windows and Linux ones by default. My workspace declaration turned them all off — a build that compiled cleanly and could never store a credential. Caught by the compile error from the _old_ v3 feature name (`windows-native`) that no longer exists; had I guessed the new name correctly, the silent version would have shipped.

**2. The `rust-version` pin silently downgraded keyring by a major version.** keyring 4 needs rustc 1.88; the workspace declared 1.85 (edition 2024's floor), so cargo resolved back to keyring 3 **without a word**. Only visible because `cargo add --dry-run` prints `warning: ignoring keyring@4.1.6 (which requires rustc 1.88.0)`. Bumped to 1.88.

**3. reqwest 0.13's `default-tls` is rustls, not native-tls.** This changed from 0.12. I checked rather than carrying the 0.12 feature names over, which would have produced a confusing feature-not-found error.

**4. I claimed a "pure Rust" TLS stack, and it is not.** rustls's default crypto provider is `aws-lc-rs`, which compiles C. Verified rather than assumed: `target/debug/build/aws-lc-sys-*/output` contains `CMAKE`, and cmake happens to be installed on this machine. The Cargo.toml comment and CLAUDE.md now say so, and record that **cmake is a build prerequisite**. rustls is still the right choice — identical certificate-validation behaviour on every platform matters when one path deliberately accepts an invalid certificate — but the stated reason had to be corrected, not the decision.

**5. The `192.168.1` test failure** — see §3. My expectation was wrong, the code was right, and the table gained a section.

**6. A test written backwards.** The forbidden-header test used `unwrap_or_else(|error| panic!(...))`, which fires on `Err` — so it would have panicked precisely when the header _was_ refused. Caught by reading it back before running; replaced with `expect_err` plus assertions on the kind and the message.

**7. `cargo test` stops at the first failing target.** Worth recording because it distorts mutation-testing output: when a lib unit test fails, the integration tests never run, so the "N passed" counts below are partial for the early-failing mutations. It does not affect whether a mutation was caught.

### Mutation testing

74 tests passing on the first full run needs proving. Fourteen mutations, each restored afterwards:

| #   | Mutation                                                     | Caught by                                                           |
| --- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| M1  | port check removed                                           | 3 tests, incl. the whole ACL table                                  |
| M2  | scheme allowlist widened to `ftp`/`file`/`data`/`javascript` | 1 test — **see below**                                              |
| M3  | userinfo check removed                                       | 2 tests                                                             |
| M4  | last matching rule wins instead of first                     | _first_matching_rule_wins_in_declaration_order_                     |
| M5  | label-count check removed                                    | the ACL table (a bare `*` then matches `example.com`)               |
| M6  | literal labels always match                                  | _first_matching_rule_wins…_                                         |
| M7  | redirects followed                                           | both redirect tests                                                 |
| M8  | forbidden headers allowed                                    | _a_forbidden_header_is_refused_before_the_request_                  |
| M9  | body cap removed                                             | _an_oversized_body_is_abandoned_at_the_cap_                         |
| M10 | timeout not clamped                                          | _timeouts_are_clamped_to_the_ceiling_                               |
| M11 | key validation disabled                                      | 5 tests                                                             |
| M12 | secret namespacing dropped                                   | 3 tests, incl. _one_plugin_cannot_read_another_plugins_secret_      |
| M13 | one shared store file for all plugins                        | 7 tests                                                             |
| M14 | relaxed TLS policy uses the strict client                    | _tls_relaxed_accepts_a_self_signed_certificate_ (needs `--ignored`) |

**M2 found a real weakness in the test table, which is the point of doing this.** Widening the scheme allowlist broke only _one_ test, and not the table — because every scheme row in the table was denied by something _else_ as well. `file:`, `data:` and `javascript:` have no host at all, and a portless `ftp://` fails the default-port check because ftp's default is 21, not 80. The rows looked like they tested the scheme check and did not. Added a row where host and port match exactly (`ftp://192.168.1.5:9123/x` against `192.168.1.5:9123`), so the scheme check is the only thing in the way; re-ran M2 and confirmed the table now fails.

One mutation could **not** be written: matching on un-canonicalised host text. The `url` crate normalises at parse time, so there is no un-normalised form left to accidentally match — the property is structural rather than defended, which is the strongest version of it.

---

## 5. Architectural decisions

### AD-1 — A pattern without a port matches only the scheme's default port

**Decided:** `192.168.*.*` grants https:443 and http:80. Any other port must be written out.

**Alternatives:** (a) A portless pattern matches any port. (b) A port is mandatory in every pattern.

**Why this won:** (a) means one manifest line granting "talk to my light" also grants SSH on 22, SMB on 445 and a router admin panel on 8080 for every host in the range — lateral movement across the user's LAN, from a line that does not look like it does that. (b) is safer still but pointlessly strict for the common `https` case, and would make `*.example.com` unusable without a port nobody thinks about. This is the rule browsers already use for origins, so it is also the least surprising. It costs the launch devices nothing: Elgato needs `:9123` and Hue needs `:443` regardless.

**Revisit when:** a device family needs a port range rather than one port. The answer then is explicit range syntax, not relaxing the default.

### AD-2 — TLS policy is a pool of clients, not a per-request setting

**Decided:** two long-lived `reqwest::Client`s keyed by policy, selected by the matching allowlist rule.

**Alternatives:** (a) A literal per-request policy, as the design doc specified. (b) One client per plugin. (c) Build a client per request.

**Why this won:** (a) is not possible — `danger_accept_invalid_certs` lives on `ClientBuilder`. (c) discards connection pooling and TLS session reuse on a path that polls every few seconds. (b) would be needed if the redirect policy had to consult the ACL, but AD-3 removes that requirement, so it would multiply clients for nothing. The design doc has been amended rather than left stating something untrue.

**Revisit when:** a third TLS policy appears (client certificates are the plausible one), at which point the pool becomes a map keyed by policy rather than two fields.

### AD-3 — Redirects are never followed

**Decided:** `redirect::Policy::none()`. A 3xx is returned to the driver as a normal `Ok`.

**Alternatives:** (a) `Policy::custom` re-checking the ACL per hop, as the plan implies. (b) Follow redirects only within the same host.

**Why this won:** (a) cannot see which plugin is calling, because the closure is installed on the builder — it would force per-plugin clients and put the security check in a callback whose failure mode is a silently-followed hop. (b) is defensible but still leaves the transport making a decision the driver is better placed to make, and neither launch device redirects. `none()` makes a bypass unrepresentable rather than checked for, which is a much cheaper thing to be confident about.

**Revisit when:** a device API is found that genuinely requires redirect following. The fix is then to expose it as an explicit, per-request opt-in with the target re-authorised, not to change the default.

### AD-4 — Host matching is textual on names, canonical on addresses; IPv6 is refused

**Decided:** match the parsed host — canonical dotted-quad for IPv4, lowercased punycode for domains. Names and addresses never match each other. All IPv6 literals are denied in v0.

**Alternatives:** (a) Resolve the host and match the resulting address. (b) Match the raw authority string. (c) Support IPv6.

**Why this won:** (b) is the bypass family in §3 and is simply wrong. (a) sounds stronger and is a trap: it means a DNS lookup inside the authorisation check, it breaks when a name has several addresses, and it still does not defend against rebinding because the resolution can change between the check and the connection. **This design does not defend against DNS rebinding** — that is stated plainly in the module docs rather than implied away. (c) is deferred because both launch devices are IPv4 and IPv6 support has a real trap in it: `[::ffff:192.168.1.5]` reaches the same device as `192.168.1.5`, so adding IPv6 without handling IPv4-mapped addresses deliberately would open a way around an IPv4 allowlist.

**Revisit when:** either a device is IPv6-only, or hostname-based allowlisting becomes common enough that rebinding is worth addressing — the fix for that is pinning the resolved address for the connection's lifetime, which belongs with the connection model, not here.

### AD-5 — A store key never becomes a path component

**Decided:** one JSON file per plugin; keys are object keys inside it.

**Alternatives:** (a) A file per key. (b) A file per key with a hashed filename.

**Why this won:** (a) makes every key a traversal risk and makes correctness depend on a validator being right forever against `%2e%2e`, `..\\`, Unicode normalisation and NTFS alternate data streams. (b) fixes traversal but makes the store unreadable by a human debugging a support issue, and hashing is a strange price to pay for something a different layout avoids entirely. One file per plugin also makes a write atomic in one rename, which is what protects the user's connection list.

**Revisit when:** a plugin's state grows large enough that rewriting the whole file per `set` is measurable. These are addresses and identifiers, so that is a long way off; the fix would be a real embedded key-value store, not a file per key.

### AD-6 — Key syntax is checked in both layers; host matching is checked in only one

**Decided:** `naming.rs` duplicates the TypeScript key/id rules. `acl.rs` is the only host-pattern matcher in the project.

**Alternatives:** (a) Duplicate both. (b) Duplicate neither.

**Why this won:** the two rules differ in the property that governs duplication, which is complexity. The key rule is a fixed whitelist with no room to diverge, and it guards the boundary a compromised plugin attacks first, so a second copy is cheap insurance. Glob host matching is complex enough that two implementations _would_ eventually disagree — and the disagreement itself would be the vulnerability, with one layer approving what the other rejects and neither being obviously wrong. (b) would leave the last line of defence in the realm the attacker shares.

**Revisit when:** the matcher can be genuinely single-sourced — compiled to WASM from this Rust, so the host runs the same code rather than a second implementation of the same rules.

### AD-7 — Secrets go through a `SecretStore` trait

**Decided:** a trait, with `KeyringStore` and `MemoryStore`.

**Alternatives:** (a) Call `keyring` directly and test against the real keychain. (b) Call directly and leave namespacing untested.

**Why this won:** (a) writes real credentials into the developer's Credential Manager on every test run, cannot work in CI, and spends the test budget on the OS's correctness rather than ours. (b) leaves the single most important promise of the capability — one plugin cannot read another's secret — unasserted. The trait also gives a headless build a working store, which `packages/host`'s integration harness will want.

**Revisit when:** nothing foreseeable. If a second real backend appears (a hardware token, a password manager), the trait is already the right shape.

### AD-8 — `CoreError` copies the TypeScript wire shape rather than being idiomatic

**Decided:** one struct with a `kind` field, serde-tuned to match `errors.ts` exactly.

**Alternatives:** (a) An idiomatic `thiserror` enum with a variant per failure site, converted at the boundary. (b) Return `Box<dyn Error>` and stringify.

**Why this won:** the whole reason there are five kinds is that each demands a different UI response, and that only works if the kind survives from `reqwest` to a React component. (a) needs a conversion layer that is exactly the place a kind gets flattened or guessed, and the enum's variants would drift from the five. (b) loses the kind entirely. The cost is that this is not how a Rust library would model errors — accepted, because this is a boundary type, not a library API, and the literal serialisation test pins it.

**Revisit when:** core grows internal logic with failures that are genuinely not boundary-facing. Those should get their own private error type and convert into this one at the edge.

### AD-9 — rustls with `aws-lc-rs`, despite requiring CMake

**Decided:** `reqwest` with `default-features = false` plus `rustls`, `http2`, `charset`.

**Alternatives:** (a) `native-tls` — SChannel on Windows, no C build there. (b) `rustls-no-provider` plus an explicit `ring` provider. (c) rustls defaults including `system-proxy`.

**Why this won:** one code path here deliberately accepts an invalid certificate, and SChannel, OpenSSL and rustls disagree at the edges of certificate validation. A security-relevant path that behaves differently per platform can only be reasoned about per platform, and (a) would also bring a _system_ OpenSSL dependency on Linux. (b) avoids CMake but needs explicit provider installation for no benefit while CMake is available. (c) was rejected specifically for `system-proxy`: every request goes to a device on the LAN, so proxying is never correct and an inherited proxy is an exfiltration path — the feature is compiled out _and_ `.no_proxy()` is set, so a future default change cannot reintroduce it silently.

**Revisit when:** CMake becomes an unacceptable build prerequisite — then (b), keeping rustls and swapping only the provider.

---

## 6. References

**URL and host parsing** — the section that did the most work here.

- WHATWG URL Standard — [host parsing](https://url.spec.whatwg.org/#host-parsing) and the [IPv4 parser](https://url.spec.whatwg.org/#concept-ipv4-parser). The normative source for why `3232235781`, `0xc0.0xa8.1.5` and `192.168.1` are all valid spellings of addresses in the `192.168/16` range.
- [`url` crate](https://docs.rs/url/) — the implementation, and the reason canonicalisation happens before matching rather than being something we attempt.
- OWASP — [Server Side Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html). The alternative-encoding and DNS-rebinding sections map directly onto AD-4.
- [RFC 9110 §7.2](https://datatracker.ietf.org/doc/html/rfc9110#section-7.2) — the `Host` header, and why letting a plugin set it is host confusion the allowlist cannot see.

**HTTP client**

- reqwest — [`ClientBuilder::danger_accept_invalid_certs`](https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html#method.danger_accept_invalid_certs) (a builder setting, which is the whole reason for AD-2) and [`redirect::Policy`](https://docs.rs/reqwest/latest/reqwest/redirect/struct.Policy.html).
- [rustls](https://github.com/rustls/rustls) and [aws-lc-rs](https://docs.rs/aws-lc-rs/) — the provider whose CMake requirement corrected the claim in §4.

**Keychain**

- [`keyring`](https://docs.rs/keyring/) — v4, whose renamed `*-keyring-store` features caused failure 1.
- Microsoft — [`CREDENTIALW`](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw) and [`CredWriteW`](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credwritew). `CredentialBlobSize` is capped at `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2560 bytes), and the blob is UTF-16 — hence measuring the limit in UTF-16 bytes.

**Devices**

- Philips Hue — [CLIP API v2](https://developers.meethue.com/develop/hue-api-v2/). The self-signed local certificate is the sole reason `AcceptInvalidCert` exists.

**Books**

- _The Tangled Web_ — Michal Zalewski. Chapter 2 on URLs and their parsing is the direct antecedent of §3: the catalogue of address spellings, authority confusion via userinfo, and why every hand-rolled URL parser is eventually wrong.
- _Secure by Design_ — Johnsson, Deogun, Sawano. Chapters 4–5 on domain primitives and validation order. The whitelist alphabets in `naming.rs`, and the choice to constrain input once rather than escape at every use site, come from here.
