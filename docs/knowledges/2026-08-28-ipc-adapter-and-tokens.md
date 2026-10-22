# The IPC adapter, and why `pluginId` had to stop being an argument

**Date:** 2026-08-28
**Scope:** v0 plan task 7 — the `src-tauri` adapter, the capability table, the narrowed Tauri ACL, and the cross-language error contract.
**Delivered:** `core/src/runtime.rs` + `src-tauri/src/commands.rs`; **99 Rust tests** (up from 74) and **268 TypeScript tests** (up from 240). `src-tauri/src/` is 134 code lines with zero branches.

---

## 1. The problem this task actually had to solve

Task 6 finished with every core entry point looking like this:

```rust
pub fn store_get(&self, plugin_id: &str, key: &str) -> CoreResult<Option<Value>>
```

That is a perfectly good Rust API. As an **IPC surface** it is a hole, and the
plan said so in its own risk note: _"if it can be spoofed from the webview the
capability model is decorative."_

The mechanics are simple. In v0 plugins are TypeScript sharing the webview realm,
so `invoke` is reachable from plugin code. Had the command been
`store_get(pluginId, key)`, the Hue plugin could read Elgato's stored state by
typing `"elgato"`. The host wrapper supplies the right id for a well-behaved
plugin and does precisely nothing about a badly-behaved one.

The plan's own answer was "enforced by the host wrapper only — record this
limitation." That is honest but weak, and the fix turned out to be cheap.

## 2. Capability tokens

`acl_grant` mints 32 bytes of OS randomness and returns it as an opaque
`CapabilityToken`. Core keeps the token → plugin-id map. **No IPC command accepts
a plugin id.**

```mermaid
sequenceDiagram
    participant P as plugin (webview)
    participant H as packages/host
    participant A as src-tauri
    participant R as core::Runtime

    Note over H,R: phase 2 of the load — no plugin code has run yet
    H->>A: acl_grant("hue", [rules])
    A->>R: grant
    R-->>A: CapabilityToken (32 random bytes)
    A-->>H: token
    Note over H: held in module scope,<br/>closed over by hue's ctx only
    H->>A: acl_seal()
    A->>R: seal — no further grants, ever

    Note over P,R: phase 3 — plugin code runs for the first time
    P->>H: ctx.store.get("bridge-ip")
    H->>A: store_get(token, key)
    A->>R: store_get
    R->>R: token -> "hue"
    R-->>A: Ok(value) scoped to hue
```

The difference is not cosmetic. Forging an identity goes from _typing another
plugin's name_ to _extracting a private variable from another module's closure_.

### What this does not fix

Stated plainly, because a security claim that overstates itself is worse than
none:

- Plugins still share the webview realm. A determined plugin may be able to reach
  the host's internals by means other than a forged argument.
- Every plugin necessarily holds its **own** token, which is correct and is also
  the whole attack surface that remains.

So the capability model is **strong defence in depth against bugs and imperfect
defence against malice**. Real isolation arrives with the runtime loader
(phase 1), when a plugin lives in a Worker and receives only a message port.

### Two details that are easy to get wrong

The token type has **no `Display` and a redacted `Debug`**:

```rust
impl std::fmt::Debug for CapabilityToken {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str("CapabilityToken(<redacted>)")
    }
}
```

A token in a log line is a leaked identity, and `{:?}` inside a `log::warn!` is
exactly how that happens. There is a test asserting the redaction, and another
asserting that a **denial does not echo the token back** — an error message is a
log line too.

Minting has **no fallback to a weaker randomness source**. If `getrandom` fails,
`grant` fails. A predictable token would be worse than none, because the design
would still look correct.

## 3. Sealing, and why it needed the loader restructured

A token stops impersonation. It does nothing about a plugin calling `acl_grant`
for _itself_ with `{pattern: "*.*.*.*"}`. So `grant` refuses once
`seal()` has been called.

On its own that is worthless: a plugin could grant itself a wildcard during the
open window. The seal is only worth something if **no plugin code has run by the
time it closes** — which the old loader could not promise, because it validated,
imported and activated each plugin in turn.

So `loadPlugins` became three phases:

```mermaid
flowchart TD
    subgraph P1["Phase 1 — manifests only. NO plugin code."]
        A["parse manifest"] --> B["check apiVersion"] --> C["duplicate id?"] --> D["capabilities backed?"]
        D --> ACC["accepted[]"]
    end
    subgraph P2["Phase 2 — grant + seal. Still no plugin code."]
        G["grantCapabilities(manifests)"] --> S["acl_seal()"]
    end
    subgraph P3["Phase 3 — the first plugin code to run."]
        I["import module"] --> AC["activate(ctx)"] --> X["cross-check contributes"] --> RG["guard + register"]
    end
    ACC --> G
    S --> I
    X -.->|"refused here"| REV["revokeCapability(pluginId)"]
    ACC -.->|"grant threw"| FATAL["refuse ALL, load nothing"]
```

