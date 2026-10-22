# Two transports behind one seam: the TypeScript side of the boundary

**Date:** 2026-08-29
**Scope:** v0 plan task 8 — `packages/host/src/transport/`: the Tauri IPC adapter, the in-memory mock every driver test will use, the IPC error mapping, and the cross-language command check.
**Delivered:** four source files and four test suites. **418 TypeScript tests** (up from 268), 99 Rust tests unchanged. All 16 mutations against the new suites caught, one only after a test was strengthened.

---

## 1. What was actually missing

After task 7 the whole path existed except its last joint. Core could authorise,
fetch, store and encrypt; `src-tauri` exposed thirteen commands; the host could
validate a manifest and build a `PluginContext`. But `createPluginContext` takes
a `CapabilityBackends` object, and **nothing implemented one**. Every test so far
had injected hand-written stubs.

So task 8 is small in surface and load-bearing in effect: write the real
backends, write a good fake, and make them indistinguishable to a driver.

That last clause is the whole point. Tasks 10 and 11 write the Elgato and Hue
drivers, and neither can be developed against hardware on every save. They will
be written against recorded fixtures and must then work, unchanged, against a
real bridge. If the two transports differ in any way a driver can observe, that
promise is broken and nobody finds out until a light fails to turn on.

```mermaid
graph TD
    D["driver — plugin code"] -->|"ctx.http.request"| C["createPluginContext<br/>key validation, boundary walk, capability scoping"]
    C -->|CapabilityBackends| M["createMockTransport<br/>recorded fixtures"]
    C -->|CapabilityBackends| T["createTauriTransport<br/>invoke → IPC"]
    T -->|"http_request(token, request)"| R["src-tauri commands"]
    R --> K["monkideck-core Runtime<br/>ACL, reqwest, keyring, JSON store"]

    style C fill:#e8f0fe
    style M fill:#e8f5e9
    style T fill:#fff4e5
```

