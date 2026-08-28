# Implementation Plan: MonkiDeck v0

**Date:** 2026-08-28
**Design doc:** `docs/plans/2026-08-28-monkideck-architecture-design.md`
**Scope:** Phase 0 only — the manual control panel plus the structural skeleton. Phases 1–3 (tray/hotkeys, automation rules, HID surface) are documented in the design doc and explicitly out of scope here.

## Overview

This plan delivers a Tauri v2 desktop app that discovers nothing, pairs manually, and controls Elgato and Hue lights from a React/Radix panel — built on a plugin architecture whose contract is deliberately shaped as though plugins were already remote. The sequencing is contract-first: the plugin API and a fake driver land before any real device code, so the UI can be built and tested against a conformant plugin with no hardware attached. Real drivers arrive in parallel afterwards, and the polling/rate-limiting coordinator is hardened last, once there is something real to throttle.

Ordering follows the design's subgoals: SG-1 contract → SG-2 Rust core → SG-3 device model → SG-4/SG-5 drivers (parallel) → SG-6 UI → SG-7 coordinator hardening.

**Parallelism:** Tasks 10 and 11 (Elgato, Hue) are independent of each other. Task 13 (panel UI) depends only on `plugin-fake`, not on either real driver, so it can proceed alongside 10/11.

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
- `PluginContext` — the five transport calls only: `http.request`, `secrets.get/set`, `store.get/set`, `timer.schedule`, `log`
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
- [ ] Manifests discovered via `import.meta.glob` and validated with zod (in `host`, per task 3)
- [ ] `apiVersion` semver-checked at load; an incompatible plugin is refused with a clear message and does not abort the load of others
- [ ] `activate(ctx)` receives a context scoped to that plugin's declared capabilities — a plugin that declares no `secrets` gets a `secrets` façade that throws `CapabilityDenied`
- [ ] Every call into a plugin is wrapped: a throwing plugin yields `ContractError` and marks its connection `faulted` without taking down the host
- [ ] A dev-mode `structuredClone` round-trip assertion runs on all boundary payloads and is compiled out of production builds
- [ ] Tests cover: valid load, bad manifest, version mismatch, plugin that throws on activate, plugin that returns non-serialisable data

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
- [ ] `http_request` rejects any host not in the calling plugin's allowlist, returning `CapabilityDenied` — table-driven tests cover exact match, wildcard, port mismatch, scheme mismatch, IP-vs-hostname, and attempted bypass via redirect
- [ ] Redirects are **not** followed across a host boundary the allowlist would have rejected
- [ ] TLS policy is selectable per request from the caller's perspective (see risk below), and the relaxed policy is reachable only by a plugin that declared it
- [ ] `secrets` reads/writes via `keyring` under a per-plugin namespace; one plugin cannot read another's secret
- [ ] `store` persists namespaced JSON per plugin; namespace traversal (`../`) is rejected
- [ ] Timeouts are enforced and surface as `TransportError`
- [ ] `cargo test -p monkideck-core` passes with no Tauri harness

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
- [ ] `src-tauri/src/` stays under roughly 150 lines total — it contains no logic beyond argument mapping and error conversion
- [ ] All five `core` transport calls are reachable over IPC
- [ ] The five error kinds serialise across IPC preserving kind and message, and round-trip into the TS taxonomy
- [ ] Tauri's own ACL grants only the commands the app uses; the default allow-all posture is narrowed
- [ ] The plugin ID is supplied by the **host**, never accepted from plugin-controlled input, so a plugin cannot impersonate another plugin's allowlist

**Risk:** The plugin identity passed over IPC is the entire basis of the ACL. If it can be spoofed from the webview the capability model is decorative. In v0 (same-context plugins) this is enforced by the host wrapper only — record this limitation explicitly and revisit when the runtime loader arrives.

---

### 8. TS transport adapter and mock transport

**Goal:** The `PluginContext` implementation that bridges to Tauri IPC, plus an in-memory mock used by every driver test.

**Files affected:**
- `packages/host/src/transport/{tauri-transport,mock-transport,index}.ts`
- `packages/host/src/transport/__tests__/mock-transport.test.ts`

**Acceptance criteria:**
- [ ] `tauri-transport` is the **only** file in the repo importing `@tauri-apps/api` outside `apps/desktop`
- [ ] `mock-transport` replays recorded HTTP fixtures keyed by method + URL, and can inject each of the five error kinds
- [ ] Swapping transports requires no change to any driver
- [ ] IPC errors are mapped into the TS error taxonomy with kind preserved

---

### 9. Thin device model and state machine (SG-3)

**Goal:** The normalised device/state representation, unit conversions, and the optimistic-apply state machine in Zustand.

