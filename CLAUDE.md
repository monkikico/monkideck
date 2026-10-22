# CLAUDE.md — MonkiDeck

Guidance for Claude Code when working in this repository.

## What this is

MonkiDeck is a plugin-based desktop application for controlling IoT devices — initially LAN lighting — from the computer. Windows first, Linux and macOS later. Two device plugins at launch: **Elgato** (Key Light family) and **Philips Hue**.

## ⚠ This is a PUBLIC repository, shared on GitHub

Everything committed here is world-readable, and git history is effectively permanent — a secret that lands in a commit is compromised the moment it is pushed, and rewriting history does not un-leak it. Assume anything you write will be read by strangers.

**Never commit:**

- Credentials of any kind — API keys, tokens, passwords, private keys, `.env` files, keychain exports.
- **The Hue bridge application key.** It lives in the OS keychain via `ctx.secrets` and must never appear in a file, a fixture, a log, or a doc.
- **Unscrubbed device fixtures.** Recorded HTTP responses from real hardware contain bridge IDs, device serials, MAC addresses and LAN IPs — and, on an Elgato Key Light, a `wifi-info` block carrying **the SSID of the network it is on**. Scrub before committing; the field lists are in each driver's `src/__tests__/fixtures/README.md`.
  - A **Hue bridge ID is an EUI-64 — a MAC with `FFFE` spliced into the middle** — so it identifies hardware just as precisely, and the scanner's `mac-address` rule cannot see it, there being no colons. That is what the separate `hue-bridge-id` rule is for, and why it matches `bridge_id` (CLIP v2) as well as `bridgeid` (v1). `GET /api/config` serves both the MAC and the bridge ID **unauthenticated**, so the very first captured request already contains two identifiers.
  - **Scrubbing one does not cover the other.** On the bridge tested here (BSB003, swversion 2071401010) the ID's low bytes do **not** match the advertised `mac` — same OUI, different NIC, so the ID is built from an interface `/api/config` never mentions. Treat them as two independent identifiers and redact both.
  - **And a bridge can carry a third.** CLIP v2's `bridge` resource has `import.origin` — the ID of the bridge it was **migrated from**, lower-case, under a key no documentation lists. Field-keyed rules cannot see it, which is why the scanner's `eui-64` rule and the recorder's `EUI64` match the shape (six hex, `FFFE`, six hex) wherever it appears. Capture with `scripts/record-fixtures.ts`, stage outside the repo with `--out`, and read the result before copying it in — that is how this one was found.
- **Absolute home paths** (`C:\Users\<name>`, `/home/<name>`) — they leak the OS username. Use repo-relative paths in code, docs, and logs.
- **Employer or client identifiers** — company names, internal repo names, private registry hosts, internal hostnames. This project is a standalone personal one; keep it that way in the text as well as the dependencies.

**Dependencies come exclusively from public npm.** The repo `.npmrc` pins the public registry so it cannot inherit a private registry or auth token from a user-level `~/.npmrc`. Never add a private registry, and never commit a lockfile referencing one.

**A scanner enforces this** — see "Secret scanning" below. It is a safety net, not permission to stop thinking.

## Documentation folders — read this before writing docs

### `docs/plans/` — design and implementation plans

Paired files, `YYYY-MM-DD-<topic>-design.md` and `YYYY-MM-DD-<topic>-plan.md`.

**Leave them untracked. Never `git commit` them.** Committing is the user's decision, always.

### `docs/knowledges/` — the engineering logbook ★

**Purpose:** a human-readable record of what has actually been built, so a person can read it and _learn and understand_ the system — not a changelog, not API reference. Written for someone who wants to understand how MonkiDeck works and why it is the way it is.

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

pnpm scan:secrets         # scan all tracked files
pnpm scan:secrets:staged  # scan just what is staged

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
  ui/            React + Radix components, and the design tokens (`@monkideck/ui/theme.css`).
  plugins/       elgato/ hue/ fake/ — TS device drivers.
