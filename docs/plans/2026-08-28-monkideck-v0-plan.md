# Implementation Plan: MonkiDeck v0

**Date:** 2026-08-28
**Design doc:** `docs/plans/2026-08-28-monkideck-architecture-design.md`
**Scope:** Phase 0 only — the manual control panel plus the structural skeleton. Phases 1–3 (tray/hotkeys, automation rules, HID surface) are documented in the design doc and explicitly out of scope here.

## Overview

This plan delivers a Tauri v2 desktop app that discovers nothing, pairs manually, and controls Elgato and Hue lights from a React/Radix panel — built on a plugin architecture whose contract is deliberately shaped as though plugins were already remote. The sequencing is contract-first: the plugin API and a fake driver land before any real device code, so the UI can be built and tested against a conformant plugin with no hardware attached. Real drivers arrive in parallel afterwards, and the polling/rate-limiting coordinator is hardened last, once there is something real to throttle.

Ordering follows the design's subgoals: SG-1 contract → SG-2 Rust core → SG-3 device model → SG-4/SG-5 drivers (parallel) → SG-6 UI → SG-7 coordinator hardening.

**Parallelism:** Tasks 10 and 11 (Elgato, Hue) are independent of each other. Task 13 (panel UI) depends only on `plugin-fake`, not on either real driver, so it can proceed alongside 10/11.

**Added 2026-08-29:** task 12a (connection persistence) lands before 13, because the panel needs a list of connections to render and a restart that forgets them makes the app unusable. Task 12b is small and independent.

---

## Tasks

### 1. JS workspace scaffold

**Goal:** A pnpm workspace with a Vite + React 19 + Radix app that serves, type-checks, lints, and runs an empty Vitest suite.

**Files affected:**

- `package.json`, `pnpm-workspace.yaml`, `.gitignore`, `.npmrc`
- `tsconfig.base.json`
- `apps/desktop/` — `package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`, `src/main.tsx`, `src/App.tsx`
- `packages/ui/` — `package.json`, `src/index.ts`
- `eslint.config.js`, `vitest.config.ts`

**Acceptance criteria:**

- [ ] `pnpm install` completes with no private-registry dependencies (the repo `.npmrc` must pin public npm so it cannot inherit a private registry or auth token from a user-level `~/.npmrc`)
- [ ] `pnpm dev` serves `apps/desktop` and renders a placeholder using at least one Radix primitive
- [ ] `pnpm test` runs Vitest and exits 0 with zero tests
- [ ] `pnpm lint` and `tsc --noEmit` both pass
- [ ] No Turborepo — root scripts only

**Risk:** React 19 + Radix version compatibility. Pin and verify the Radix packages actually used have React 19 peer support before building anything on them; substitute a known-good version if not.

---

### 2. Cargo workspace, `core` stub, and Tauri shell

**Goal:** A Tauri v2 window loading the Vite app, with the Rust side already split into `core` (no Tauri dependency) and a thin `src-tauri` adapter.

**Files affected:**

- `Cargo.toml` (workspace, `members = ["core", "src-tauri"]`)
- `core/Cargo.toml`, `core/src/lib.rs`
- `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/src/main.rs`, `src-tauri/build.rs`
- `src-tauri/capabilities/default.json`

**Acceptance criteria:**

- [ ] `cargo tauri dev` opens a window rendering the Vite app
- [ ] `core/Cargo.toml` has **no `tauri` dependency** — verified by `cargo tree -p monkideck-core | grep -c tauri` returning 0
- [ ] `cargo test -p monkideck-core` runs (zero tests) without a Tauri harness
- [ ] `src-tauri` is left at its conventional name; nothing attempts to rename it
- [ ] `cargo tauri build` produces a Windows bundle

**Risk:** `tauri-cli` is not installed in this environment yet (`cargo tauri --version` fails as of 2026-08-28). Install as a dev dependency (`@tauri-apps/cli`) rather than globally, so the version is pinned in the repo.

---

### 3. `@monkideck/plugin-api` — the contract (SG-1)

**Goal:** A types-only package defining the entire plugin surface, with zero runtime dependencies and an enforced import boundary.

**Files affected:**

- `packages/plugin-api/package.json`, `tsconfig.json`
- `packages/plugin-api/src/index.ts`
- `packages/plugin-api/src/{manifest,context,driver,state,errors,config-schema}.ts`
- `eslint.config.js` (boundary rule)

**Contract contents:**

- `PluginManifest` — `id`, `apiVersion`, `contributes` **as a map** (`{ drivers: [...] }`), `capabilities` (`http.hosts[]`, `secrets`, `store`, and a reserved-but-unimplemented `mdns`)
- `PluginContext` — ~~the five transport calls only: `http.request`, `secrets.get/set`, `store.get/set`, `timer.schedule`, `log`~~
  **AMENDED during task 3 → four capability groups: `http`, `secrets`, `store`, `log`.** `timer.schedule` was dropped: polling, debounce, backoff and rate limiting are all host-owned, so the only plugin-side need for repetition is the Hue link-button wait, and that is better served by the host driving an `awaitAction` step against `ConnectOutcome: "pending"`. Removing the capability makes "no `setInterval` in plugins" structurally true rather than a rule to remember. See `docs/knowledges/2026-08-28-plugin-api-contract.md` AD-1.
