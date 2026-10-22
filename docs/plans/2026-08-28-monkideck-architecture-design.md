# MonkiDeck — Architecture & Approach Design

**Date:** 2026-08-28
**Status:** Approved (design of approach; not a full build spec)
**Scope:** Establish the stack, the plugin architecture, and the phase/subgoal breakdown. Detailed design of each subgoal happens in its own follow-up brainstorming session.

---

## 1. Context

MonkiDeck is a plugin-based desktop application for controlling IoT devices — initially LAN lighting — from the computer. Windows first, Linux and macOS later. Two device plugins at launch: **Elgato** (Key Light family) and **Philips Hue**.

This is a **standalone personal project**, unrelated to any employer work. Its design and plan docs live in this repo's own `docs/plans/`, and its dependencies come exclusively from public npm — no private registry, no internal packages.

### Goals

- A manual control panel for LAN lights that is pleasant to use.
- A plugin architecture honest enough that device #3 is a new folder, not a refactor.
- A foundation that does not have to be rewritten when hotkeys, automation rules, and physical control surfaces arrive.
- "Me now, real product later" — must be signable and auto-updatable without a platform change.

### Non-goals for v0

Groups · scenes (see cut line) · mDNS discovery · tray/hotkeys/autostart · automation rules · runtime plugin loading · code signing and auto-update · macOS and Linux.

---

## 2. Decisions

| Decision           | Choice                                                                             | Why                                                                                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shell              | **Tauri v2**                                                                       | Always-on tray app profile; ACL/capability system already matches the plugin permission model; mature Rust crates for every native need; Rust toolchain already installed and in use |
| Privileged process | Rust (`core` crate)                                                                | Self-signed TLS, mDNS, OS keychain, and later USB HID are all first-class and statically linked — no native-module ABI treadmill                                                     |
| UI                 | React 19 + Radix UI                                                                | Stated requirement; headless primitives suit a custom control surface                                                                                                                |
| State              | Zustand + Immer                                                                    | Existing fluency; selector-based re-render control                                                                                                                                   |
| Plugin lifecycle   | **VS Code model** — manifest, `activate(ctx)`, registries, capability declarations | Most battle-tested "bundled now, marketplace later" migration path in existence                                                                                                      |
| Device model       | **Thin**, with a three-field `supports` block                                      | YAGNI: two devices is not enough evidence for a capability system. Deliberate refactor point when device #3 arrives                                                                  |
| Plugin trust       | First-party now, runtime-loadable later                                            | Contract designed as if remote; no loader in v0                                                                                                                                      |
| Plugin language    | TypeScript, running in the webview                                                 | All device drivers stay TS forever; Rust surface is bounded and written once                                                                                                         |
| Config UI          | Declarative schema, host-rendered in Radix                                         | Rejects plugin-supplied HTML — no UI sandbox needed, consistent visual language, a plugin cannot break the design system                                                             |
| Monorepo           | pnpm workspaces, **no Turborepo yet**                                              | One app; package boundaries exist to enforce the plugin contract, not to parallelise builds                                                                                          |
| Docs               | This repo, `docs/plans/`, left untracked                                           | Greenfield repo, no PR-branch pollution risk; committing remains the user's call                                                                                                     |

### Shell evaluation

|                          | **Tauri v2**                   | **Electron**                    | **Electrobun 2.0**                                                                    |
| ------------------------ | ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------- |
| Privileged process       | Rust                           | Node                            | Bun / TS                                                                              |
| Renderer                 | System webview (WebView2)      | Bundled Chromium                | System webview                                                                        |
| Install size             | ~5–10 MB                       | ~150 MB+                        | ~15–25 MB                                                                             |
| Idle RAM (tray app)      | ~40–80 MB                      | ~120–200 MB                     | ~50–90 MB                                                                             |
| Windows packaging        | NSIS/MSI built in              | electron-builder, battle-tested | Custom launcher scripts, bundled `bun` binary, zstd payloads, manual patch generation |
| Global hotkeys (phase 1) | `tauri-plugin-global-shortcut` | `globalShortcut` built in       | Not documented — unverified                                                           |
| Signed auto-update       | `tauri-plugin-updater`         | `electron-updater`              | Differential updates; signing/notarisation in release builds                          |
| USB HID (phase 3)        | `hidapi`/`nusb`, static        | `node-hid` + `electron-rebuild` | Weakest native-addon story                                                            |
| Ecosystem depth          | Good                           | Deepest                         | Youngest                                                                              |