Three consequences worth noting, each with a test:

1. **`grantCapabilities` is called exactly once and is the first event in the
   log.** The test asserts the _order_ of events, not merely that the hook ran —
   `["grant", "import:alpha", "activate:alpha", …]`. A hook that fires at the
   right time by coincidence would pass a weaker test.
2. **It is called even with nothing to grant.** Skipping the call for an empty
   list would leave the table open for the life of the process.
3. **A failed grant is fatal for the whole load.** Activating plugins whose
   capabilities are in an unknown state is worse than starting with no devices and
   a clear reason on screen.

And **capabilities are revoked** when a plugin is refused in phase 3, because a
plugin can still fail for a reason only its code reveals. A live token for a
plugin that never loaded is a grant with no owner.

The restructure introduced exactly one bug, and it was caught: duplicate-id
detection used `registry.has(id)`, which is always false in phase 1 because
nothing is registered until phase 3. Mutation T4 confirms a test now covers it.

## 4. The adapter

```
src-tauri/src/   total 208 lines   code 134 lines
  commands.rs    149 / 95    13 commands, zero if/match/for/while
  lib.rs          53 / 35    one branch: cfg!(debug_assertions)
  main.rs          6 /  4
```

Thirteen commands, each of which maps arguments, calls one `Runtime` method, and
returns. Error conversion is _free_ — `CoreError` already serialises to the shape
the TypeScript side expects, so there is no mapping layer here to get wrong.

The single thing this crate does that `core` cannot is resolve the platform
application-data directory, which is exactly why `StoreTransport::new` takes a
root instead of finding one:

```rust
let store_root = app.path().app_data_dir()?;
app.manage(monkideck_core::Runtime::new(store_root)?);
```

One design note on `Runtime::http_request`: it authorises, **drops the lock**, and
only then awaits. A `std::sync::RwLock` guard must not be held across an await
point, so `HttpTransport` gained a `dispatch(&Authorisation, …)` alongside
`request(&Acl, plugin_id, …)`. Taking an `Authorisation` rather than a URL string
is what keeps the lower-level method safe to expose: the only way to obtain one is
from `Acl::authorise`, so a caller cannot use it to skip the check. A pleasant
side effect is that every denial now happens strictly before any await.

## 5. The cross-language error contract

The criterion asked that the five kinds "round-trip into the TS taxonomy". A test
on one side can only ever assert what that side believes, so the check is a
**committed fixture asserted from both**:

```
core/tests/fixtures/error-taxonomy.json
  ├── core/tests/error_taxonomy.rs                     — CoreError serialises to exactly this
  └── packages/host/src/__tests__/error-taxonomy.test.ts — each case is a valid PluginError,
                                                           and the kinds are exactly the union
```

The last clause is the one that prevents drift, and it needed two halves because
a TypeScript union is erased at runtime:

| half         | mechanism                                                                     | catches                                      |
| ------------ | ----------------------------------------------------------------------------- | -------------------------------------------- |
| compile time | `Exclude<PluginErrorKind, ListedKind>` and its inverse, both asserted `never` | a kind added to or removed from the contract |
| run time     | the fixture's kinds compared against the same list                            | a kind added to the fixture alone            |
| Rust         | serialisation asserted against the fixture                                    | any wire-shape change on the Rust side       |

There is no edit that satisfies all three by accident. Generating the fixture from
the Rust test was considered and rejected: it would make the check depend on run
order across two toolchains, and would silently rewrite the expectation whenever
Rust changed — precisely the drift it exists to catch.

## 6. What was verified

```
cargo test              99 passed, 3 ignored     (54 unit + 8 acl + 7 taxonomy + 13 http + 17 store)
cargo clippy --all-targets   clean
cargo fmt --check            clean
cargo tree -p monkideck-core | grep -c tauri   → 0
pnpm test               268 passed (9 files)
pnpm typecheck / lint / format:check           clean
```

Things checked rather than assumed:

**The narrowed ACL is live, not just written down.** `core:default` bundles nine
permission sets; the capability file now lists five. Confirmed by reading the
_generated_ `src-tauri/gen/schemas/capabilities.json`, which shows exactly those
five and no `core:tray`, `core:menu`, `core:image` or `core:resources`. Reading
the source file would only have proven a string was edited.