- `DriverPlugin` — `activate(ctx)`, `deactivate()`, `configSchema`, `connect(config)`, `listDevices()`, `readState(ref)`, `applyState(ref, patch)`
- `LightState`, `DeviceDescriptor` with the three-field `supports` block
- The five error kinds: `TransportError`, `AuthError`, `DeviceError`, `CapabilityDenied`, `ContractError`
- `ConfigSchema` — declarative field descriptors the host renders (text, number, secret, and an `awaitAction` step for Hue's link-button wait)

**Acceptance criteria:**

- [ ] `packages/plugin-api/package.json` has an empty or absent `dependencies` field
- [ ] Runtime validation lives in `host`, **not** here — no zod/valibot in this package
- [ ] An ESLint `no-restricted-imports` boundary rule fails the build if `plugin-api` imports from `host`, `ui`, `apps/*`, or `@tauri-apps/*`
- [ ] A deliberately-added violating import makes `pnpm lint` fail (verify the rule actually fires, don't assume)
- [ ] Type-level tests confirm every boundary-crossing type is JSON-representable (no functions, classes, `Map`/`Set`, or `Date` in payloads)

---

### 4. `plugin-fake` — conformance driver and UI fixture

**Goal:** A fully conformant in-repo driver with no network dependency, usable both as the contract conformance test and as the fixture the UI is developed against.

**Files affected:**

- `packages/plugins/fake/manifest.json`, `package.json`, `src/index.ts`
- `packages/plugins/fake/src/__tests__/conformance.test.ts`

**Acceptance criteria:**

- [ ] Exposes three synthetic devices covering all `supports` permutations: brightness-only, brightness + CT, brightness + CT + colour
- [ ] Simulates latency, and can be told to fail on demand with each of the five error kinds
- [ ] Simulates a Hue-shaped topology (one connection → N devices) as well as a 1:1 device
- [ ] Conformance test drives the full driver lifecycle against a hand-built mock `PluginContext`
- [ ] Imports **only** `@monkideck/plugin-api`

---

### 5. Host plugin loader and registry (SG-1)

**Goal:** The host discovers manifests, validates them, checks API version, activates plugins, and isolates their failures.

**Files affected:**

- `packages/host/package.json`
- `packages/host/src/{loader,registry,manifest-schema,boundary}.ts`
- `packages/host/src/__tests__/{loader,boundary}.test.ts`

**Acceptance criteria:**

- [x] Manifests discovered via `import.meta.glob` and validated with zod (in `host`, per task 3) — discovery is isolated in `discovery.ts`, the one Vite-coupled file, so the loader can be tested against hostile input that `import.meta.glob` cannot produce
- [x] `apiVersion` semver-checked at load; an incompatible plugin is refused with a clear message and does not abort the load of others — _not_ a semver range: the contract's policy is "MAJOR equal, plugin MINOR ≤ host MINOR", which `^`/`~` cannot express
- [x] `activate(ctx)` receives a context scoped to that plugin's declared capabilities — ~~a plugin that declares no `secrets` gets a `secrets` façade that throws `CapabilityDenied`~~
      **AMENDED during task 5 → an undeclared capability is ABSENT from `ctx`, not a façade.** Three reasons, all found by building it: a façade makes the contract's `ctx.store?` optional unfalsifiable, so the degradation path `plugin-fake` already relies on becomes unreachable and untested; `capability-denied` is the wrong _kind_ for a plugin calling something it never declared, which is a bug in the plugin's own code and is already reported as `contract` with the plugin named; and it cannot survive the move to Workers, where the plugin side must be able to tell what it was granted. Absence also matches `mock-context.ts` from task 4, which was written to mirror the host — had the façade shipped, every `plugin-fake` test would have run against a context the host never produces. A plugin declaring a capability the host cannot back is refused at load instead. See `docs/knowledges/2026-08-28-host-plugin-loader.md` AD-2.
- [x] Every call into a plugin is wrapped: a throwing plugin yields `ContractError` and marks its connection `faulted` without taking down the host — four failure modes collapse into `ContractError` (throw, rejection, non-`Result` return, unserialisable payload); connection-level _recovery policy_ stays with the coordinator (task 14), which is the only component that knows when a call succeeded
- [x] ~~A dev-mode `structuredClone` round-trip assertion runs on all boundary payloads~~ and is compiled out of production builds
      **AMENDED during task 5 → the primary check is a JSON-representability walk; `structuredClone` runs after it as a secondary transferability check.** Measured, `structuredClone` clones `Date`, `Map`, `Set`, `Error`, `bigint`, `NaN` and class instances without complaint — it catches functions and nothing else, while v0's transport is JSON via serde_json. A `Map` returned from a driver would have passed the assertion and arrived as `{}`. The walk also reports the path (`result.value.devices[0].supports`) where `DataCloneError` reports nothing. Compiled-out verified by building with and without `NODE_ENV=development` and grepping: 100,782 → 98,880 bytes, all four dev-only marker strings absent from the production bundle.
- [x] Tests cover: valid load, bad manifest, version mismatch, plugin that throws on activate, plugin that returns non-serialisable data — 199 tests; every broken-plugin case is loaded alongside a known-good plugin and asserts the good one still loaded

---

### 6. Rust `core` transport (SG-2)

**Goal:** The five capability-gated transport calls, implemented and unit-tested in pure Rust with no Tauri involvement.

**Files affected:**

- `core/Cargo.toml` (add `reqwest`, `keyring`, `serde`, `serde_json`, `thiserror`, `tokio`)
- `core/src/acl.rs`
- `core/src/transport/{http,secrets,store,mod}.rs`
- `core/src/error.rs`
- `core/tests/{acl,http_policy,store}.rs`

**Acceptance criteria:**

- [x] `http_request` rejects any host not in the calling plugin's allowlist, returning `CapabilityDenied` — table-driven tests cover exact match, wildcard, port mismatch, scheme mismatch, IP-vs-hostname, and attempted bypass via redirect. **50 rows.** Extended beyond the listed cases with an IPv4-spelling section, after the table caught a wrong expectation of mine: `http://192.168.1/` parses to `192.168.0.1`, and `3232235781`, `0xc0.0xa8.0x01.0x05`, `0300.0250.1.5` all parse to `192.168.1.5`. Matching the **parsed, canonical** host makes that whole bypass class a non-issue in both directions; a matcher doing its own string surgery would not.
- [x] Redirects are **not** followed across a host boundary the allowlist would have rejected — strengthened to **never followed at all**. A `Policy::custom` re-checking the ACL cannot work: the closure lives on the `ClientBuilder` and cannot see which plugin is calling, so clients would have to be per-plugin. With `Policy::none()` a 302 is returned to the driver and a bypass is unrepresentable rather than merely checked for. Proven by a second loopback server asserting zero hits.
- [x] TLS policy is selectable per request from the caller's perspective (see risk below), and the relaxed policy is reachable only by a plugin that declared it — implemented as two clients keyed by policy, per the risk note. **Verified end to end** against `self-signed.badssl.com`: strict rejects, declared-relaxed accepts. Those two tests are `#[ignore]`d (they need the internet); run with `cargo test -p monkideck-core --test http_policy -- --ignored tls`.
- [x] `secrets` reads/writes via `keyring` under a per-plugin namespace; one plugin cannot read another's secret — behind a `SecretStore` trait so the namespacing is tested without writing to the developer's real Credential Manager. One `#[ignore]`d test exercises the real keychain.
- [x] `store` persists namespaced JSON per plugin; namespace traversal (`../`) is rejected — and made **structurally impossible**: one file per plugin, keys are JSON object keys, so a key never becomes a path component. Only `plugin_id` becomes a filename, and its alphabet cannot spell `..`. Asserted by inspecting the directory tree, not just the validator's answer.
- [x] Timeouts are enforced and surface as `TransportError` — default 5s, ceiling 30s, retryable, message names the budget.
- [x] `cargo test -p monkideck-core` passes with no Tauri harness — **74 tests** (36 unit + 8 ACL + 13 HTTP + 17 store), 3 ignored by design. `cargo tree -p monkideck-core | grep tauri` prints nothing. Clippy clean.

**Added beyond the criteria**, each because it was cheap and closed something real:

- A pattern **without a port matches only the scheme's default port**, so `192.168.*.*` cannot reach SSH on 22, SMB on 445, or a router panel on 8080. Costs the launch devices nothing (both need an explicit port anyway) and closes a lateral-movement path that a manifest line reading "talk to my light" would otherwise open.
- Methods are an allowlist (`CONNECT` would make the transport a tunnel; `TRACE` is a reflection primitive).
- A plugin may not set `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade` or the proxy headers — `Host` is the important one, being host confusion the ACL cannot see.
- Response bodies are capped at 4 MiB **while streaming**, so a hostile device on the LAN cannot exhaust memory with an endless answer.
- URLs carrying userinfo are refused; `system-proxy` is compiled out and `.no_proxy()` set, because a LAN request must never be proxied.
- Store writes are atomic (temp file + rename), and a corrupt file is reported rather than silently reset.

**Risk:** `reqwest` sets `danger_accept_invalid_certs` on the `ClientBuilder`, **not per request** — so a literal per-request TLS policy is not possible. Implement as a small pool of `Client`s keyed by policy (strict / accept-invalid), built once and reused. This is a correction to §5 of the design doc; update that section when implementing.

**Risk:** Windows Credential Manager caps credential blobs at ~2560 bytes. Ample for a Hue app key, but the `secrets` API should fail loudly rather than truncate if a plugin exceeds it.

---

### 7. `src-tauri` adapter and ACL wiring

**Goal:** Thin `#[tauri::command]` wrappers mapping IPC onto `core`, with Tauri capability files granting only what is needed.

**Files affected:**

- `src-tauri/src/main.rs`, `src-tauri/src/commands.rs`
- `src-tauri/capabilities/default.json`
- `src-tauri/Cargo.toml`

**Acceptance criteria:**

- [x] `src-tauri/src/` stays under roughly 150 lines total — it contains no logic beyond argument mapping and error conversion. **134 code lines** across three files (208 including doc comments). `commands.rs` contains zero `if`/`match`/`for`/`while`; the only branch in the crate is one `cfg!(debug_assertions)` around the log plugin.
- [x] All five `core` transport calls are reachable over IPC — 13 commands. Note the surface is **three** transports plus the capability table, not five calls: `log` needs no privilege and stayed in the host (task 3's amendment), and `secrets`/`store` are three calls each.
- [x] The five error kinds serialise across IPC preserving kind and message, and round-trip into the TS taxonomy — via a **committed fixture asserted from both sides**, `core/tests/fixtures/error-taxonomy.json`. Rust asserts `CoreError` serialises to exactly those objects; TypeScript asserts each parses into a valid `PluginError` and that the fixture's kinds are exactly the `PluginErrorKind` union, proven at compile time in both directions. Verified the compile-time half fires by adding a sixth kind to the contract and watching `tsc` fail.
- [x] Tauri's own ACL grants only the commands the app uses; the default allow-all posture is narrowed — `core:default` bundles nine permission sets; narrowed to five, dropping `image`, `resources`, `menu` and `tray`. Confirmed live by reading the generated `src-tauri/gen/schemas/capabilities.json`, not just the source file.
- [x] The plugin ID is supplied by the **host**, never accepted from plugin-controlled input, so a plugin cannot impersonate another plugin's allowlist — **strengthened: no IPC command accepts a plugin id at all.** See the risk note below.

**Added beyond the criteria**, because the criterion above is not achievable as written with a plugin-supplied string:

- **Opaque capability tokens.** `acl_grant` mints 32 bytes of OS randomness; core keeps the token → plugin-id map; every transport command takes a token. A plugin cannot name another plugin because there is no argument to name one with — it would have to extract a private variable from another module's closure rather than type a string.
- **A sealed capability table.** `acl_grant` stops working after `acl_seal`. On its own that is worthless, because a plugin could grant itself a wildcard during the open window — so the host loader was restructured into **three phases**: validate every manifest (data only), grant and seal, then import and activate. **No plugin code has ever run while the table was open**, and there is an ordering test asserting exactly that rather than merely that the hook was called.
- **Capabilities are revoked when a plugin is refused after granting**, since a plugin can still fail in phase 3 for a reason only its code reveals. A live token for a plugin that never loaded is a grant with no owner.
- **A Content Security Policy** replaces `csp: null`. This matters more than it looks: CLAUDE.md invariant 2 forbids plugins from calling `fetch`, and until now that was enforced only by an ESLint rule. `connect-src 'self' ipc: http://ipc.localhost` makes it a platform guarantee, closing the "plugin bypasses the transport entirely" hole for real. **Verified 2026-08-29** by `pnpm tauri dev`: the panel renders and the console carries no CSP violations, and no Tauri permission errors from the narrowed ACL either. `csp` and `devCsp` differ by exactly one token (the Vite HMR websocket, which a bundle has no use for), so the shipping policy is a strict subset of the one exercised. Only the production bundle's different `'self'` origin remains — see `docs/manual-smoke.md`.

**Risk:** The plugin identity passed over IPC is the entire basis of the ACL. If it can be spoofed from the webview the capability model is decorative. In v0 (same-context plugins) this is enforced by the host wrapper only — record this limitation explicitly and revisit when the runtime loader arrives.

> **ADDRESSED, PARTLY, 2026-08-28 (task 7).** The identity is no longer a string the caller types: it is an unguessable token core mints and maps. Combined with sealing before any plugin code runs, forging an identity is no longer possible by argument.
>
> **What remains open, stated plainly:** plugins still share the webview realm, so a determined plugin may be able to reach the host's internals by other means, and it necessarily holds its _own_ token. The capability model is therefore strong defence in depth against **bugs** and imperfect defence against **malice**. Real isolation arrives with the runtime loader (phase 1), when a plugin lives in a Worker and receives only a message port. Reasoning and the full threat statement in `docs/knowledges/2026-08-28-ipc-adapter-and-tokens.md` AD-1.

---

### 8. TS transport adapter and mock transport

**Goal:** The `PluginContext` implementation that bridges to Tauri IPC, plus an in-memory mock used by every driver test.

**Files affected:**

- `packages/host/src/transport/{tauri-transport,mock-transport,errors,index}.ts`
- `packages/host/src/transport/__tests__/{mock-transport,tauri-transport,errors,command-contract}.test.ts`
- `packages/host/src/index.ts`, `packages/host/package.json`, `packages/host/src/__tests__/imports.test.ts`
- `eslint.config.js`, `apps/desktop/src/App.tsx` (stale comment)

**Acceptance criteria:**

- [x] `tauri-transport` is the **only** file in the repo importing `@tauri-apps/api` outside `apps/desktop` — enforced twice. ESLint restricts `@tauri-apps/*` for `packages/host/**` with a second block scoped to that exact path (not a glob, so a filename cannot mint a new exception), and `imports.test.ts` walks every `.ts`/`.tsx` under `apps/` and `packages/` outside `apps/desktop` and asserts the set of importers is exactly `[tauri-transport.ts]`. Verified both fire by injecting a real `@tauri-apps/api/core` import into `registry.ts`; ESLint errored and three structural tests failed. Also verified the exception did not switch the _other_ host restrictions off for that file, by injecting `@monkideck/ui` into the adapter and watching ESLint error.
- [x] `mock-transport` replays recorded HTTP fixtures keyed by method + URL, and can inject each of the five error kinds — keys are `METHOD` plus the WHATWG-canonicalised URL, matched in both directions; several fixtures under one key script a sequence with the last repeating. All five kinds are injectable and asserted to arrive with the kind intact through the **real** `createPluginContext`.
- [x] Swapping transports requires no change to any driver — asserted rather than claimed: one `readBrightness(ctx)` function, written as a driver would be, runs against both transports and returns the same value on the happy path and the same error kind on the failure path.
- [x] IPC errors are mapped into the TS error taxonomy with kind preserved — a real `CoreError` passes through untouched, asserted by deep equality against every case in `core/tests/fixtures/error-taxonomy.json`, so this cannot drift from what Rust actually sends. Everything unrecognised becomes `contract` with `retryable: false`.

**Added beyond the criteria:**

- **`errors.ts` as its own file**, so the mapping is testable with no Tauri involvement at all, and so `tauri-transport.ts` stays thin enough to read in one sitting.
- **`command-contract.test.ts`**, which reads `src-tauri/src/commands.rs` and the adapter and asserts every command name and argument matches. Nothing type-checks a `invoke("secret_set", { token, key, value })` string pair against a Rust signature, and nothing ever will — the two conventions it encodes (`RenamePolicy::Keep` for names, `ArgumentCase::Camel` for arguments) were read out of the installed `tauri-macros` source rather than assumed. It earned its keep immediately: it caught that `store_entries` had shipped in task 7 with no TypeScript caller, and then caught a nested-generic hole in its own parser.
- **`storeEntries(pluginId)` on both transports**, wiring the previously unreachable `store_entries` command. Host-facing and deliberately _not_ on `StoreCapability`: a plugin already knows its own keys.
- **An injectable `invoke`**, so the whole adapter — grant, seal, rollback, token routing — is tested without a running desktop app. Same seam as `Runtime::with_secret_store` in Rust.
- **Rollback and unconditional sealing on a failed grant.** If any `acl_grant` fails, every token already minted is revoked and the table is sealed anyway before the error propagates. Sealing on the _success_ path is fatal if it fails, not best-effort: an open table with plugin code about to run is the one state that must never be reached.

**Deliberately not done:** the mock does **not** reimplement core's host allowlist, timeout ceiling, body cap or forbidden-header list. A second copy of a policy is a second chance to disagree with the first, and a test asserting a rule through a copy of that rule proves nothing about the code that ships. The consequence is real and documented at the top of `mock-transport.ts`: a driver that sets a forbidden header passes its tests and is refused in production. Injecting a `capability-denied` fixture is how those paths get tested.

**Also open:** there is no `log` command in core, so `ctx.log` reaches the webview console and stops there. Fine for v0; phase 1's support bundle will need a real sink, which needs an on-disk retention decision v0 has no reason to make.

All 16 mutations against the new suites were caught, including one — "URLs are matched raw" — that initially **survived** and revealed the canonicalisation table only ever exercised the fixture side, never the request side.

---

### 9. Thin device model and state machine (SG-3)

**Goal:** The normalised device/state representation, unit conversions, and the optimistic-apply state machine in Zustand.

**Files affected:**

- `packages/host/src/model/{device,normalise,units}.ts`
- `packages/host/src/store/useDevices.ts`
- `packages/host/src/model/__tests__/{units,normalise,reconcile}.test.ts`
- `packages/host/src/store/__tests__/useDevices.test.tsx`
- `packages/host/src/index.ts`, `packages/host/package.json`, `packages/host/src/__tests__/imports.test.ts`

**Acceptance criteria:**

- [x] `LightState` uses `brightness` in `0..1` and absolute `kelvin`; drivers own conversion from mired/mirek — the contract already said so (task 3); what task 9 adds is enforcement. A driver cannot import `units.ts` anyway, because plugins may only import `@monkideck/plugin-api`, which exports exactly one runtime value on purpose.
- [x] Mired↔Kelvin conversion is round-trip tested at both devices' range boundaries with documented tolerance — tested **exhaustively** over 143–500 mired and 2000–6993 K rather than at the four boundary values, because a conversion correct at the endpoints and wrong in between is a plausible bug. `mired → K → mired` is **lossless**; `K → mired → K` is bounded by `kelvinStepAt(K)/2 + 0.5`, derived rather than picked. A second test asserts the worst observed error is between 10 K and 30 K, so the tolerance cannot silently become vacuous.
- [x] Out-of-range values are clamped to the device's advertised range, not rejected — and the split is explicit: **unusable is an error, impossible is an adjustment**. A non-boolean `on` faults the device; brightness 1.4, 9000 K on a 6993 K light, or a colour on a Key Light are clamped or dropped, with a human-readable note kept on the device so the UI can surface it without faulting anything.
- [x] State machine covers idle → pending → confirmed, pending → reconciled-different, pending → faulted — plus `unknown`, `offline` (transport only, because that is the one kind worth retrying) and `abandonPending` for a write that will never settle.
- [x] A poll landing mid-flight does not clobber a newer optimistic value — via a monotonic `revision` bumped by local intent only. **Two distinct races, two distinct defences**, each with its own test: a read issued _before_ the user acted is caught by the revision mismatch; a read issued _after_ but returning before the write settles carries the current revision and is caught by `pendingRevision`. Mutation testing removed each check separately and both were caught.
- [x] Zustand store uses Immer; selectors are granular enough that one device updating does not re-render the whole list — asserted twice, because reference identity is necessary but not sufficient: the vanilla half proves siblings and `order` stay reference-identical, and a React half **counts renders** and shows one device updating re-renders exactly one card.

**Added beyond the criteria:**

- **`sameKelvin` / `sameBrightness` / `sameHue`**, and the reason the file exists at all. Devices quantise: ask an Elgato for 7000 K and it answers 6993 K, because mired 143 is the nearest thing it has. With `===`, `reconciled-different` fires on **every** write forever and `confirmed` is unreachable. The tolerance is expressed in the device's own integer unit — one mired step, one percent, one degree — so there is no epsilon to pick and none to get wrong at one end of the range.
- **`miredRangeToKelvin`**, a one-line function with its own test because the bounds **swap**: the smallest mired is the largest Kelvin. Writing it inline gets it wrong in a way that produces a backwards slider and a clamp that rejects every valid value.
- **`normalise.test.ts`**, beyond the two test files the plan names. It pins the fault-or-adjust boundary directly, which is where untrusted plugin data is decided on.
- **A store factory** (`createDevicesStore()`) alongside the singleton, so tests get isolation without a reset hook.

**Deviation, with reason:** the plan says "Zustand store uses Immer", and it does — but **not via `zustand/middleware/immer`**. The middleware's type must compute `Draft<DevicesStore>`, which recurses through `PluginError.detail` into `JsonObject`, a deliberately recursive contract type. Stacked on zustand's mutator generics that exceeds TypeScript's instantiation depth (`TS2589`). Calling `produce` directly stays well under the limit — verified by probe — and loses nothing, since structural sharing and auto-freeze are `produce`'s doing. The alternative was casting the store type to `any`, trading type safety for syntax sugar in the one file that mediates every device update.

All 28 mutations against the new suites were caught, three only after the tests they exposed were fixed — including one that revealed a **real bug**: `clampKelvin` rounds as well as clamps, so a driver reporting `1e6/143 = 6993.006993` was told its value had been "clamped", once per poll, forever.

---

### 10. Elgato driver (SG-4)

**Goal:** A working Elgato driver: manual IP entry, no auth, poll-only.

**Files affected:**

- `packages/plugins/elgato/manifest.json`, `package.json`, `tsconfig.json`, `src/index.ts`
- `packages/plugins/elgato/src/{api,normalise,variants}.ts`
- `packages/plugins/elgato/src/__tests__/{driver,variants,normalise,no-ambient-io,hardware}.test.ts` + `fixtures/`
- `scripts/probe-elgato.mjs` — LAN sweep and raw capture, the tool task 15 needs
- `packages/host/src/__tests__/loader.test.ts` (a second bundled plugin now exists)

**Acceptance criteria:**

- [x] `configSchema` declares a single IP/host text field with validation — **IPv4 only**, deliberately. A `.local` name needs mDNS, which is reserved-but-unimplemented in v0, and accepting host names would mean widening the manifest allowlist past `*.*.*.*:9123`. The field's `pattern` is `IPV4.source` from the same regex `connect` tests against, so the form cannot start accepting something the driver will refuse.
- [x] Reads `/elgato/accessory-info` to derive display name and product variant — `displayName` for the device name, `productName` for the variant, each with a fallback chain that ends at "Elgato light" rather than at `undefined`.
- [x] `supports` is derived from the variant — and then **corrected by evidence**. The product-name table is a first guess; the light payload gets the final word, because a device reporting `hue`/`saturation` has a colour channel whatever it calls itself. Recomputed at every `listDevices`, so a Light Strip switched to temperature mode gains its `ct` range.
- [x] GET/PUT `/elgato/lights` round-trips on/off, brightness, colour temperature — and hue/saturation for a Light Strip.
- [x] Unreachable device produces `TransportError`, not an unhandled rejection — the host's error passes straight through rather than being re-wrapped, so the kind the coordinator backs off on survives. A separate test drives all five methods with **no fixtures at all** and asserts every one resolves rather than rejects.
- [x] Tests run entirely against recorded fixtures — no network, no hardware. 132 tests through `createMockTransport`, so the driver runs against the **real** `createPluginContext`.
- [x] Imports only `@monkideck/plugin-api`; contains no `fetch` and no `setInterval` — and only _type_ imports from the contract, so nothing depends at runtime on which copy of it is loaded.

**Added beyond the criteria:**

- **`no-ambient-io.test.ts`**, which reads the sources for twelve ambient capabilities. ESLint's `no-restricted-globals` matches **bare identifiers only**; verified by injecting `globalThis.fetch(url)` into `api.ts` and watching ESLint report **zero** while the structural test failed. That is not a contrived spelling — `globalThis.` is how you write it in code meant to run in more than one environment, so it is the form most likely to arrive by accident.
- **Read–modify–write on apply**, sending the whole light array. The device's PUT semantics for a _partial_ light object are undocumented and there was no hardware to establish them, so nothing depends on them. Costs one extra GET per apply; revisit in task 15.
- **Every non-2xx and every unparseable body is `device`, never `contract`** — `contract` blames a plugin, and a device sending nonsense is not the plugin's fault.
- **A 2 s request timeout**, against the host's 5 s default: a LAN light either answers in milliseconds or is not there, and a 5 s wait holds a poll slot for an unplugged device.

**Risk:** Variant detection depends on `accessory-info` field shapes that differ across Elgato products and firmware. Record fixtures from the actual hardware available rather than trusting documentation, and treat unknown variants as brightness + CT only.

> **ADDRESSED for the Key Light Air, 2026-08-29.** Both halves.
>
> The second half is load-bearing and stays: an unrecognised product gets brightness + CT only, and `variants.ts` prefers evidence from the light payload over the name, so hardware nobody has seen is handled by construction rather than by a table entry.
>
> The first half was then done for real. A Key Light Air (firmware 1.0.3) was found on the LAN with `scripts/probe-elgato.mjs` and the driver was run against it through `hardware.test.ts` — connect, read, apply on/brightness/temperature, restore. **It works**, and three things came out of it:
>
> - The documented field names are right for everything the driver reads, and the mired range holds.
> - `accessory-info` also carries `hardwareRevision`, `macAddress` and a **`wifi-info` block containing the network's SSID**, none of which documentation mentioned. The fixture now carries them redacted, so "the driver ignores what it does not use" is a tested property; the scrubbing rules and CLAUDE.md now name the SSID explicitly, because that one is a genuine privacy leak nobody would think to look for.
> - Asked for 3000 K the device answered **3003 K** — mired 333 being the nearest it has. That is the quantisation task 9's `sameKelvin` was designed around, now confirmed by hardware rather than argued from a datasheet.
>
> **Still outstanding:** no Light Strip, Key Light Mini or plain Key Light was available, so `light-strip.lights.json` remains a guess and the other two variants are assumed identical to the Air. Whether a _partial_ PUT merges is also still unknown, which is why `applyState` does read–modify–write. All three are in `docs/manual-smoke.md`.

All 19 mutations against the new suites were caught on the first run.

---

### 11. Hue driver (SG-5)

**Goal:** A working Hue driver: link-button pairing, keychain-stored app key, CLIP v2, one bridge → N lights.

**Files affected:**

- `packages/plugins/hue/manifest.json`, `package.json`, `src/index.ts`
- `packages/plugins/hue/src/{pairing,clip-v2,normalise,color}.ts`
- `packages/plugins/hue/src/__tests__/` + `fixtures/`

**Acceptance criteria:**

- [ ] `configSchema` declares bridge IP entry followed by an `awaitAction` step for the link-button press, with a bounded polling window and a clear timeout message
- [ ] On success the app key is written via `ctx.secrets`, never via `ctx.store`
- [ ] The bridge ID is recorded at pairing and verified on every reconnect; a mismatch produces `AuthError`, not a silent connect
- [ ] `manifest.json` declares the relaxed TLS policy explicitly; it is scoped to Hue's hosts only
- [ ] One bridge connection yields N `DeviceDescriptor`s
- [ ] Colour is converted from CIE xy inside the driver, which owns its gamut; the host never sees xy
- [ ] A revoked or invalid app key produces `AuthError` and the UI prompts re-pairing
- [ ] Tests run against recorded fixtures, including a pairing-in-progress `link button not pressed` response

**Risk:** Pairing needs a physical button press and cannot be fully automated. Cover the state machine with fixtures; the real pairing path is verified once by hand in task 15.

> **HANDLED AS PLANNED, 2026-08-29.** The state machine is covered by fixtures including the `link button not pressed` (error 101) response, a refusal that must _stop_ the poll loop (error 7), and a success. The exchange itself is untested and stays on task 15.
>
> Task 10 got hardware and this one did not, so **every** Hue fixture is written from documentation. The seven claims that only a bridge can settle are in `docs/manual-smoke.md`, ordered by how much they would hurt. The first matters most: **does a CLIP v2 PUT merge or replace?** The driver does not read before writing on the strength of the documented answer; if it replaces, `applyState({ on: true })` wipes the brightness and the fix is Elgato's read–modify–write.

**Risk:** Accepting an invalid certificate is only safe because the bridge ID is checked. If bridge-ID verification is deferred or skipped, this driver is trivially MITM-able on a hostile LAN — the two must ship together, not sequentially.

> **SHIPPED TOGETHER — but this note overstated what the check buys, and the correction matters more than the note.** See §4 of `docs/knowledges/2026-08-29-hue-driver.md`; CLAUDE.md carried the same overstatement and has been fixed.
>
> The check defends against reaching the **wrong device** — DHCP hands the bridge's old address to a printer, and without it a Hue application key goes to whatever picked up the lease. That is real, likely, and now prevented by **ordering**: the unauthenticated `/api/config` probe runs first and a mismatch stops the connection before the credential exists in the function.
>
> It does **not** defend against someone in the path. A bridge ID is not a secret; an impostor can read it off the network and claim it at both endpoints. What would defeat that is pinning the bridge's certificate, whose CN is the bridge ID — and the transport offers only `strict` or `accept-invalid-cert`, nothing in between. **Follow-up: a `pin` TLS policy carrying a fingerprint**, which is a `core/src/acl.rs` change, not a driver one. v0's threat model is a home LAN.

All 57 mutations against the new suites are caught. Eight survived the first pass: four were real test gaps, three were invalid mutations of mine, and one — an explicit `Math.max(channel, 0)` in `color.ts` — turned out to be **dead code**, since `rgbToHsv` already clamps. It was deleted rather than tested around.

---

### 12. Host-rendered config forms

**Goal:** A Radix renderer for plugin-declared `ConfigSchema`, covering both trivial IP entry and Hue's multi-step pairing wait.

**Files affected:**

- `packages/ui/src/config-form/` — `ConfigForm.tsx`, `fields/`, `AwaitActionStep.tsx`
- `packages/ui/src/config-form/__tests__/ConfigForm.test.tsx`

**Acceptance criteria:**

- [ ] Renders text, number, and secret fields plus the `awaitAction` step from schema alone
- [ ] No plugin-supplied HTML or CSS is ever rendered — verified by there being no `dangerouslySetInnerHTML` in the package
- [ ] Secret fields are masked and never written to the JSON store or logged
- [ ] Validation errors and step-level errors both surface inline
- [ ] The renderer never references a `pluginId`
- [ ] Driven in tests by `plugin-fake`'s schema and by Hue's schema shape

> **DONE, 2026-08-29.** All six criteria met; see `docs/knowledges/2026-08-29-host-rendered-config-forms.md`.
>
> Three notes worth carrying forward:
>
> - **The renderer is controlled on `stepIndex`.** Task 14 owns the connect/poll loop, because whoever drives it owns rate limiting. `clampAwaitTimings` is exported from `packages/ui` so the coordinator uses the _same_ numbers the progress bar displays.
> - **No shipped plugin declares a `secret` field.** Hue's application key is issued by pairing rather than typed, and Elgato has no credential. So that field kind is untested by any real plugin and is the most likely part of the contract to be wrong when something needs it.
> - **The form's validation is a courtesy; the driver's is the gate.** A plugin-supplied `pattern` is untrusted input — it may not compile (fails open) and may backtrack catastrophically (bounded by a 512-character input cap, not sandboxed). A worker with a deadline is the answer when plugins load at runtime.
>
> All 39 mutations caught. One survivor was real — nothing observed the `awaitAction` clamp, because both shipped schemas declare in-range timings.
>
> Also fixed a repo-wide test bug this turned up: RTL's auto-cleanup never registered because `vitest.config.ts` sets `globals: false`, so every `render` in a file accumulated in one document. Present since the scaffold, unnoticed because the only component test had two non-colliding queries.

---

### 12a. Connection persistence — **added 2026-08-29, lands before 13**

> **Numbered 12a rather than inserted as 13.** Every logbook entry cites plan
> tasks by number ("v0 plan task 10 (SG-4)"), as does CLAUDE.md. Renumbering
> 13–16 would silently invalidate all of those references to save a letter.

**Goal:** The connections a user registers survive a restart, so nobody re-pairs
a Hue bridge every time the app launches.

**Why this is not already covered.** `ConfigSchema` gives each plugin its own
registration flow (task 3), the host renders it (task 12), and Hue verifies its
bridge at pairing (task 11). But `ConfigForm` hands `{values, secrets}` to a
caller that does not exist yet, and nothing stores the result. Task 15 lists
_"app restart restoring connections"_ as a manual smoke check — a check for a
feature no task builds. This is that task.

**Files affected:**

- `core/src/transport/store.rs` — a host namespace beside the per-plugin files
- `core/src/runtime.rs`, `src-tauri/src/commands.rs` — the host store over IPC
- `packages/host/src/connections/{schema,store,index}.ts`
- `packages/host/src/transport/{tauri-transport,mock-transport}.ts`
- `packages/host/src/connections/__tests__/`

**Acceptance criteria:**

- [ ] A registered connection persists to disk and is restored on launch without any user action
- [ ] A record is `{ id, pluginId, driverId, label, config }` and **carries no transport-specific field** — no `host`, no `ip`, no `address`. The config is whatever the plugin's own schema collected, opaque to the host, so a Bluetooth or USB connection fits in v1 with no schema change
- [ ] A record **never contains a secret** — `splitValues` already returns `values` and `secrets` separately, so this is inherited rather than re-implemented; asserted anyway, because it is the property that matters most
- [ ] The record's `id` is host-minted and stable; the driver's `connectionId` is a **runtime** value discovered at connect and never persisted as the identity — a Hue bridge that changes address must not read as a new connection
- [ ] Host state lives outside the plugin namespace by construction — plugin files are `{root}/plugins/{id}.json` and plugin ids are `[a-z0-9-]`, so a sibling path cannot collide and needs no reserved-name list
- [ ] Reads are validated with zod, as manifests are: a stored record written by an older plugin version is surfaced, never silently dropped
- [ ] Restoring calls `driver.connect(config)` per record, so **verification runs on every launch, not only at registration** — Hue re-reads its bridge ID and refuses an address that now answers as a different bridge
- [ ] A restore that comes back `pending` or `auth` surfaces the re-pair path rather than looping
- [ ] Forgetting a connection removes the record; whether it also clears the plugin's own state and keychain entry is the plugin's business, not the host's

> **DONE, 2026-08-29.** All nine criteria met; see `docs/knowledges/2026-08-29-connection-persistence.md`.
>
> Three things worth carrying into task 13 and 14:
>
> - **Host state is `{root}/host.json`, a sibling of `plugins/`, guarded by the host's own capability token.** Not a reserved plugin id — the plugin path joins `plugins` first, so collision is impossible rather than forbidden. The token exists because a plugin could otherwise call `host_store_set` over IPC after sealing.
> - **Restore is sequential and deliberately unthrottled here.** Task 14 should take this work rather than let it keep looping; a second rate limiter would have to be reconciled with the real one.
> - **`needsReRegistration` names the trap:** a restore that returns `Ok(pending)` did _not_ restore. Task 13's re-pair affordance keys on that plus `Err(auth)`, and deliberately not on `transport` — offering "re-pair" for an unplugged light sends the user to do something that cannot help.
>
> 26 mutations, all caught. One survivor was a real gap (a record with no `id` was accepted, and two such records would then be reported as _duplicates_, hiding the cause); one was an invalid mutation of mine that did not actually parallelise what it claimed to.

**Risk:** The stored file outlives the code that wrote it. Version the record
shape from the first commit — a v0 file with no version field is the thing that
makes the first migration guesswork.

**Risk:** Restoring N connections at launch fires N `connect` calls at once. Hue
tolerates roughly ten commands per second; task 14 owns that throttle, so until
it lands, restore must be sequential rather than `Promise.all`.

---

### 12b. Reserve the Bluetooth capability slot — **small, additive**

**Goal:** Make v1's Bluetooth support additive rather than a contract break.

**Decision, 2026-08-29:** v0 supports **network APIs only**. Bluetooth and USB
HID devices — the Logitech Litra family is the motivating case — are **v1**. But
the contract should reserve the slot now, exactly as `mdns` already is: declared
in `PluginCapabilities`, documented as unimplemented, and **rejected by the
manifest validator** rather than silently granted. A capability that appears to
work but does not is the failure mode the contract calls out by name.

**Files affected:**

- `packages/plugin-api/src/manifest.ts`, `packages/host/src/manifest-schema.ts`
- `packages/host/src/__tests__/manifest-schema.test.ts`

**Acceptance criteria:**

- [ ] A `bluetooth` capability exists in the type, documented as reserved and unimplemented in v0
- [ ] A manifest declaring it is **refused with a clear message**, not loaded with the capability absent
- [ ] Every capability field stays optional, so this is a MINOR bump and no existing plugin changes

> **DONE, 2026-08-30.** All three criteria met; see
> `docs/knowledges/2026-08-30-reserved-bluetooth-capability.md`.
>
> Two deviations from the criteria as written, both deliberate:
>
> - **The slot reserves the name, not the shape** — `bluetooth?: JsonValue`. v1
>   task 1 has not yet established whether these devices speak BT Classic HID,
>   BLE GATT, or USB HID, and those want different grants (vendor/product id vs
>   GATT service UUIDs). A slot that is always refused can be given any shape
>   later, so guessing buys nothing and reads as a decision that was not made.
>   The constraint that _is_ settled — "every device on this machine" must be
>   inexpressible — is recorded in the doc comment for whoever lands v1 task 3.
> - **No version bump.** The third criterion says "so this is a MINOR bump";
>   the contract stays at `0.1`. A capability that cannot be granted is nothing
>   for a plugin to rely on, and v1 task 4 already claims the `0.2` bump as its
>   own acceptance criterion. What the criterion was protecting — every field
>   optional, no existing plugin touched — holds.
>
> Also fixed here: the refusal now tests **presence, not truthiness**, for both
> reserved names. `"bluetooth": false` is writable JSON and would otherwise have
> parsed, read as "not declared", and loaded the plugin with the capability
> silently absent — the exact failure the reservation exists to prevent.
>
> 10 mutations, one documented survivor: `toManifest` leaking a reserved field
> is unobservable, because the policy check refuses before the whitelist runs.

**Note:** the Litra Beam LX supports both USB-C and Bluetooth, but neither is a
network transport — it pairs to _this computer_ rather than serving an API. So it
needs a real transport in `monkideck-core`, not just a manifest slot. That is
`docs/plans/2026-08-29-monkideck-v1-plan.md`; this task only makes sure it does
not require a MAJOR version.

The v1 plan keeps the plugin architecture unchanged: a Litra driver is a plugin
exactly like `elgato` and `hue`. What v1 adds is a transport beneath it.

---

### 13. Control panel UI (SG-6)

**Goal:** The v0 panel: device list, per-device controls gated by `supports`, and honest error/offline states.

**Files affected:**

- `apps/desktop/src/App.tsx`, `src/routes/`
- `packages/ui/src/device-card/`, `src/controls/{Toggle,BrightnessSlider,TemperatureSlider,ColorPicker}.tsx`
- `packages/ui/src/{EmptyState,ErrorBanner,theme}.tsx`

**Acceptance criteria:**

- [ ] Device list renders from the host store; adding a connection uses task 12's form
- [ ] Colour picker renders only when `supports.color` is true; CT slider bounded by `supports.ct` min/max
- [ ] **No file under `packages/ui` or `apps/desktop` contains a `pluginId` string literal** — grep-verifiable
- [ ] `pending`, `offline`, and `faulted` states are visually distinct and show the underlying message for `DeviceError`
- [ ] `AuthError` on a device offers a re-pair action
- [ ] Light and dark themes both render correctly
- [ ] Built and demoed against `plugin-fake` with no hardware present

> **DONE, 2026-08-30.** All seven criteria met; see
> `docs/knowledges/2026-08-30-control-panel.md`. `ScaffoldCheck` is deleted, as
> its own doc comment said this task would.
>
> Four things to carry into task 14:
>
> - **The coordinator's first two customers already exist and are marked.**
>   `restoreAll` loops sequentially and `DeviceRow` fires one read per device on
>   first sight. Both say in their comments that task 14 should take the work
>   rather than let them keep looping; neither invented a throttle, so there is
>   nothing to reconcile.
> - **Sliders commit, they do not stream.** `onValueCommit` sends and
>   `onValueChange` only moves a local draft, because there is no rate limiter
>   yet. Once there is one, live-follow dragging becomes possible and is a real
>   improvement — the throttle just has to be the coordinator's.
> - **`launch()` is memoised at module level** because `grantCapabilities` seals
>   the ACL table and StrictMode runs mount effects twice. Anything task 14 adds
>   to startup belongs inside that promise, not beside it.
> - **`pending` and `offline` stay controllable.** The revision counter is what
>   stops a late reply overwriting a newer intent, so the coordinator must keep
>   carrying revisions through — the view is relying on it rather than locking.
>
> Two deviations worth naming. The plan listed
> `packages/ui/src/{EmptyState,ErrorBanner,theme}.tsx` as flat files; they are
> directories (`feedback/`, `theme/`), matching `config-form/`, and the theme is
> a stylesheet plus a preference module rather than a component. And there is no
> `src/routes/` — two screens and nothing addressable did not earn a router.
>
> 26 mutations. Three real gaps closed (the driver was never checked against the
> _normalised_ patch; a failed save read as success; the colour picker's own
> commit path could have sent `v: 1`). One survivor is unreachable and now says
> so in the code: `pending` cannot publish devices because `ConnectOutcome` gives
> it no connection id to publish under — the type holds that line, not the check.
>
> **Live IPC is now unblocked and still unrun.** `session.ts` calls
> `createTauriTransport()` under Tauri, so the path exists; task 13 was verified
> in browser mode, where the mock stands in. Eighteen commands are riding on
> conventions read out of `tauri-macros` rather than observed —
> `docs/manual-smoke.md` §2 has the check.

---

### 14. Coordinator hardening (SG-7)

**Goal:** Move all polling, debouncing, and backoff into the host coordinator and prove it under fake timers.

**Files affected:**

- `packages/host/src/coordinator/{scheduler,debounce,backoff,index}.ts`
- `packages/host/src/coordinator/__tests__/*.test.ts`

**Acceptance criteria:**

- [x] One poll loop per connection, not per device — a Hue bridge with 8 bulbs polls once
- [x] Slider drags are trailing-edge debounced (~100ms) and coalesced; an in-flight request suppresses duplicates and the last value always wins
- [x] Outbound commands are rate-limited below Hue's ~10/sec light budget, enforced per connection
- [x] Failures back off exponentially with a cap and jitter; recovery restores the normal interval
- [x] N consecutive failures marks the device offline; a success clears it
- [x] Polling pauses when the window is hidden and resumes on show
- [x] All of the above tested with `vi.useFakeTimers()` — no real waiting in the suite
- [x] No `setInterval` or `setTimeout` exists in any package under `packages/plugins/` — grep-verifiable

**Done.** See `docs/knowledges/2026-09-09-coordinator-hardening.md`. Five modules
rather than the four the file list named — `limiter.ts` was added, because
"rate-limited per connection" and "one poll loop per connection" turned out to be
the same mechanism and neither the scheduler nor the debouncer is the right home
for it.

**Two readings of the criteria that had to be settled first, both recorded in the
logbook:**

- _"a Hue bridge with 8 bulbs polls once"_ cannot mean one request. The contract
  is `readState(ref)` — one device per call — so eight bulbs are eight requests
  however the host is arranged. It means one **timer**, one cycle, and the reads
  inside it spaced by the limiter.
- _"N consecutive failures marks the device offline"_ appeared to contradict
  `statusForError`, which already maps one transport error to `offline`. It does
  not: that function says which status a _reported_ error implies, and the
  criterion says how many failures before one is reported. The count is
  coordinator policy, per plugin.

**Deviations from the stated file list, both deliberate:**

- `apps/desktop/src/{session,DeviceList,AddConnection}.tsx` changed. The task's
  goal is "move all polling, debouncing and backoff into the host coordinator",
  and leaving `readDevice`/`applyToDevice` in `session.ts` and the read effect in
  `DeviceList` would have shipped a coordinator that nothing used, beside two
  unthrottled paths that skipped it. Both are removed; `adopt()` now syncs and
  watches together.
- `packages/host/src/model/device.ts` was **not** touched. An earlier plan for
  this task put the miss counter on `DeviceEntry`; reading `statusForError`'s own
  comment showed the coordinator was always the intended home.

---

### 15. Fixture capture and hardware smoke test

**Goal:** Fixtures recorded from real hardware, and a documented manual verification pass.

**Files affected:**

- `packages/plugins/{elgato,hue}/src/__tests__/fixtures/*.json`
- `scripts/record-fixtures.ts`
- `docs/manual-smoke.md`

**Acceptance criteria:**

- [x] Fixtures captured from the actual Key Light and Hue bridge, with secrets and bridge serials scrubbed — in `fixtures/captured/` **beside** the curated sets rather than replacing them, because the curated files cover variants (Light Strip, plug, short-range white) that are not on this desk. Captured and scrubbed by `scripts/record-fixtures.ts`, which fails closed. The first Hue capture found a third identifier no README listed — `import.origin`, the ID of the bridge this one was migrated from — which led to a key-independent `eui-64` rule in the scanner.
- [x] `docs/manual-smoke.md` lists the checks that cannot be automated — now split into what the hardware suites verified (all seven Hue claims and the Elgato merge question answered) and a six-step in-app pass
- [x] Full manual pass completed and recorded once — **hardware half** 2026-10-23 (both `hardware.test.ts` suites green against real devices; ignored keyring + TLS tests green); **in-app half** 2026-10-24, all six steps in `docs/manual-smoke.md` run and reported working by the user. Recorded as reported — the per-step specifics were not written down. Not covered, and left open in `manual-smoke.md`: `capability-denied` over real IPC (task 8's check 2.3) and the production bundle under the shipping CSP (task 7's check 1).
- [x] `pnpm test` and `cargo test` are both green with no hardware attached — 1229 TS tests, all Rust suites; the hardware suites skip themselves without `MONKIDECK_*_IP`

**Done, 2026-10-24.** All four criteria met. See `docs/knowledges/2026-10-23-fixture-capture-and-hardware-pass.md`. With task 16 superseded by the v0.1 rooms plan, **this closes v0.**

**Risk:** Fixtures capture one firmware version of each device. Note the firmware in each fixture file so a future mismatch is diagnosable rather than mysterious. — Done via `captured/capture.json` rather than inside each file, so the captured bodies stay byte-for-byte what the device sent.

---

### 16. Scenes / presets — **SUPERSEDED, 2026-10-24**

> **Not built in v0. v0 closes at task 15.**
>
> Designing this surfaced that scenes want something to be scenes _of_. The
> decision (brainstorming, 2026-10-24) was to build **rooms** first — app-owned,
> holding devices from any plugin, importable from Hue — as v0.1:
>
> - design: `docs/plans/2026-10-24-rooms-design.md`
> - plan: `docs/plans/2026-10-24-monkideck-v0.1-plan.md`
>
> Scenes follow v0.1, designed on top of rooms ("Study: focus") and stored in the
> same settings document. The criteria below are kept as **input to that
> design**, not as work for this plan. The third has already been carried into
> v0.1 task 5, where room writes are reported as "n of m updated" and never as
> applied when one member failed.

**Goal (original):** Named presets that apply a set of `(deviceId, state)` pairs in one action.

**Files affected (original):**

- `packages/host/src/scenes/`
- `packages/ui/src/scenes/`

**Acceptance criteria (original, for the scenes design):**

- [ ] A scene captures current state across selected devices and re-applies it
- [ ] Application is parallel across connections but respects per-connection rate limits
- [ ] Partial failure is surfaced per device — a scene is never reported as applied when one device failed
- [ ] Scenes persist across restart
- [ ] Devices missing from a scene are left untouched, not turned off

---

## Cross-cutting risks

- **The capability model is only as strong as plugin identity.** With plugins sharing the webview context in v0, the host wrapper is the sole enforcement point. Real isolation arrives with the runtime loader; the ACL should be treated as defence-in-depth, not a security boundary, until then.
- **The `supports` block is a deliberate compromise.** It exists solely to keep `pluginId` out of the view layer. Resist growing it — the design doc names device #3 as the trigger for a proper capability model (Home Assistant's `supported_features` is the reference).
- **Two devices is thin evidence for an abstraction.** Where Elgato and Hue disagree, prefer the shape that a third device would also fit rather than the one that is convenient for these two.
- **`mdns` stays a reserved manifest slot.** Do not partially implement discovery in v0; a half-working discovery path is worse than manual IP entry.

## Out of scope for this plan

Tray, global hotkeys, autostart (phase 1) · automation rules and event-source plugins (phase 2) · HID surface (phase 3) · runtime plugin loading · code signing, installer, auto-update (packaging track) · macOS and Linux (cross-platform track).