**Electrobun was the initial preference and was rejected on evidence**, not principle. A developer who wanted it and tried to ship it documented the Windows path as custom launcher scripts, bundling the `bun` binary, zstd payloads and hand-rolled patch generation — "none of which involved actual application features" — plus native OS integrations that are not one-liners, concluding that runtime minimalism stops paying when "you end up rebuilding the ecosystem yourself." Its own site does not state platform support levels, and global-shortcut support (phase 1) could not be confirmed.

**This is not a one-way door.** Because all device I/O crosses a narrow transport seam (§4), a shell swap is an adapter rewrite of roughly 100 lines, not a rewrite of the application. If Electrobun's Windows story matures around phase 2, revisiting is cheap.

### Plugin architecture: what was taken and what was rejected

Three proven designs were evaluated:

- **VS Code extension model** — _adopted_ for the plugin boundary: manifest with contribution points, lazy `activate(ctx)`, host registries, capability declarations. Maps directly onto Tauri v2's ACL.
- **Stream Deck SDK model** — _rejected_ on both axes. Process-per-plugin transport is unnecessary; plugin-supplied Property Inspector HTML is actively harmful given the runtime-loadable goal (UI sandbox, inconsistent visuals, CSS escape hatches out of Radix). Its one genuine insight — _the host should not know what pairing looks like_ — is preserved via host-rendered declarative config schemas.
- **Home Assistant integration model** — _deferred, not rejected_. Its connection→entities model, `supported_features` flags, config flows and update coordinator are the best prior art for LAN device abstraction, and are the reference design for the eventual capability-model refactor. Adopted in v0 only in two minimal forms: host-owned polling, and the `supports` block.

---

## 3. Repository layout

```
projects/monkibusiness/monkideck/
├─ Cargo.toml                     workspace: members = ["core", "src-tauri"]
├─ core/                          ★ monkideck-core — real logic, shell-agnostic
│  └─ src/
│     ├─ lib.rs
│     ├─ acl.rs                   manifest capabilities → runtime grants
│     └─ transport/
│        ├─ http.rs               allowlisted HTTP + per-request TLS policy
│        ├─ secrets.rs            keyring → Windows Credential Manager
│        └─ store.rs              namespaced JSON persistence
├─ src-tauri/                     thin adapter — ~100 lines of glue
│  ├─ tauri.conf.json
│  ├─ capabilities/               Tauri ACL grant files
│  └─ src/main.rs                 #[tauri::command] wrappers → core
├─ packages/
│  ├─ plugin-api/                 ★ the contract — types only, zero deps
│  ├─ host/                       loader · registry · coordinator · device store
│  ├─ ui/                         React + Radix components
│  └─ plugins/
│     ├─ elgato/                  manifest.json + src/index.ts
│     ├─ hue/                     manifest.json + src/index.ts
│     └─ fake/                    contract conformance + UI dev fixture
├─ apps/desktop/                  Vite + React webview entry
└─ docs/plans/                    design and plan docs
```

### Why `core` is split from `src-tauri`