**Files affected:**
- `packages/host/src/model/{device,normalise,units}.ts`
- `packages/host/src/store/useDevices.ts`
- `packages/host/src/model/__tests__/{units,reconcile}.test.ts`

**Acceptance criteria:**
- [ ] `LightState` uses `brightness` in `0..1` and absolute `kelvin`; drivers own conversion from mired/mirek
- [ ] Mired↔Kelvin conversion is round-trip tested at both devices' range boundaries (Elgato 143–344, Hue 153–500) with documented tolerance
- [ ] Out-of-range values are clamped to the device's advertised range, not rejected
- [ ] State machine covers: idle → pending (optimistic write) → confirmed, and pending → reconciled-different (device disagreed), pending → faulted
- [ ] A poll landing mid-flight does not clobber a newer optimistic value
- [ ] Zustand store uses Immer; selectors are granular enough that one device updating does not re-render the whole list

---

### 10. Elgato driver (SG-4)

**Goal:** A working Elgato driver: manual IP entry, no auth, poll-only.

**Files affected:**
- `packages/plugins/elgato/manifest.json`, `package.json`, `src/index.ts`
- `packages/plugins/elgato/src/{api,normalise,variants}.ts`
- `packages/plugins/elgato/src/__tests__/` + `fixtures/`

**Acceptance criteria:**
- [ ] `configSchema` declares a single IP/host text field with validation
- [ ] Reads `/elgato/accessory-info` to derive display name and product variant
- [ ] `supports` is derived from the variant — Key Light/Air/Mini report `color: false`; Light Strip reports `color: true`
- [ ] GET/PUT `/elgato/lights` round-trips on/off, brightness, colour temperature
- [ ] Unreachable device produces `TransportError`, not an unhandled rejection
- [ ] Tests run entirely against recorded fixtures — no network, no hardware
- [ ] Imports only `@monkideck/plugin-api`; contains no `fetch` and no `setInterval`

**Risk:** Variant detection depends on `accessory-info` field shapes that differ across Elgato products and firmware. Record fixtures from the actual hardware available rather than trusting documentation, and treat unknown variants as brightness + CT only.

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

**Risk:** Accepting an invalid certificate is only safe because the bridge ID is checked. If bridge-ID verification is deferred or skipped, this driver is trivially MITM-able on a hostile LAN — the two must ship together, not sequentially.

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

---

### 14. Coordinator hardening (SG-7)

**Goal:** Move all polling, debouncing, and backoff into the host coordinator and prove it under fake timers.

**Files affected:**
- `packages/host/src/coordinator/{scheduler,debounce,backoff,index}.ts`
- `packages/host/src/coordinator/__tests__/*.test.ts`

**Acceptance criteria:**
- [ ] One poll loop per connection, not per device — a Hue bridge with 8 bulbs polls once
- [ ] Slider drags are trailing-edge debounced (~100ms) and coalesced; an in-flight request suppresses duplicates and the last value always wins
- [ ] Outbound commands are rate-limited below Hue's ~10/sec light budget, enforced per connection
- [ ] Failures back off exponentially with a cap and jitter; recovery restores the normal interval
- [ ] N consecutive failures marks the device offline; a success clears it
- [ ] Polling pauses when the window is hidden and resumes on show
- [ ] All of the above tested with `vi.useFakeTimers()` — no real waiting in the suite
- [ ] No `setInterval` or `setTimeout` exists in any package under `packages/plugins/` — grep-verifiable

---

### 15. Fixture capture and hardware smoke test

**Goal:** Fixtures recorded from real hardware, and a documented manual verification pass.

**Files affected:**
- `packages/plugins/{elgato,hue}/src/__tests__/fixtures/*.json`
- `scripts/record-fixtures.ts`
- `docs/manual-smoke.md`

**Acceptance criteria:**
- [ ] Fixtures captured from the actual Key Light and Hue bridge, with secrets and bridge serials scrubbed
- [ ] `docs/manual-smoke.md` lists the checks that cannot be automated: real Hue pairing, both devices responding, unplug-a-device offline detection, app restart restoring connections and the keychain-held app key
- [ ] Full manual pass completed and recorded once
- [ ] `pnpm test` and `cargo test` are both green with no hardware attached

**Risk:** Fixtures capture one firmware version of each device. Note the firmware in each fixture file so a future mismatch is diagnosable rather than mysterious.

---

### 16. Scenes / presets — **CUT LINE, droppable**

**Goal:** Named presets that apply a set of `(deviceId, state)` pairs in one action.

> This is the explicit cut line from the design doc. Drop it first if v0 runs long; it is the first thing to add in v0.1. Everything above must be complete before this starts.

**Files affected:**
- `packages/host/src/scenes/`
- `packages/ui/src/scenes/`

**Acceptance criteria:**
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