The seam is at `CapabilityBackends`, one layer **below** `PluginContext`. That
placement is deliberate and is the single most useful decision in this task. It
means a driver tested through the mock still goes through the host's real key
validation, real namespacing and real serialisability walk — only the last hop,
the IPC call, is faked. Faking at the `PluginContext` level instead (which is
what `plugin-fake`'s `mock-context.ts` does, for a different purpose) would fake
away the host's own logic along with the shell.

---

## 2. The mock, and what it refuses to do

`createMockTransport({ http: [...] })` takes recorded exchanges keyed by method
and URL, and hands back backends plus a `context(manifest)` helper that runs the
real `createPluginContext`.

Three behaviours took a decision rather than a default.

**Keys are canonicalised.** The lookup key is `METHOD` plus
`new URL(url).toString()`, so a fixture written `http://example.test` matches a
request for `http://example.test/`, and an explicitly-written default port
matches an omitted one. Core canonicalises before matching for security reasons
(see task 6's entry on IPv4 spellings); the mock does it for a much duller
reason — a fixture that mysteriously never matches costs an afternoon, and the
mismatch is invisible in a diff.

**The last fixture repeats.** Several fixtures may share a key; calls consume
them in order and the final one answers everything after itself. So one fixture
serves a driver that polls, and a list scripts a sequence — "the light was off,
then on" — without any per-test bookkeeping.

**An unrecorded request returns `Err(contract)` rather than throwing.** Throwing
would propagate into the driver and be caught by `guardDriver`, which would
report it as _the driver's_ contract violation and send the author to the wrong
file. Returning an error also exercises the driver's error path, which is often
the interesting one. The risk in that choice is a test passing green because the
driver swallowed the error, so the mock records every miss in `unmatched` and
every never-requested fixture in `unusedFixtures`, and the file's header says to
assert on them.

And then the part worth arguing about: **the mock enforces none of core's
policy.** No host allowlist, no 30-second timeout ceiling, no 4 MiB body cap, no
forbidden-header list.

This is not laziness, it is invariant 22. `context.ts` already refuses to
duplicate the allowlist, on the grounds that two glob matchers eventually
disagree and the disagreement is the vulnerability. The same logic applies to a
test double with more force: a test that asserts a rule through a _copy_ of that
rule proves nothing about the code that ships, while looking exactly like
coverage. `core/tests/acl.rs` and `core/tests/http_policy.rs` already test those
rules against the implementation that enforces them.

The consequence is real and is written at the top of `mock-transport.ts` rather
than buried here: **a driver that sets a `Host` header, or asks for a 60-second
timeout, will pass its tests and be refused in production.** The way to test
those paths is to inject a `capability-denied` fixture, which is what the error
injection is for.

One exception was allowed: the 2560-byte Windows Credential Manager limit is
mirrored, because it is a single number with no room to diverge and because a
driver storing an over-long secret would otherwise pass on Linux and fail on a
user's Windows machine. It is commented as the exception it is.

---

## 3. The Tauri adapter: where the token lives

The adapter is the only file in the repo outside `apps/desktop` allowed to import
`@tauri-apps/api`. Everything else in the host stays runnable in a bare Node
process — worth exactly as much on this side as `core/` having no `tauri`
dependency is worth on the Rust side, and for the same reason: once the shell
leaks into the logic, the logic can only be tested by launching a desktop app.

Task 7 established that no IPC command accepts a plugin id. The consequence for
this file is that it must hold the token map. `CapabilityBackends` passes
`pluginId` as the first argument of every call — supplied by the host from a
validated manifest, never by the plugin — and the adapter uses it only to _look
up_ a token. The id never goes on the wire.

```mermaid
sequenceDiagram
    participant L as loadPlugins
    participant T as createTauriTransport
    participant C as core Runtime
    participant P as plugin module

    Note over L,C: phase 1 — manifests validated, no plugin code has run
    L->>T: grantCapabilities([elgato, hue])
    T->>C: acl_grant(pluginId "elgato", rules)
    C-->>T: CapabilityToken
    T->>C: acl_grant(pluginId "hue", rules)
    C-->>T: CapabilityToken
    T->>C: acl_seal()
    Note over C: no further grant is possible, ever

    Note over L,P: phase 3 — only now is any plugin imported
    L->>P: import + activate(ctx)
    P->>T: ctx.http.request(...)
    T->>C: http_request(token, request)
```

The token map lives in a **closure**, not at module scope. Module scope would
make a second transport instance structurally impossible, which sounds like a
feature — but it would also need a reset hook for tests, and a reset hook is a
genuine way to clear the capability table at runtime. That is worse than the
problem it solves. Two instances are already prevented by the thing that should
prevent them: core seals after the first `grantCapabilities`, so a second
instance's grants come back `capability-denied`.

### Failure handling, which took more thought than the happy path

`grantCapabilities` can fail part-way: two plugins granted, the third's pattern
rejected. Three things then have to happen, and the order matters.

1. **Revoke every token already minted.** The loader refuses _all_ plugins when
   this throws, so a surviving token is a grant with no owner — exactly what
   `revokeCapability`'s contract exists to prevent.
2. **Seal anyway.** Best-effort, because the error being thrown is the more
   useful news, but never skipped. An open capability table plus any later
   script — an injected one, a future feature — is a self-granted `*.*.*.*`.
3. **Rethrow**, so the loader refuses everything.

On the _success_ path, sealing is the opposite: a failure there is **fatal**, not
best-effort. Swallowing it would leave the table open with plugin code about to
be imported, which is the one state that must never be reached. Throwing makes
the loader refuse every plugin, which is the only safe response.

A plugin declaring no `http` capability still gets a token, because secrets and
store are addressed by token too. Core reads an empty rule list as "no HTTP" and
mints the identity anyway — a detail already tested on the Rust side
(`an_empty_rule_slice_means_no_http_not_an_empty_allowlist`) and now on this one.

---

## 4. The retryable trap

`invoke` rejects with whatever comes back, and a `CoreError` is only one of the
possibilities. Tauri itself rejects with a plain string for an unknown command,
a failed argument deserialisation, or a call the app's capability file forbids.
The JS bridge throws a `TypeError` when `__TAURI_INTERNALS__` is absent because
the page is in a plain browser. A future command could return a bare `String`.

The mapping is therefore a check, not a translation: if it looks like the
contract — one of the five kinds, plus a non-empty message — it passes through
**untouched**, so `auth` stays `auth`. Otherwise it becomes `contract` with
`retryable: false`.

That default is the interesting part, and it is about retries rather than
tidiness. `transport` means "the request did not complete, and trying again might
work", which licenses the coordinator to back off and retry indefinitely. Every
unrecognised rejection above is instead a permanent defect in this app: a command
name that does not exist will not start existing. Labelling one `transport` turns
a fix-once bug into an invisible retry loop that also burns the device's rate
limit.

The asymmetry decides it. A real transport failure mislabelled `contract` shows
up as an error the UI reports instead of retrying — annoying and visible. The
other direction is silent and unbounded. So the default is the one that fails
loudly, and it is invariant 21.

The pass-through is rebuilt field by field rather than spread, which doubles as a
whitelist: a field core adds later cannot ride along into a type that claims not
to have it. `detail` is validated with the same `findSerialisationProblem` walk
the plugin boundary uses, because `detail` reaches logs and a `detail` that
cannot be serialised would throw there instead of here.

Rather than assert against hand-written objects, the suite asserts **deep
equality against every case in `core/tests/fixtures/error-taxonomy.json`** — the
file Rust already asserts it produces. So this mapping cannot drift from what
Rust actually sends without a test failing on one side or the other.

---

## 5. The contract nothing type-checks

`invoke("secret_set", { token, key, value })` is a string and an object literal.
Nothing checks it against `#[tauri::command] pub fn secret_set(..)`, and nothing
ever will: two languages joined by JSON. Rename a Rust parameter and both sides
still compile; the failure is a runtime deserialisation rejection that
`errors.ts` correctly labels `contract` and that nobody sees until a user drags a
slider.

`command-contract.test.ts` reads both sources and asserts they agree — command
names, argument names, in both directions. It encodes two Tauri conventions,
which were read out of the installed `tauri-macros` source rather than assumed:

| Thing            | Default               | Consequence                       |
| ---------------- | --------------------- | --------------------------------- |
| Command **name** | `RenamePolicy::Keep`  | The JS string is the Rust fn name |
| Command **args** | `ArgumentCase::Camel` | Rust `plugin_id` is JS `pluginId` |

If a command ever needs `#[tauri::command(rename_all = "snake_case")]`, this test
fails and says so, which is the point.

It also asserts every Rust command is either called by the adapter or listed with
a reason, because an uncalled command is reachable IPC surface. Two are listed:
`core_health` (the desktop app's scaffold check) and `acl_is_sealed` (a read-only
diagnostic that grants nothing). Two further tests keep that list honest — it may
not name a command that _is_ called, nor one that no longer exists — so it cannot
quietly become a way to excuse whatever the test would otherwise flag.

---

## 6. Exempting one file from one ESLint rule

The adapter needs `@tauri-apps/api`; the rest of the host must not have it. That
is the "everything except this one thing" shape this repo has already been bitten
by twice, so it was done carefully and the technique is now in CLAUDE.md.

The trap: `no-restricted-imports` is **replaced wholesale** by a later config
block, not merged. So an `ignores` on the broad host block would have dropped
_every_ host restriction from the adapter — it could then have imported the UI,
a driver, or `node:fs` unnoticed. The narrow block has to restate the
restrictions that still apply.

Restating a ten-entry list by hand is how two copies come to disagree, so the
pattern lists were extracted into shared constants at the top of
`eslint.config.js` and referenced from both blocks. And the exception is scoped
to the **exact path**, never a glob: `**/tauri-*.ts` would let anyone mint a new
exception by choosing a filename.

Three things are then tested, not one:

- the rule still fires for other host files,
- the exempt file still gets every _other_ restriction,
- the exempt file still _needs_ the exemption — an exemption for a file that no
  longer imports Tauri is a hole nobody is watching.

The repo-wide half lives in `imports.test.ts`, which walks every `.ts`/`.tsx`
under `apps/` and `packages/` outside `apps/desktop` and asserts the set of
`@tauri-apps` importers is exactly one file. That is the plan's acceptance
criterion, and a host-directory walk could not have checked it.

---

## 7. What was verified, and what went wrong

**Gates.** `pnpm typecheck`, `pnpm lint`, `pnpm format:check` clean. 418 TS tests
in 13 files. `cargo fmt --check` clean, 99 Rust tests passing, 3 ignored by
design.

**Boundary rules watched to fire.** An `@tauri-apps/api/core` import injected
into `registry.ts` produced an ESLint error and failed three structural tests
(the host-local rule, the external-imports assertion, and the repo-wide scan). A
`@monkideck/ui` import injected into the adapter produced an ESLint error,
proving the exception did not switch the other restrictions off. Both removed and
the tree re-verified clean.

**Interchangeability asserted, not claimed.** A `readBrightness(ctx)` function
written as a driver would be runs against both transports: same value on the
happy path, same error kind on the failure path.

**One thing is not verified.** Every path through the adapter is tested against
an injected `invoke`; the default parameter that reaches for the _real_ one is
not exercised, because nothing calls `createTauriTransport` yet — plan task 13
wires the host into `apps/desktop`. So the real `invoke` → `acl_grant` → `acl_seal`
round trip has never run against a live `Runtime`. Recorded as an open item in
`docs/manual-smoke.md` rather than left as an unstated gap.

**Mutation testing: 16 mutations, all caught** — but only after two of them
found real problems.

| Broken assumption                              | Outcome                          |
| ---------------------------------------------- | -------------------------------- |
| Unrecognised failures become `transport`       | caught                           |
| An unrecognised failure is marked retryable    | caught                           |
| An invented kind is accepted                   | caught                           |
| Fields spread through instead of whitelisted   | caught                           |
| The last fixture stops repeating               | caught                           |
| An unrecorded request looks like `transport`   | caught                           |
| URLs matched raw, without canonicalisation     | **survived** → test strengthened |
| Keys not namespaced per plugin                 | caught                           |
| The table is sealed before the grants          | caught                           |
| A failed grant leaves earlier tokens live      | caught                           |
| A failed grant leaves the table open           | caught                           |
| A plugin with no token borrows another's       | caught                           |
| The plugin id is sent alongside the token      | caught                           |
| A failed seal on the success path is swallowed | caught                           |
| A non-string capability token is accepted      | caught                           |
| A renamed Rust command parameter               | caught                           |

### The three things that actually went wrong

**`store_entries` had shipped with no caller.** Task 7 added the command — "one
plugin's whole namespace, so the host can hydrate on launch without a round-trip
per key" — and nothing in TypeScript could reach it. Found by
`command-contract.test.ts` on its first run, which is precisely the dead-IPC-
surface case that test exists for. Fixed by wiring `storeEntries(pluginId)` onto
both transports, host-facing and deliberately _not_ on `StoreCapability`: a
plugin already knows its own keys, so enumeration buys it nothing and would hand
it a cheap way to inspect state written by an older version of itself.

The alternative was an "uncalled, will be used later" entry in that test's
allowlist. Rejected, because the test's own third assertion exists to discourage
exactly that kind of excuse.

**The command-contract parser silently under-matched.** Its regex used
`(?:<[^>]*>)?` for the type argument, which cannot handle a nested generic —
`call<Readonly<Record<string, JsonValue>>>` ends in `>>>` and defeated it. So the
`store_entries` call was invisible to the very test that had just flagged
`store_entries`. Fixed with `[^(\n]*` (a type argument cannot contain a paren, so
stopping at the first one is both simpler and exact).

Worth noting _why_ this was caught: the parse guard was
`expect(CALLS.length).toBeGreaterThanOrEqual(11)`, and 11 calls did match, so the
guard passed. The coverage test — "every Rust command is called or explained" —
is what failed. The guard has since been rewritten to derive its expectation from
the Rust surface rather than from a magic number.

**A test that passed by doing nothing.** `uses each plugin's own token and never
another's` called `ctx.store?.get()` on a manifest that declares no `store`, so
the optional chain short-circuited and the assertion compared one token against
two. Fixed by using `secrets` (declared by both) and asserting the capability is
defined _before_ calling it. Worth generalising: in a codebase where an
undeclared capability is genuinely absent, `ctx.x?.y()` in a test can silently
become a no-op. Assertions that expect `ok === true` fail safely under
short-circuit; assertions that expect `ok === false`, or that count calls, do
not.

**And the surviving mutation.** Reducing `keyOf` to the raw URL changed nothing,
because the canonicalisation table only ever wrote the **fixture** in the odd
form — and fixtures are canonicalised by a separate code path in
`groupFixtures`. So the request side of `keyOf` was never exercised. A driver
building `http://192.168.1.5:80/x` against a fixture written
`http://192.168.1.5/x` would have missed silently. The table now runs every pair
in both directions, plus a negative case proving a non-default port survives
canonicalisation.

---

## 8. Architectural decisions

### AD-1: The transport seam is at `CapabilityBackends`, not `PluginContext`

**Decision.** Both transports implement `CapabilityBackends`; `context()` runs the
real `createPluginContext` over them.

**Alternatives.** (a) A second hand-built `PluginContext`, mirroring
`plugin-fake`'s `mock-context.ts`. Rejected: it would fake away the host's own
key validation, namespacing and boundary walk, so a driver's tests would not
cover the code that actually runs between it and the wire. (b) Mocking `invoke`
itself in every driver suite. Rejected: it puts Tauri's argument conventions into
every test file, and a driver test should not know that IPC exists.

**Revisit when** plugins move into Workers. The seam then moves to the message
port, and `CapabilityBackends` becomes the thing the worker-side shim rebuilds.

### AD-2: The mock enforces no core policy

**Decision.** No allowlist, timeout ceiling, body cap or forbidden-header check.
The 2560-byte keychain limit is the one mirrored rule.

**Alternatives.** (a) Mirror everything for fidelity. Rejected: a second copy of
a policy is a second chance to disagree, and a test asserting a rule through a
copy of it proves nothing about the shipping code while looking like coverage.
(b) Have the mock call into core over IPC for policy decisions. Rejected: that is
just the real transport, and the mock exists to work without a desktop app.

**The cost is accepted and documented**: a driver violating one of those rules
passes its tests and fails in production. The mitigation is that all four rules
produce `capability-denied`, which is injectable.

**Revisit when** a driver actually gets bitten. If it happens twice, the answer
is probably to have core export its policy constants and check them in one shared
place, not to copy them into the mock.

### AD-3: The token map is a closure, not module state

**Decision.** `createTauriTransport` returns an object closing over a private
`Map`.

**Alternatives.** (a) Module-scope singleton. Rejected: it needs a test reset
hook, and a reset hook is a real runtime path to clearing the capability table.
(b) Store tokens in the registry alongside loaded plugins. Rejected: the registry
is read by UI code, and a token in a structure something renders is a token one
`console.log` from a screenshot.

**Revisit when** the host needs more than one core connection — which would mean
multiple `Runtime`s, and is not foreseen.

### AD-4: Sealing is best-effort on failure, fatal on success

**Decision.** A failed `acl_seal` while rolling back a failed grant is logged and
swallowed; a failed `acl_seal` on the success path throws.

**Alternatives.** (a) Fatal in both cases. Rejected: on the failure path it would
replace a specific, actionable error ("hue's pattern is invalid") with a generic
IPC error, and the loader is going to refuse everything either way. (b)
Best-effort in both. Rejected: that permits the one state that must not exist —
an open capability table with plugin code about to be imported.

**Revisit when** there is a host-level log sink, at which point the swallowed
case should go there rather than to `console.error`.

### AD-5: `storeEntries` is host-facing, not a plugin capability

**Decision.** Exposed on the transport objects, not added to `StoreCapability`.

**Alternatives.** (a) Add `entries()` to `StoreCapability`. Rejected: a plugin
knows its own keys, so it gains nothing, while gaining a cheap way to enumerate
state written by an older version of itself — and every capability that does not
exist cannot be misused. (b) Leave the command unreachable. Rejected: an uncalled
IPC command is attack surface with no owner.

**Revisit when** a driver has a genuine need to enumerate — a migration between
its own schema versions is the plausible case, and would be better served by a
host-driven upgrade hook than by a general capability.

---

## 9. References

Consulted directly while building this:

- `node_modules/.pnpm/@tauri-apps+api@2.11.1/.../core.js` — the actual `invoke`
  implementation. Settled that it rejects with a `TypeError` outside the webview
  rather than hanging, correcting a stale comment in `apps/desktop/src/App.tsx`.
- `~/.cargo/registry/.../tauri-macros-2.x/src/command/wrapper.rs` — read for the
  defaults `ArgumentCase::Camel` and `RenamePolicy::Keep`. These are the two
  conventions `command-contract.test.ts` encodes; guessing them would have been
  a runtime failure with no compile-time signal.
- `core/src/runtime.rs` — `grant`/`seal`/`revoke` semantics, in particular that
  `revoke` works after sealing (documented and tested there) and that an empty
  rule slice mints a token without an allowlist.
- `core/src/acl.rs` — `HostRule` and `TlsPolicy` serde, which confirmed the TS
  `HttpHostRule` crosses the wire with no mapping layer.
- `core/src/transport/http.rs` — `#[serde(rename_all = "camelCase")]` on
  `HttpRequest`/`HttpResponse`, the reason `request` is forwarded unchanged.
- `core/tests/fixtures/error-taxonomy.json` — asserted against directly, so the
  error mapping cannot drift from what Rust sends.

Repo documents this entry builds on:

- `docs/knowledges/2026-08-28-ipc-adapter-and-tokens.md` — the token model and
  the threat statement this file inherits.
- `docs/knowledges/2026-08-28-host-plugin-loader.md` — the three-phase loader
  that `grantCapabilities` plugs into, and AD-2 there on absent capabilities.
- `docs/knowledges/2026-08-28-core-transport.md` — the policies AD-2 above
  declines to duplicate.