Tauri hardcodes the `src-tauri` directory name; renaming it makes the CLI panic with "Couldn't recognize the current folder as a Tauri project" (tauri-apps/tauri#2643, still open, no config key in v2). Rather than fight it, the Rust side is split: `core/` holds all real logic and has **no Tauri dependency**; `src-tauri/` is a thin command-wrapper crate.

This is better than the rename would have been:

- `core` is testable with plain `cargo test` — no Tauri harness, no webview.
- The Rust side now mirrors the TS seam: `core` ↔ `src-tauri` has the same shape as `plugin-api` ↔ `host` — real logic on one side, framework adapter on the other, enforced by a crate boundary.
- A shell swap touches only the adapter. `core` would be re-exposed via napi-rs or as a sidecar binary.
- `src-tauri` becomes the only framework-specific thing in the tree, which is where a framework-derived name belongs.

---

## 4. Architecture

```
┌─────────────────────────────────────────────────────┐
│  apps/desktop  —  React + Radix views               │
│  reads Zustand, dispatches intents. Knows about     │
│  devices and `supports`. Never names a pluginId.    │
├─────────────────────────────────────────────────────┤
│  packages/host  —  registry · coordinator · store   │
│  loads manifests, activates plugins, owns the poll  │
│  loop, owns device state. Only layer importing both │
│  plugin-api and the transport adapter.              │
├── plugin-api (the contract) ────────────────────────┤
│  packages/plugins/*  —  TS drivers                  │
│  Elgato, Hue, fake. Import ONLY @monkideck/         │
│  plugin-api. No fetch, no tauri, no fs, no timers.  │
├─────────────────────────────────────────────────────┤
│  core (Rust)  —  capability-gated transport         │
│  http · secrets · store. Enforces the per-plugin    │
│  allowlist. ~5 calls, barely grows.                 │
└─────────────────────────────────────────────────────┘
```

### The transport surface

Because plugins are TypeScript in the webview, they cannot do raw TLS or credential storage. The privileged process exposes a small, stable, versioned surface — and nothing else:

```
http.request    per-plugin host allowlist, per-host-pattern TLS policy
secrets.get/set namespaced per plugin
store.get/set   namespaced per plugin
log
```

> **AMENDED 2026-08-28 (task 3).** This list originally included
> `timer.schedule`. It was dropped when the contract was written: since polling,
> debounce, backoff and rate limiting are all host-owned, the only plugin-side
> need for repetition is the Hue link-button wait — and the host drives that via
> an `awaitAction` config step against `ConnectOutcome: "pending"`. The
> surface is four capability groups, not five calls. Reasoning in
> `docs/knowledges/2026-08-28-plugin-api-contract.md`.

`mdns.browse` exists as a manifest capability slot but is **unimplemented in v0** — manual IP entry covers both devices, which removes a whole native capability from the critical path.

Every device driver — Elgato, Hue, and the ten after them — is written against this surface, never against Tauri or Electron APIs. That is what keeps the native side bounded and the shell decision reversible.

### Why rate limiting lives in the host, not in drivers

The Hue bridge tolerates roughly ten light commands per second, fewer for groups. A single slider drag fires far more than that. If each driver owned its own throttle there would be two independent implementations and two independent bugs. Host-owned I/O means one debounce, one backoff, one place to reason about it. This is the main practical payoff of forbidding `fetch` in plugins.

### Four disciplines that make "runtime-loadable later" real

Each is cheap now and expensive to retrofit:

1. **`@monkideck/plugin-api` has zero runtime dependencies** and imports nothing from `host`, `ui`, or `@tauri-apps/*`. Enforced by a lint boundary rule. A plugin that can reach the host is not a plugin.
2. **Everything crossing the boundary is JSON-serialisable.** In v0 plugins share the webview context so nothing forces this — a dev-mode `structuredClone` round-trip assertion on boundary payloads catches drift the day it appears.
3. **`apiVersion` in every manifest**, semver-checked at load.
4. **Plugins never do their own I/O or timing.** No `fetch`, no `setInterval`. This is what makes them sandboxable and rate-limitable later, and testable now.

### `contributes` is a map, not an array

Phase 2 (automation rules) needs a second plugin kind — event sources. To keep that additive rather than breaking, the manifest declares:

```
contributes: { drivers: [...] }                          // v0
contributes: { drivers: [...], eventSources: [...] }     // phase 2, additive
```

---

## 5. Device model (thin)

The chosen model is deliberately naive. It is **not** Home Assistant's capability system: no gamut mapping, no effects, no groups, no scenes, no transitions.

It does carry a three-field `supports` block, for one reason: a Hue bridge is structurally _one connection producing N lights_ while an Elgato light is 1:1, and a Key Light has no colour channel at all. Without `supports`, the view layer would branch on `pluginId` — which hardcodes the plugin list into the UI and is the specific thing that would hurt in phase 2.

```ts
// normalised, plugin-agnostic
type LightState = {
  on: boolean;
  brightness: number; // 0..1
  kelvin?: number; // absolute; drivers convert from mired/mirek
  hsv?: [number, number, number];
};

type DeviceDescriptor = {
  id: string;
  pluginId: string;
  name: string;
  supports: {
    brightness: boolean;
    ct?: { minK: number; maxK: number };
    color: boolean;
  };
};
```

### The asymmetry this has to absorb

|               | Elgato Key Light                                  | Hue                                     |
| ------------- | ------------------------------------------------- | --------------------------------------- |
| Auth          | none                                              | link-button pairing → persisted app key |
| Brightness    | `0–100` int                                       | `0–100` float                           |
| Colour temp   | mired `143–344` (~7000–2900K)                     | mirek `153–500`                         |
| Colour        | not supported (Key Light) / hue-sat (Light Strip) | CIE xy + per-bulb gamut                 |
| Updates       | poll only                                         | SSE event stream                        |
| Groups/scenes | none                                              | server-side, first-class                |
| Transport     | plain HTTP `:9123`                                | HTTPS, self-signed cert                 |
| Topology      | 1 connection → 1 light                            | 1 bridge → N lights                     |

Unit conversion and the exact normalisation rules are **SG-3**, not settled here.

### Two security details fixed now

- **Hue's self-signed cert:** the Rust transport selects a TLS policy per host pattern, so `danger_accept_invalid_certs` is scoped to the patterns Hue declared and never a global relaxation. The bridge ID is recorded at pairing and checked on reconnect, so "accept any cert" is not "accept any server." Proper CA pinning is a hardening item in SG-5.

  > **AMENDED 2026-08-28 (task 6).** This said "_per-request_ TLS policy". `reqwest` sets
  > `danger_accept_invalid_certs` on the `ClientBuilder`, **not per request**, so a literal
  > per-request policy is not achievable. Implemented instead as two long-lived clients keyed
  > by policy, selected by the matching allowlist rule — per-request from the caller's point
  > of view, with connection pooling preserved. Verified end to end against
  > `self-signed.badssl.com`: the strict client rejects it, the declared relaxed client accepts
  > it. Reasoning in `docs/knowledges/2026-08-28-core-transport.md` AD-2.
  >
  > Two further tightenings were added in the same task and are **not** in this section:
  > a pattern without a port matches only the scheme's default port (so an allowlist for a
  > light cannot reach SSH on the same host), and redirects are never followed at all.