**The compile-time union proof fires.** Added a sixth kind to `PluginErrorKind`,
ran `tsc` → 1 error; removed it → clean. A type-level assertion nobody has watched
fail is decoration, which this repo has now learned twice.

**`src-tauri` contains no logic.** `grep -nE '^\s*(if|match|for|while)'` over
`commands.rs` returns nothing.

### Mutation testing

Eleven mutations across the new code, all caught:

| #   | Mutation                                       | Caught by                                               |
| --- | ---------------------------------------------- | ------------------------------------------------------- |
| R1  | a token resolves to _some_ plugin, not its own | 4 tests, incl. _a_token_reaches_only_its_own_namespace_ |
| R2  | seal check removed from `grant`                | both sealing tests                                      |
| R3  | duplicate plugin id allowed                    | _a_duplicate_plugin_id_is_refused_                      |
| R4  | token is just the plugin id                    | _a_token_is_long_and_unpredictable_                     |
| R5  | `revoke` leaves the token live                 | all three revocation tests                              |
| R6  | `Debug` prints the token                       | _a_token_does_not_print_itself_                         |
| T1  | grant skipped when the accepted list is empty  | _is called even when there is nothing to grant_         |
| T2  | refusals no longer revoke                      | 6 tests                                                 |
| T3  | a failed grant is survivable                   | both fatal-grant tests                                  |
| T4  | duplicate check back on the empty registry     | 2 tests — **the bug the restructure introduced**        |
| T5  | grant never awaited                            | 6 tests, incl. the ordering assertion                   |

### Not verified: the CSP

`csp: null` became a real policy, and `connect-src 'self' ipc:
http://ipc.localhost` is what turns "plugins must not call `fetch`" from an ESLint
rule into a platform guarantee. That is worth having, and it is **not runtime
verified** — the effect of a CSP is only observable in a running browser engine,
and nothing available here loads the page. `cargo build` confirms the config
parses; that is all it confirms.

`docs/manual-smoke.md` was created for this, with the exact check, the reason it
cannot be automated, and the one-line revert if it fails. Recording an unverified
change as unverified is the point; the alternative was either to skip a real
hardening measure or to claim something untested.

---

## 7. Architectural decisions

### AD-1 — Plugin identity is an opaque token, not a plugin id

**Decided:** `acl_grant` mints 32 bytes of OS randomness; every transport command
takes that token; core owns the token → plugin-id map.

**Alternatives:** (a) `pluginId` on each command, with the host wrapper supplying
it — what the plan specified. (b) A per-plugin Tauri capability, using Tauri's own
ACL to distinguish callers. (c) A signed/HMAC'd identity rather than a bearer
token.

**Why this won:** (a) is forgeable by typing a string, and the plan's own risk note
says that makes the model decorative. (b) does not work: Tauri capabilities are
scoped per _window_, and every plugin lives in the same one, so Tauri cannot tell
them apart. (c) adds key management to defend against an attacker who, sharing the
realm, could simply use the signing path the host uses — no gain for real
complexity. A bearer token is the right weight for the actual boundary: it makes
identity unforgeable _by argument_, which is the whole class of attack an IPC
surface introduces.

**Revisit when:** plugins move to Workers (phase 1). The token then becomes
per-port and can be bound to the port's identity, at which point it defends
against malice and not just against forged arguments.

### AD-2 — The capability table is sealed, and the loader runs in three phases

**Decided:** `grant` refuses after `seal()`. `loadPlugins` validates all manifests,
then grants and seals, then imports and activates.

**Alternatives:** (a) No seal — the host is trusted not to grant twice. (b) Seal,
but keep the loader's per-plugin loop. (c) Allow re-opening the table under a
separate privileged command.

**Why this won:** (a) leaves `acl_grant` callable by any plugin for the life of the
process, with a wildcard pattern, which defeats the ACL entirely. (b) is the trap:
it _looks_ like it closes the hole while the open window still contains every
plugin's `activate`, so a plugin could self-grant before the seal. Only the phase
split makes "no plugin code ran while the table was open" true, and it is cheap —
manifest validation was already pure data. (c) recreates the hole behind one extra
call.

**Revisit when:** runtime plugin loading arrives, which genuinely needs to add a
plugin after startup. The answer then is not to unseal but to make grants
_additive under a privileged path the plugin realm cannot reach_ — most likely a
second window or a Rust-side trigger.

### AD-3 — A committed fixture asserted from both sides, not generated by either

**Decided:** `error-taxonomy.json` is committed; Rust asserts it serialises to it,
TypeScript asserts it parses from it and covers exactly the union.

