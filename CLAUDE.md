# CLAUDE.md — MonkiDeck

Guidance for Claude Code when working in this repository.

## What this is

MonkiDeck is a plugin-based desktop application for controlling IoT devices — initially LAN lighting — from the computer. Windows first, Linux and macOS later. Two device plugins at launch: **Elgato** (Key Light family) and **Philips Hue**.

**This project is unrelated to Lumina/kyoso.** Do not pull in Lumina conventions, the CodeArtifact registry, or `@lumina` packages. All dependencies come from public npm.

## Documentation folders — read this before writing docs

### `docs/plans/` — design and implementation plans

Paired files, `YYYY-MM-DD-<topic>-design.md` and `YYYY-MM-DD-<topic>-plan.md`.

**Leave them untracked. Never `git commit` them.** Committing is the user's decision, always.

### `docs/knowledges/` — the engineering logbook ★

**Purpose:** a human-readable record of what has actually been built, so a person can read it and *learn and understand* the system — not a changelog, not API reference. Written for someone who wants to understand how MonkiDeck works and why it is the way it is.

**Create or update an entry whenever a task from a plan is completed.** This is not optional and it is not deferred to "later" — the entry is part of finishing the work.

**File naming:** `docs/knowledges/YYYY-MM-DD-<topic>.md`, plus `docs/knowledges/README.md` as a running index of all entries, newest first.

**Every entry must contain, in this order:**

1. **Date and scope** — what was implemented, which plan tasks it covers.
2. **Detailed narrative of what was built** — the actual files, what each does, how the pieces connect. Specific, not summary. Written to teach.
3. **Diagrams and charts** — required, not optional. Use Mermaid fenced blocks (```mermaid) so they render on GitHub and in most editors. Architecture diagrams, sequence diagrams for anything with a flow, state diagrams for anything with states, tables for comparisons. If a section describes a mechanism, draw it.
4. **What was verified** — the commands actually run and their real outcomes. Record failures and what fixed them; a logbook that only records successes teaches nothing.
5. **Architectural decisions** — at the **end** of the entry. For each: what was decided, what the alternatives were, why this one won, and what would trigger revisiting it. Include decisions that were forced by a constraint, and say what the constraint was.
6. **References** — links to the online resources actually consulted: API documentation, framework docs, specs, RFCs, GitHub issues, blog posts, and relevant books (title + author, and chapter where it matters). Cite what informed the decisions, not a generic reading list.

**Tone:** explanatory prose over bullet fragments. Assume an intelligent reader who does not yet know this codebase. Prefer showing the mechanism over asserting the conclusion.

## Commands

```bash
pnpm install              # install all workspace deps (public npm only)
pnpm dev                  # Vite dev server for apps/desktop
pnpm build                # Vite production build
pnpm tauri dev            # run the desktop app (opens a window)
pnpm tauri build          # produce a Windows bundle
pnpm test                 # Vitest, all packages
pnpm lint                 # ESLint
pnpm typecheck            # tsc --noEmit
pnpm format               # Prettier

cargo test -p monkideck-core    # Rust core tests — no Tauri harness needed
cargo check --workspace
```

## Layout

```
core/            monkideck-core — Rust logic, capability-gated transport. NO Tauri dependency.
src-tauri/       thin #[tauri::command] adapter over core. Do NOT rename (Tauri hardcodes it).
packages/
  plugin-api/    ★ the plugin contract. Types only, ZERO runtime dependencies.
  host/          plugin loader, registry, coordinator, device store, transport adapter.
  ui/            React + Radix components.
  plugins/       elgato/ hue/ fake/ — TS device drivers.
apps/desktop/    Vite + React webview entry.
docs/plans/      design + implementation plans (untracked).
docs/knowledges/ engineering logbook (see above).
```

## Architectural invariants — do not violate without an explicit decision

1. **`packages/plugin-api` has zero runtime dependencies** and imports nothing from `host`, `ui`, `apps/*`, or `@tauri-apps/*`. Runtime schema validation lives in `host`, not here. Enforced by an ESLint boundary rule.
2. **Plugins never do their own I/O or timing.** No `fetch`, no `setInterval`, no `setTimeout` anywhere under `packages/plugins/`. They call the five transport methods on `PluginContext` and nothing else.
3. **Polling, debouncing, and rate limiting live in the host coordinator.** Never in a driver. The Hue bridge tolerates roughly ten light commands per second; one throttle in one place is the whole point.
4. **`core/` has no Tauri dependency.** Verify with `cargo tree -p monkideck-core | grep tauri` returning nothing. `src-tauri/src/` stays thin — argument mapping and error conversion only, no logic.
5. **The UI never names a `pluginId`.** Device capability comes from the three-field `supports` block on `DeviceDescriptor`. A `pluginId` string literal under `packages/ui` or `apps/desktop` is a bug.
6. **The device model is deliberately thin.** Not Home Assistant's capability system. Resist growing `supports` — device #3 is the agreed trigger for a proper capability model.
7. **Everything crossing the plugin boundary is JSON-serialisable.** No functions, classes, `Map`/`Set`, or `Date` in payloads. A dev-mode `structuredClone` assertion guards this.
8. **Secrets go to the OS keychain** via `ctx.secrets`, never to `ctx.store`, never to logs.

## Toolchain pins and why

- **TypeScript is pinned to `6.0.3`, not the latest `7.x`.** `typescript-eslint@8` peers on `typescript >=4.8.4 <6.1.0`; TS 7 breaks linting. Revisit when typescript-eslint ships TS 7 support.
- **`radix-ui` unified package**, not individual `@radix-ui/react-*` packages. It declares explicit React 19 peer support.
- **`@tauri-apps/cli` is a workspace devDependency, not a global install**, so the version is pinned in the repo.
- **No Turborepo.** One app; pnpm workspaces plus root scripts is enough. Add it when builds actually hurt.

## Gotchas

- `reqwest` sets `danger_accept_invalid_certs` on the `ClientBuilder`, **not per request**. Per-policy TLS is implemented as a small pool of `Client`s keyed by policy.
- Accepting Hue's self-signed certificate is only safe **because** the bridge ID is verified on reconnect. These two must ship together — never one without the other.
- Windows Credential Manager caps credential blobs at roughly 2560 bytes. Fail loudly rather than truncate.
- In v0 plugins share the webview context, so the capability ACL is defence-in-depth, **not** a security boundary. Real isolation arrives with the runtime loader.