- **Hue's app key** goes to the OS keychain via `keyring`, never the JSON store. The Elgato driver needs no secret at all — precisely the asymmetry the `secrets: true` capability declaration exists to express.

---

## 6. v0 scope

| Area             | What ships                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| Shell            | Tauri window, React + Radix, dark/light                                                           |
| `core` transport | `http.request` (allowlisted, per-pattern TLS), `secrets`, `store`, `log` — no `timer`, see task 3 |
| Plugin loader    | Static `import.meta.glob` of manifests, `apiVersion` semver check, `activate(ctx)`                |
| Drivers          | Elgato (IP entry) + Hue (link-button pairing)                                                     |
| Controls         | On/off, brightness, colour temp; colour picker gated on `supports.color`                          |
| Coordinator      | Per-connection poll interval → Zustand; debounce + in-flight coalescing                           |
| Persistence      | Connections in JSON store; Hue app key in Windows Credential Manager                              |
| States           | Optimistic apply, `pending`, offline, `faulted`, pairing failure                                  |
| Test rig         | `plugin-fake` driver + recorded HTTP fixtures                                                     |

**Cut line if time runs short:** scenes/presets — a named list of `(deviceId, state)` applied in parallel. Cheap in the thin model but drags in partial-failure semantics. First thing to drop, first thing to add in v0.1.