**Alternatives:** (a) The Rust test writes the file and TypeScript reads it.
(b) Duplicate the expected shapes in each language's tests. (c) Generate
TypeScript types from Rust with a tool.

**Why this won:** (a) silently rewrites the expectation whenever Rust changes,
which is the exact drift being guarded against, and makes the check depend on run
order across two toolchains. (b) is two independent guesses that can agree with
each other and disagree with reality. (c) is the right long-term answer and far
too much machinery for one struct with five variants; the fixture buys most of the
benefit for a file anyone can read in review.

**Revisit when:** the number of shared types crosses roughly five, or a type gains
enough variants that a hand-written fixture stops being readable. Then codegen
(`ts-rs`, `specta`) earns its keep.

### AD-4 — `src-tauri` gets a `Runtime` to hold rather than assembling the parts

**Decided:** `core::Runtime` bundles the ACL, the token table, and the three
transports. The adapter constructs one and manages it as Tauri state.

**Alternatives:** (a) The adapter holds `Acl`, `HttpTransport`, `SecretsTransport`
and `StoreTransport` separately and wires each command. (b) Global statics in core.

**Why this won:** (a) would put the token lookup, the lock discipline and the
"authorise then drop the guard before awaiting" rule _in the adapter_ — that is
logic, in the one file that is not allowed any, and untestable without a webview.
Moving it into `Runtime` is what keeps `commands.rs` down to 95 code lines with no
branches. (b) makes tests share state and cannot be given a temporary store root.

**Revisit when:** a second shell is added. `Runtime` is deliberately the seam, so
that should be an adapter rewrite and nothing more.

### AD-5 — A CSP is set despite being unverifiable here

**Decided:** set `csp` and `devCsp`; record the check in `docs/manual-smoke.md`.

**Alternatives:** (a) Leave `csp: null` and note the recommendation. (b) Set it and
say nothing about verification.

**Why this won:** the CSP is the difference between invariant 2 ("plugins never
call `fetch`") being a lint rule and being a platform guarantee — and a lint rule
protects nothing once plugins load at runtime. (b) is the option this project keeps
refusing: earlier in this same task, keyring's macOS backend features were
_deliberately left unset_ because they could not be compiled here. The distinction
is that a CSP **can** be validated to the limit of what is possible locally (the
config parses, the build succeeds) and its failure mode is one visible symptom with
a one-line revert, whereas an unbuildable feature set is a silent trap. Shipping it
with the check written down is better than either extreme.

**Revisit when:** a headless smoke harness exists — a WebView2 or Playwright pass
that loads the built app and reads the console. That would move this out of the
manual file entirely.

---

## 8. References

**Tauri**

- [Calling Rust from the frontend](https://v2.tauri.app/develop/calling-rust/) — command signatures, `State`, async commands, and how a `Result<T, E>` rejects the JS promise with the serialised `E`.
- [Capabilities](https://v2.tauri.app/security/capabilities/) and [Permissions](https://v2.tauri.app/security/permissions/) — what `core:default` bundles, and the fact that capabilities are scoped per window, which is why they cannot separate plugins sharing one webview (AD-1).
- [Content Security Policy](https://v2.tauri.app/security/csp/) — the `csp` / `devCsp` split, and the `ipc:` / `http://ipc.localhost` sources IPC needs in `connect-src`.
- [`app.path()` / path resolution](https://v2.tauri.app/reference/javascript/api/namespacepath/) — the one shell-specific value `core` cannot obtain itself.

**Randomness and tokens**

- [`getrandom`](https://docs.rs/getrandom/) — chosen over `rand` because tokens need exactly one thing, unpredictable bytes from the OS.
- OWASP — [Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html). The bearer-token reasoning is the session-identifier reasoning: enough entropy that guessing is not a threat model, never logged, and invalidated on revocation.

**Content Security Policy**

- MDN — [`connect-src`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Security-Policy/connect-src). The directive that makes "plugins must not call `fetch`" enforceable rather than advisory.

**Books**

- _Building Secure and Reliable Systems_ — Beyer, Adkins, Blankinship, Lewandowski, Oprea, Stubblefield (Google). Chapters on least privilege and trust boundaries. Two ideas here are theirs: a capability should be _unforgeable rather than merely checked_, and the honest way to describe a boundary is by what it does **not** stop — which is what §2's "what this does not fix" is for.
- _Secure by Design_ — Johnsson, Deogun, Sawano. The "make the illegal state unrepresentable" thread running through the whole task: the strongest version of "a plugin cannot name another plugin" is not a validated argument but no argument at all.