apps/desktop/    Vite + React webview entry.
docs/plans/      design + implementation plans (untracked).
docs/knowledges/ engineering logbook (see above).
```

## Secret scanning

Two git hooks in `.githooks/`, both calling `scripts/scan-secrets.sh`:

| Hook         | Scans                                | Why both                                                                                               |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `pre-commit` | staged content only                  | Stops a secret before it ever exists in a commit. Cheapest possible point.                             |
| `pre-push`   | every file in the range being pushed | Backstop. Catches anything committed with `--no-verify`, or committed before the hooks were installed. |

**Activation.** Git does not use `.githooks/` automatically. `pnpm install` wires it via the `prepare` script; to do it by hand:

```bash
git config core.hooksPath .githooks
```

Verify with `git config core.hooksPath` — if that prints nothing, **the hooks are not running.** Check this on any fresh clone.

**What it blocks:** private key blocks · AWS access keys · JWTs · npm `_authToken` · GitHub and Slack tokens · assigned `api_key`/`password`/`client_secret` values · Hue application keys · absolute home paths · private registry references in lockfiles and `.npmrc` · forbidden filenames (`.env`, `*.pem`, `*.key`, `id_rsa*`, …).

**What it warns on:** private LAN IPs, MAC addresses, Hue bridge IDs and any EUI-64 _outside_ fixture paths (inside them it blocks, because recorded fixtures must be scrubbed), plus anything matching `.secretwords.local`.

`.secretwords.local` is a gitignored, machine-local list of words that must not be disclosed — employer and client names, internal repo and host names. It is **not** in the scanner, because a public file that hardcodes the names it exists to catch publishes them. Absent by default; add one regex per line.

**If it fires on a real secret:** remove the value, then **rotate it**. Assume any credential that reached a commit is burned, whether or not it was pushed.

**If it fires on a false positive**, in order of preference:

1. Add `secrets-allow` plus a reason to the offending line — narrowest, and visible in the diff.
2. Add a path glob to `.secretsallow` with a comment explaining why.

`git commit --no-verify` is not an escape hatch: `pre-push` rescans the same content.

**Keep the scanner honest.** When a new credential type enters the project, add a rule _and_ a test that proves the rule fires. A scanner nobody has seen reject anything is decoration.

## Architectural invariants — do not violate without an explicit decision

1. **`packages/plugin-api` has zero runtime dependencies** and imports nothing from `host`, `ui`, `apps/*`, `@tauri-apps/*`, or Node built-ins. Runtime schema validation lives in `host`, not here. It exports exactly **one** runtime value, `PLUGIN_API_VERSION`; everything else is a type.

   Enforced in two layers, because neither is sufficient alone: an ESLint `no-restricted-imports` rule catches the named boundaries, and a test in `contract.test.ts` reads the sources and asserts every import specifier is relative. ESLint normalises `./json.js` to `json.js` before matching, so no pattern can distinguish relative from bare imports — which is why the structural test exists rather than a broader lint rule.

2. **Plugins never do their own I/O or timing.** No `fetch`, no `setInterval`, no `setTimeout`, no `localStorage` anywhere under `packages/plugins/` — enforced by `no-restricted-globals` in `eslint.config.js`. Plugins use `PluginContext`, which grants exactly four capability groups: **`http`, `secrets`, `store`, `log`**.

   There is deliberately **no timer capability**. Polling, debounce, backoff and rate limiting are host-owned, and the only plugin-side need for repetition — waiting for someone to press the Hue link button — is served by the host driving an `awaitAction` config step against `ConnectOutcome: "pending"`. Omitting the capability makes the no-scheduling rule structurally true instead of something to remember.

3. **Every fallible contract operation returns `Result<T, PluginError>`; it does not throw.** A thrown `Error` loses the error kind across a Worker boundary, and "the device is unplugged" is a normal outcome for LAN hardware, not an exception. This mirrors `monkideck-core` on the Rust side. A driver that throws anyway is wrapped by the host and reported as `ContractError`.
4. **Polling, debouncing, and rate limiting live in the host coordinator.** Never in a driver. The Hue bridge tolerates roughly ten light commands per second; one throttle in one place is the whole point.
5. **`core/` has no Tauri dependency.** Verify with `cargo tree -p monkideck-core | grep tauri` returning nothing. `src-tauri/src/` stays thin — argument mapping and error conversion only, no logic. Corollary: `core` never resolves a filesystem path itself — `StoreTransport::new(root)` takes the application-data directory from the adapter, because resolving it is a Tauri concern.
6. **The UI never names a `pluginId`.** Device capability comes from the three-field `supports` block on `DeviceDescriptor`. A `pluginId` string literal under `packages/ui` or `apps/desktop` is a bug. Enforced by `packages/ui/src/__tests__/no-plugin-ids.test.ts`, which reads the shipped plugin manifests, so a plugin added later is covered without editing the test. `packages/ui` may not contain the identifier at all.
7. **The device model is deliberately thin.** Not Home Assistant's capability system. Resist growing `supports` — device #3 is the agreed trigger for a proper capability model.
8. **Everything crossing the plugin boundary is JSON-serialisable.** No functions, classes, `Map`/`Set`, or `Date` in payloads. Guarded in dev by `findSerialisationProblem` in `packages/host/src/boundary.ts`, which walks the payload and reports the _path_ to the offending value. **Do not "simplify" this to a `structuredClone` round-trip** — `structuredClone` happily clones `Date`, `Map`, `Set`, `Error`, `bigint` and class instances, so it catches functions and nothing else. See `docs/knowledges/2026-08-28-host-plugin-loader.md` AD-1 for the measured table.
9. **Secrets go to the OS keychain** via `ctx.secrets`, never to `ctx.store`, never to logs.
10. **An undeclared capability is absent from `PluginContext`, not a throwing façade.** A capability present on `ctx` is declared _and_ backed; a capability absent was not declared. The loader refuses a plugin whose declared capability the host cannot back, so those are the only two states. Plugins may branch on `if (!ctx.store)`.
11. **A plugin's code runs; a plugin's data is never trusted.** Manifests are parsed with zod, `activate` return values are shape-checked, every driver method is wrapped by `guardDriver`, and one plugin's failure never aborts the load of another. Refusals are recorded with a reason — a plugin that silently fails to appear is the worst possible support experience.
12. **The HTTP allowlist is enforced in `monkideck-core` and nowhere else.** The host deliberately does **not** duplicate host-pattern matching in TypeScript: two glob matchers would eventually disagree, and the disagreement would be the vulnerability. Store/secret _key_ syntax **is** checked in both places, because that rule is three lines with no room to diverge and is the boundary a compromised plugin attacks first.
13. **`plugin_id` is always the first argument of a `core` entry point and always comes from the host.** There is no field on any request struct through which a plugin could name a different plugin. If that ever becomes reachable from plugin-controlled input, the whole capability model is decorative.
14. **An allowlist pattern without a port matches only the scheme's default port.** `192.168.*.*` grants port 443 over https and 80 over http — not 22, not 445, not 8080. Do not "fix" this as a usability wart; it is what stops a manifest line that reads like "talk to my light" from granting lateral movement across the user's LAN.
15. **Redirects are never followed.** A 3xx is returned to the driver as a normal `Ok` response. This is not a limitation to be lifted casually — it is what makes an allowlist bypass via `Location:` unrepresentable rather than merely checked for.
16. **A completed HTTP round-trip is `Ok`, whatever the status.** 401, 404 and 500 are `Ok`; only DNS, connect, timeout and TLS failures are `Err`. Only the driver knows what a status means for its device.
17. **No IPC command accepts a plugin id.** Transport commands take an opaque `CapabilityToken` that `monkideck-core` mints and maps. Adding a `pluginId` parameter to any command would reintroduce the impersonation hole the token exists to close — a plugin shares the webview realm and can call `invoke`.
18. **Capabilities are granted and sealed before any plugin module is imported.** `loadPlugins` runs in three phases: validate manifests, grant + seal, then import and activate. Do not collapse them. The seal is worthless if plugin code can run while the table is open, because a plugin could grant itself a wildcard allowlist.
19. **`src-tauri/src/` contains no branches.** Argument mapping and error conversion only. A decision that appears there belongs in `core`, where it can be tested without a webview.
20. **`packages/host/src/transport/tauri-transport.ts` is the only file outside `apps/desktop` that may import `@tauri-apps/api`.** Everything else in the host is shell-agnostic and testable in a bare Node process, which is worth exactly as much as `core/` having no `tauri` dependency. If a second file needs IPC, widen the adapter's surface rather than the exception. Enforced by an ESLint block scoped to that exact path plus a repo-wide walk in `packages/host/src/__tests__/imports.test.ts`.
21. **An unrecognised IPC rejection is `contract`, never `transport`.** `transport` licenses the coordinator to retry forever; an unknown command, a failed argument deserialisation and a missing IPC bridge are permanent defects in this app. Mislabelling one hides the bug and burns the device's rate limit. See `packages/host/src/transport/errors.ts`.
22. **A test double never reimplements a policy that lives in `core`.** The mock transport enforces no host allowlist, no timeout ceiling, no body cap and no forbidden-header list. A second copy of a policy is a second chance to disagree with the first, and a test asserting a rule through a copy of that rule proves nothing about the shipping code. Inject a `capability-denied` fixture to test the driver's handling instead. The one exception is the 2560-byte keychain limit — a single number with no room to diverge — and it is commented as such.
23. **Device agreement is a tolerance question, never `===`.** Devices quantise: an Elgato asked for 7000 K answers 6993 K, because integer mired 143 is the nearest value it has. Comparing with equality makes `confirmed` unreachable and reports a disagreement on every write forever. Use `sameKelvin` / `sameBrightness` / `sameHue` from `model/units.ts`, which compare in the device's own integer unit so there is no epsilon to pick.
24. **Only local intent bumps a device's `revision`.** Nothing the device says may touch it. Every read carries the revision it was _issued_ at and is accepted only if that still matches **and** no write is in flight — two checks for two different races. Collapsing them lets a poll overwrite the value the user just set.
25. **Clamping is an adjustment; unusable input is an error.** A value out of range or impossible for the device is clamped or dropped and noted; a value that cannot be read at all faults the device. Never fault a light because a number drifted, and never silently accept a shape the contract does not describe. Rounding is not clamping — do not report it as one.
26. **A driver derives `supports` from what the device _reports_, not only from what it is called.** A product-name table cannot know about hardware released after it was written, so the name is a first guess and the payload decides. Unrecognised hardware falls back to brightness and colour temperature — under-promising costs a control, over-promising makes the UI draw one the device will refuse.
27. **ESLint's `no-restricted-globals` matches bare identifiers only.** `globalThis.fetch` and `window.setInterval` sail past it, and that is the spelling most likely to arrive by accident. Any "a plugin must not touch X" rule needs a source-reading test beside it — see `packages/plugins/elgato/src/__tests__/no-ambient-io.test.ts`, and strip comments before scanning or the rule punishes the documentation that explains it.

## Toolchain pins and why

- **TypeScript is pinned to `6.0.3`, not the latest `7.x`.** `typescript-eslint@8` peers on `typescript >=4.8.4 <6.1.0`; TS 7 breaks linting. Revisit when typescript-eslint ships TS 7 support.
- **`radix-ui` unified package**, not individual `@radix-ui/react-*` packages. It declares explicit React 19 peer support.
- **`@tauri-apps/cli` is a workspace devDependency, not a global install**, so the version is pinned in the repo.
- **No Turborepo.** One app; pnpm workspaces plus root scripts is enough. Add it when builds actually hurt.
- **A CSP is set in `tauri.conf.json`** (`csp` and `devCsp`), replacing `csp: null`. It is what makes invariant 2 real: `connect-src 'self' ipc: http://ipc.localhost` means a plugin calling `fetch` is blocked by the platform, not merely by a lint rule. If the window ever renders blank after a Tauri upgrade, this is the first thing to check — and `docs/manual-smoke.md` carries the check.
- **Rust `rust-version` is `1.88`, not edition 2024's floor of `1.85`.** `keyring` 4 requires it; without the bump cargo silently resolves back to keyring 3 rather than failing.
- **`cmake` is a build prerequisite**, in addition to MSVC. rustls's default crypto provider is `aws-lc-rs`, which compiles C via CMake — verified, `aws-lc-sys` does invoke it here. rustls was chosen over native-tls because one code path deliberately accepts an invalid certificate (the Hue bridge) and SChannel/OpenSSL/rustls disagree at the edges of certificate validation; identical behaviour on every platform is worth a build-time dependency. Do not describe this stack as "pure Rust". If cmake becomes unacceptable, the alternative is `rustls-no-provider` plus an explicit `ring` provider.
- **keyring keeps its default features.** Its backend features are named `*-keyring-store` in v4 and the Windows and Linux ones are already defaults. Passing `default-features = false` disabled every backend and produced a build that compiled and could never store a credential.
- **zod 4 is a dependency of `packages/host` only.** It must never appear in `packages/plugin-api` (invariant 1) or in a plugin. Note that zod's inferred output type is _not_ assignable to a contract compiled with `exactOptionalPropertyTypes` — `.optional()` yields `x?: T | undefined`, the contract declares `x?: T`. `parseManifest` bridges that with an explicit field-by-field conversion rather than a cast; do not "fix" it by widening the contract.

## Enforcing a boundary with ESLint — read before adding a rule

`no-restricted-imports` patterns have bitten this repo twice, both times by looking strict and enforcing nothing:

- **It normalises the source before matching**, so `./json.js` is tested as `json.js`. Any pattern broad enough to catch bare specifiers also catches the package's own relative imports (task 3).
- **It does not support extglob.** `@monkideck/plugin-!(api)` matched _zero_ imports — the intended "everything except plugin-api" silently became "nothing" (task 5).

So: use ESLint for **named** boundaries, and a **structural test** that reads the sources for anything shaped like "all except". Both exist — `packages/plugin-api/src/__tests__/contract.test.ts` and `packages/host/src/__tests__/imports.test.ts`. **Always verify a new boundary rule by adding a real violating import and watching it fail**, then removing it. A rule nobody has watched reject anything is decoration.

**Exempting one file from one restriction** (task 8, the Tauri adapter): `no-restricted-imports` is **replaced wholesale** by a later config block, not merged. So an `ignores` on the broad block drops _every_ restriction from that file, and a narrow block must restate the ones that still apply. Extract the pattern lists into shared constants at the top of `eslint.config.js` and reference them from both blocks, so a ten-entry list cannot end up disagreeing with its own copy. Scope the exception to the **exact path**, never a glob — `**/tauri-*.ts` would let anyone mint a new exception by choosing a filename. And test three things, not one: that the rule fires elsewhere, that the exempt file still gets the other restrictions, and that it still needs the exemption at all.

## Gotchas

- `reqwest` sets `danger_accept_invalid_certs` on the `ClientBuilder`, **not per request**. Per-policy TLS is implemented as a small pool of `Client`s keyed by policy.
- Accepting Hue's self-signed certificate must **always** ship together with the bridge-ID check — never one without the other. But be precise about what that buys, because an earlier version of this line overclaimed it: the check defends against reaching the **wrong device** (DHCP hands the bridge's old address to a printer), not against someone **in the path**. An impostor can read the bridge ID off the network and claim it at both endpoints. What would defeat that is pinning the bridge's certificate, whose common name is the bridge ID — and the transport offers only strict or accept-invalid, nothing in between. Recorded as a follow-up; v0's threat model is a home LAN. The mitigation that does work today is **ordering**: `hue/src/pairing.ts` reads the unauthenticated `/api/config` first and stops on a mismatch _before_ the application key goes on the wire.
- Windows Credential Manager caps credential blobs at roughly 2560 bytes. Fail loudly rather than truncate.
- In v0 plugins share the webview context, so the capability ACL is defence-in-depth, **not** a security boundary. Real isolation arrives with the runtime loader.