### Data flow — one slider drag

```
UI          slider → host.setState(deviceId, {brightness: 0.6})
              ↓
host        optimistic write to Zustand, mark pending
            debounce ~100ms + suppress if in-flight
              ↓
driver      applyState(ref, patch) → ctx.http.request(...)
              ↓  IPC
core        check allowlist for plugin "hue" → reqwest w/ TLS policy → response
              ↓
driver      normalise → host reconciles Zustand, clears pending
coordinator next poll confirms
```

---

## 7. Error handling

Five error kinds cross the IPC boundary, because each needs different UI:

| Kind               | Meaning                 | UI response                                                        |
| ------------------ | ----------------------- | ------------------------------------------------------------------ |
| `TransportError`   | network / timeout / TLS | retry with backoff, mark offline                                   |
| `AuthError`        | credential rejected     | prompt re-pair                                                     |
| `DeviceError`      | device returned 4xx/5xx | surface message on the device card                                 |
| `CapabilityDenied` | allowlist rejection     | **loud in dev** — always a manifest bug, never a runtime condition |
| `ContractError`    | plugin misbehaved       | mark connection `faulted`                                          |

**Plugin faults must not crash the host.** Every plugin call is wrapped; a throwing driver marks its connection `faulted` with the message surfaced on the device card. Honest caveat: in v0 plugins share the webview context, so a determined plugin can still take the window down. The wrapper is mitigation; real isolation arrives with the runtime loader.

---

## 8. Testing strategy

- **`core`** — `cargo test`, table-driven: allowlist matching, TLS policy selection, store namespacing. No Tauri harness required; this is the point of the `core`/`src-tauri` split.
- **Drivers** — **mock transport + recorded HTTP fixtures.** Capture real responses from the Key Light and the bridge once, replay under Vitest. Drivers become fully testable without hardware. Hardware tests are slow and stateful, so this is the difference between a suite that gets run and one that does not.
- **Host** — coordinator, debounce and backoff logic under `vi.useFakeTimers()`.
- **`plugin-fake`** — an in-repo driver implementing the full contract. Doubles as a conformance test and as the UI development fixture, so the panel can be built before either real driver is finished.
- **`plugin-api`** — type-level tests plus the `structuredClone` boundary assertion.
- **Manual smoke against real hardware** as the final gate, not the primary suite.

---

## 9. Phases

**Phase 0 (v0) — Manual control panel.** §6.

**Phase 1 — Tray + global hotkeys.** Tray icon and menu, `tauri-plugin-global-shortcut`, autostart, close-to-tray lifecycle, and an **actions** concept (a named invocable — where scenes become bindable) plus a binding settings UI.

**Phase 2 — Automation rules.** Event sources as a second plugin kind (mic state, foreground window, time of day, idle), a trigger→condition→action engine, rule persistence, a rule editor, and background reliability (sleep/wake, network change, device offline mid-rule). Most likely phase to force a contract change; mitigated by `contributes` being a map (§4).

**Phase 3 — Physical surface.** HID capability in `core` (`nusb`/`hidapi`), button-binding model, image-push rendering for Stream Deck-class hardware, likely a third plugin kind.

### Cross-cutting tracks

- **Packaging & release** — NSIS installer, Authenticode or Azure Trusted Signing, `tauri-plugin-updater` with signed manifests, WebView2 bootstrapper for Windows 10, CI build. Required before "real product," independent of phase.
- **Cross-platform** — WebKitGTK rendering quirks, keychain backends (Secret Service / macOS Keychain), per-OS hotkey semantics.

---

## 10. Subgoals for follow-up brainstorming

| #        | Subgoal                                      | Notes                                                                                                                                          |
| -------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **SG-1** | Plugin contract & host runtime               | Manifest schema, `PluginContext`, activation, registry, `apiVersion` policy, serialisation discipline. **Everything depends on this — first.** |
| **SG-2** | Rust `core`: transport & ACL                 | Five calls, allowlist matching semantics, TLS policy, keychain, store schema, IPC error taxonomy                                               |
| **SG-3** | Device & state model (thin)                  | `DeviceDescriptor`, `supports`, normalised `LightState`, unit conversion (mired↔K, 0–100↔0..1, xy↔HSV), optimistic/pending/reconcile machine   |
| **SG-4** | Elgato driver                                | `accessory-info`, lights get/set, product variants (Key Light / Air / Mini / Light Strip), offline handling                                    |
| **SG-5** | Hue driver                                   | Pairing, app-key lifecycle, CLIP v2 resources, bridge→N lights, cert + bridge-ID verification, SSE or defer                                    |
| **SG-6** | UI/UX & Radix system                         | Panel layout, device card, control affordances, pairing wizard, error/offline states, `supports`-driven rendering                              |
| **SG-7** | Coordinator, rate limiting, reliability      | Poll scheduling, debounce/coalesce, Hue limits, backoff, offline detection, sleep/wake                                                         |
| **SG-8** | Packaging, signing, release                  | Cross-cutting; can start late                                                                                                                  |
| SG-9     | Phase 1: tray, hotkeys, actions              | Later                                                                                                                                          |
| SG-10    | Phase 2: rules engine & event-source plugins | Later                                                                                                                                          |
| SG-11    | Phase 3: HID surface                         | Later                                                                                                                                          |

**Order:** SG-1 → SG-2 → SG-3 → (SG-4 ∥ SG-5) → SG-6 → SG-7.
SG-4 and SG-5 are independent once the contract exists.

---

## 11. Deferred decisions

Recorded so they are not silently forgotten:

- **mDNS discovery** — capability slot reserved, unimplemented. Elgato is `_elg._tcp`; Hue has both `_hue._tcp` and a cloud discovery endpoint.
- **Hue SSE event stream** — v0 polls. SSE decision belongs to SG-5.
- **Groups** — no plugin-side group capability in v0. If groups arrive, host-side grouping is preferred over exposing Hue's server-side groups, since Elgato has no equivalent.
- **Capability-model refactor** — triggered by device #3. Home Assistant's entity/`supported_features` model is the reference design.
- **Turborepo** — add when pnpm workspace builds become painful.
- **Colour space canonicalisation** — internal model stays simple; gamut mapping is pushed into drivers, which know their own gamut. Revisit in SG-3.

---

## 12. Environment as verified on 2026-08-28

Node 22.16.0 · pnpm 9.12.3 · Bun 1.3.5 · Rust 1.92.0 stable with `x86_64-pc-windows-msvc` · Windows 11 Pro 26200. `tauri-cli` not yet installed.

Test hardware available: Elgato light(s) and a Hue bridge with bulbs — two genuinely dissimilar APIs, which is what makes the contract honest rather than being one device's API with extra steps.

---

## Sources

- Tauri capabilities — https://v2.tauri.app/security/capabilities/
- Tauri plugin permissions — https://v2.tauri.app/learn/security/using-plugin-permissions/
- Tauri ACL reference — https://v2.tauri.app/reference/acl/capability/
- Tauri CLI — https://v2.tauri.app/reference/cli/
- Tauri forced `src-tauri` layout — https://github.com/tauri-apps/tauri/issues/2643
- Electrobun — https://blackboard.sh/electrobun/
- "I wanted a lighter runtime like Electrobun, shipping reality chose Electron" — https://www.rickvanlieshout.com/posts/2026/wanted-electrobun-shipping-chose-electron/
- InfoWorld, first look at Electrobun — https://www.infoworld.com/article/4137964/first-look-electrobun-for-typescript-powered-desktop-apps.html
