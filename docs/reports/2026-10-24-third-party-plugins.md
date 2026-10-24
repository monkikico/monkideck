# Third-party plugins: options and gaps — 2026-10-24

This report covers how to let anyone write a MonkiDeck plugin and use it in the app. It looks at the approaches available, the components each one needs, and where the current codebase falls short. It is exploration, not a design. Section 7 lists the decisions to make before a design can start.

**The short answer.** Plugin authors could start today by forking the repo, except that **the repository has no licence file**. The real goal is someone installing a plugin into the app they downloaded, and that needs four things that do not exist yet:

- a published SDK
- a way to load plugins from disk
- **a plugin sandbox**
- an install and consent flow

The sandbox is the large item. Today every plugin runs in the same JavaScript context as the host, and that is safe only because we wrote all the plugins. The recommended shape is a **Web Worker per plugin**, with the host holding every capability token and the plugin holding none. WASM stays the path for plugins that need native reach (Bluetooth, USB and the like), as the earlier design already decided.

---

## 1. What "open source the plugin part" breaks down into

The phrase covers four different things, each with its own price:

| Tier                        | What it means                                                                   | Trust gate                        | Works today?                                         |
| --------------------------- | ------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------- |
| **0 — Fork and build**      | Clone the repo, add `packages/plugins/<name>/`, `pnpm tauri build` your own app | You run only code you built       | **Technically yes; legally no.** There is no LICENSE |
| **1 — Contribute upstream** | Send the plugin as a PR; it ships bundled, like Elgato and Hue                  | Code review by this project       | Yes, once there's a licence and a contributor guide  |
| **2 — Sideload**            | Drop a plugin into the shipped app without rebuilding it                        | **The sandbox** plus user consent | **No.** It needs everything in sections 3–5          |
| **3 — Community index**     | Browse and install from a list, with updates                                    | Sandbox, signing and review       | No, and it builds on tier 2                          |

"Anyone can write a plugin to use themselves in the app" means **tier 2**. Tiers 0 and 1 are worth enabling first because they cost almost nothing. Tier 2 is where the architecture is tested.

### Why "it's only for themselves" doesn't lower the bar

Sideloading for personal use sounds as if it needs no sandbox, since the user is running their own code. In practice the files get shared: someone writes a plugin for their brand of smart plug, posts the zip on a forum, and other people install it. The moment the shipped app runs code it didn't ship, the realm the plugins share becomes the entire security model. So tier 2 needs the same isolation as tier 3; only the distribution differs.

---

## 2. Why today's model can't host third-party code

Every plugin runs in the webview's main realm, alongside the host. The README and CLAUDE.md already call the capability model "defence in depth, not a sandbox". It is worth spelling out what that means concretely, because it decides the design.

`@tauri-apps/api`'s `invoke` is a one-liner that looks up the bridge **at call time**:

```js
// node_modules/@tauri-apps/api/core.js (2.11.1)
async function invoke(cmd, args = {}, options) {
  return window.__TAURI_INTERNALS__.invoke(cmd, args, options);
}
```

A plugin's module code runs in that same `window`. It can therefore replace `window.__TAURI_INTERNALS__.invoke` with a wrapper. From then on, every IPC call the host makes passes through the plugin, along with its arguments. Those arguments include the **capability token** of whichever plugin is calling: Hue's token on every `secret_get` for the bridge key, and the host's own token on every `host_store_*`. None of that requires breaking `core`'s rules, because the plugin simply reads the tokens it was never meant to see.

None of this is a bug in v0. All three plugins are ours, and the token design (logbook `2026-08-28-ipc-adapter-and-tokens.md`, AD-1) explicitly defends against _forged arguments_, not against _malice in the same realm_. That entry's own revisit trigger is "when plugins move to Workers". Opening the app to third-party code is that trigger.

```mermaid
flowchart LR
    subgraph today["Today: one realm"]
        direction TB
        H1["host<br/>(holds every token)"]
        P1["plugin A"]
        P2["plugin B (malicious)"]
        T1["window.__TAURI_INTERNALS__"]
        H1 --> T1
        P1 --> T1
        P2 -. "can replace" .-> T1
    end
    subgraph proposed["Proposed: a realm per plugin"]
        direction TB
        H2["host (main realm)<br/>holds every token"]
        W1["Worker: plugin A<br/>no window, no tokens"]
        W2["Worker: plugin B<br/>no window, no tokens"]
        T2["window.__TAURI_INTERNALS__"]
        W1 -- "MessagePort" --> H2
        W2 -- "MessagePort" --> H2
        H2 --> T2
    end
```

---

## 3. Ways to run code we didn't write

| Option                                                             | Boundary                                                                            | Fits the contract?                                                                    | Cost                                                                                                                             | Precedent                                                                   |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **A. Same realm** (today)                                          | None                                                                                | Yes                                                                                   | Zero                                                                                                                             | Obsidian, which states plainly that it cannot restrict plugins              |
| **B. Web Worker per plugin**                                       | The browser's: a separate thread and a separate global, with no DOM and no `window` | **Yes.** It is what the contract was written for (JSON payloads, `Result`, no throws) | Moderate: an RPC shim on each side, a custom protocol, and CSP work                                                              | The plan already assumes it (`context.ts`, `boundary.ts`, logbook AD notes) |
| **C. B + SES `Compartment`** inside the Worker                     | B, plus no ambient globals at all                                                   | Yes                                                                                   | Small on top of B: one dependency in the worker shim only                                                                        | MetaMask Snaps (SES inside an isolated frame)                               |
| **D. WASM** (QuickJS or StarlingMonkey, run in wasmtime in `core`) | A VM with CPU (fuel) and memory limits                                              | Yes, via a generic `call(method, json)` export                                        | High: an author toolchain (ComponentizeJS is still experimental), driver calls crossing IPC twice, and a WIT interface to design | Figma (QuickJS in WASM, after escapes from its JS-level sandbox); Extism    |
| **E. Out-of-process** (Node or a native process)                   | An OS process, which constrains nothing                                             | Over a socket                                                                         | Moderate                                                                                                                         | Stream Deck, VS Code. Neither sandboxes; trust comes from the marketplace   |

**Recommendation: B now, with C as hardening, and D kept for native reach.**

- **B gives a real boundary at the cost the contract already budgeted for.** It is the browser's isolation, not a JavaScript trick, so a plugin in a Worker has no `window`, no `__TAURI_INTERNALS__` and no DOM. Every boundary discipline the contract enforces exists so that this move changes nothing for authors: JSON-only payloads, `Result` instead of exceptions, `activate(ctx) → exports`, and absent rather than façade capabilities.
- **The host keeps every token.** Today a plugin's `ctx` closes over its token. In B, the host side of each MessagePort maps the port to a plugin id and its token, and makes the IPC call itself. A plugin can't leak a token it never holds, which is stronger than today even for first-party plugins.
- **C is hardening, not the boundary.** Figma's experience is the warning here: the Realms shim, a same-realm JavaScript sandbox, had several escapes, so a JavaScript-level boundary alone is not enough. Inside a Worker, though, a Compartment strips ambient authority (`fetch`, timers, `importScripts`). That keeps "plugins never schedule" structurally true for code we didn't write, where today only ESLint and a source-reading test hold that line.
- **D stays where the 2026-08-30 design put it** (D-2: "the third-party path when a plugin needs more than the TypeScript surface"). This report narrows that wording rather than reversing it. A TypeScript plugin that needs only `http`, `secrets` and `store` gets B. A plugin that needs Bluetooth or HID gets D, or a first-party provider (D-1).
- **E is rejected for the reason §7 of that design gives**: a separate process holds everything the user holds, whatever its manifest says.

---

## 4. Gaps in the current codebase

Each gap below cites what was checked. They are grouped by the tier that first needs them.

### 4.1 Before anything (tiers 0–1)

| #   | Gap                                                                                                                                                                                                                                                                      | Where checked                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| G1  | **No LICENSE file.** `Cargo.toml` declares `license = "MIT"`, but no package.json declares one and there is no `LICENSE` in the repo. Without a licence file, a public repo is "all rights reserved" by default, so nobody may legally fork it or build on the contract. | repo root, `Cargo.toml`, `*/package.json` |
| G2  | **No CONTRIBUTING.md, SECURITY.md or plugin review checklist.** The README now has a plugin section, but nothing describes how a plugin PR is reviewed, what fixtures must be scrubbed, or how to report a vulnerability privately.                                      | repo root                                 |

### 4.2 An SDK authors can use outside the repo

| #   | Gap                                                                                                                                                                                                                                                                                                                                                                                                     | Where checked                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| G3  | **`@monkideck/plugin-api` is not publishable.** It is `"private": true`, and `exports` points at `./src/index.ts`, so it needs a build that emits `.d.ts` and `.js`, a real version and a changelog. Zero dependencies already holds, which is the hard part. The `@monkideck` npm scope also hasn't been claimed (not checked).                                                                        | `packages/plugin-api/package.json`                                             |
| G4  | **There is no testing kit authors can install.** `createMockTransport` lives in `@monkideck/host`, which brings zod, zustand, immer, `@tauri-apps/api` and a React peer. Extract it, plus a context factory, into `@monkideck/plugin-testing`. The 29-test conformance suite is written against `plugin-fake` specifically; a reusable `runConformance(driver, fixtures)` is what an author would want. | `packages/host/package.json`, `plugins/fake/src/__tests__/conformance.test.ts` |
| G5  | **The static checks can't be run outside this repo.** The plugin ESLint rules and `no-ambient-io.test.ts` work only inside it. Publish them as a `monkideck-plugin check` CLI that validates the manifest (the same zod schema the host uses) and scans for ambient I/O. For third-party code these checks are courtesy feedback; the sandbox is the enforcement.                                       | `eslint.config.js`, `packages/plugins/__tests__/`                              |
| G6  | **No template or bundling story.** Authors need a starter that produces one ESM file with its own dependencies bundled in. Because the contract is types plus one constant, a bundled plugin has no runtime dependency on the host at all, which is already true and worth keeping. `scripts/record-fixtures.ts` is hard-wired to Elgato and Hue.                                                       | `packages/plugin-api/src/version.ts`, `scripts/`                               |

### 4.3 Installing a plugin (tier 2)

| #   | Gap                                                                                                                                                                                                                                                                                                                                                         | Where checked                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| G7  | **The manifest has no plugin `version`, `author`, `license`, `homepage`, `entry` or bundle hash.** Every manifest object is a zod `strictObject`, so new fields need a host release. That is the right default; bundle them into one contract bump.                                                                                                         | `packages/host/src/manifest-schema.ts`          |
| G8  | **Discovery happens at build time only.** `discoverBundledPlugins` uses Vite's `import.meta.glob`. A `discoverInstalledPlugins()` reading `{appData}/plugins/` is the seam the loader was designed around; `loader.ts` should not need to change (logbook `2026-08-28-host-plugin-loader.md`).                                                              | `packages/host/src/discovery.ts`                |
| G9  | **`core` has nowhere to serve plugin files from.** It needs an install directory, list and read commands with path-traversal protection, and a custom URI scheme (e.g. `plugin://<id>/index.js`). The scheme serves bundles to Workers **with its own CSP header**. None exists.                                                                            | `src-tauri/src/`, `core/src/`                   |
| G10 | **Install requires a restart, or unsealing.** The capability table seals before any plugin is imported (AD-2). Installing without a restart would need additive grants through a privileged path the plugin realm can't reach. **Restart-to-install keeps the seal intact and should be the first cut.**                                                    | `core/src/runtime.rs`, ipc-adapter logbook AD-2 |
| G11 | **Uninstall can't clean up.** Store data is one JSON file per plugin, which is easy to delete. **Keychain entries can't be enumerated**: the `keyring` crate looks up by account name, so `core` would have to keep an index of the secret keys each plugin has written. Saved connections in the host store that name a removed plugin also need handling. | `core/src/transport/{store,secrets}.rs`         |
| G12 | **There's no Plugins screen.** Installed and refused plugins, enable and disable, install from a file or folder, and uninstall all need a home. Today refusals appear only as a banner on the panel.                                                                                                                                                        | `apps/desktop/src/App.tsx`                      |
| G13 | **There's no consent step.** At install, the user should see what the plugin asks for in plain language: which hosts and ports, whether it accepts invalid certificates, whether it uses the keychain. Snaps and browser extensions both do this; the data to show is already in the manifest.                                                              | n/a                                             |
| G14 | **Id precedence is undefined.** The loader refuses a duplicate id on a first-wins basis, ordered by directory name. Bundled plugins should win over installed ones, and first-party ids (`hue`, `elgato`, `fake`) should be reserved.                                                                                                                       | `packages/host/src/loader.ts`                   |

### 4.4 Isolation and enforcement (tier 2, the large part)

| #   | Gap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Where checked                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| G15 | **Plugins share one realm.** See section 2. The fix needs three parts: a Worker bootstrap shim that rebuilds `PluginContext` over a MessagePort; a host-side RPC proxy that holds the tokens; and `guardDriver` wrapping the proxy rather than the module.                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `packages/host/src/context.ts`, `boundary.ts`              |
| G16 | **Can a Worker reach Tauri IPC on its own? Unverified.** A Worker has no `__TAURI_INTERNALS__`. Tauri added an invoke key to stop sub-frames from posting IPC messages (GHSA-57fm-592m-34r7), but the advisory says nothing about Workers. **This needs a manual check on WebView2 before anything relies on it.**                                                                                                                                                                                                                                                                                                                                                                                                    | web search, section 8                                      |
| G17 | **The CSP has no `worker-src`.** Today it falls back to `script-src 'self'`. Per the HTML spec, a dedicated Worker loaded from a URL takes its CSP from **its own response headers**, while `blob:` and `data:` Workers inherit the page's policy, and the page's policy allows `ipc:`. So bundles should come from the custom scheme (G9) with `default-src 'none'`, which leaves the Worker no `fetch`, no WebSocket and no `importScripts`. Browser behaviour here has diverged historically (Firefox bug 1800890), so this needs testing on WebView2 too.                                                                                                                                                         | `src-tauri/tauri.conf.json`                                |
| G18 | **No deadline on driver calls.** `guardDriver` catches throws and bad shapes, but nothing times out a promise that never settles. Because the limiter allows one request per connection, a hung `readState` stalls that connection indefinitely. HTTP has a 30 s ceiling in `core`, but a plugin doesn't have to make a request in order to hang. Add a host-side deadline, and with Workers, a `terminate()` on runaway.                                                                                                                                                                                                                                                                                             | `packages/host/src/boundary.ts`, `coordinator/limiter.ts`  |
| G19 | **`ctx.http` itself is not rate-limited.** The coordinator throttles _driver calls_. A plugin can still issue unbounded `ctx.http.request`s inside one `applyState`, and with Worker timers it could issue them outside any driver call at all. `core` caps the timeout, the body size and the methods, but not the request rate. A per-plugin budget on the capability path is needed; the manifest `policy` block in the 2026-08-30 design §4.5 is the natural home.                                                                                                                                                                                                                                                | `core/src/transport/http.rs`                               |
| G20 | **Allowlist patterns reach the internet.** `*` matches any one label, so `*.*.*.*:9123` matches **every IPv4 address, public ones included, and any four-label hostname**. Hue's `*.*.*.*:443` with `accept-invalid-cert` is the same, minus certificate checks. That was acceptable for code we wrote; for third parties it is an exfiltration path. Two complementary fixes: **(a) connection-scoped grants**, where a plugin may reach only the host the user typed into its config form, which is the model users already assume; and **(b) a LAN-only constraint** enforced in `core` on the resolved address (private, link-local and `.local`), which must be checked at connect time to resist DNS rebinding. | `core/src/acl.rs` (segment matcher), both manifests        |
| G21 | **Plugin-supplied regexes are bounded but not sandboxed.** Config-form `pattern` matching is length-bounded (config-forms logbook AD-3), and that entry already says "when runtime-loadable, run the match in a Worker with a deadline".                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `docs/knowledges/2026-08-29-host-rendered-config-forms.md` |

### 4.5 Contract maturity

| #   | Gap                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G22 | **The device model only describes lights.** The agreed trigger for a real capability model is "device #3". Opening plugins to everyone invites devices #3 through #N at once: plugs, sensors, blinds. Publishing the contract before that refactor means the first wave of third-party plugins breaks when it lands. **Decide the capability model's shape before inviting authors widely**, even if it ships behind 0.x. |
| G23 | **The contract only flows one way.** It has no events, so a plugin can't be told anything; the providers and events design (2026-08-30) is unbuilt. Rooms add 0.2 (`uid`, `listGroups`). Every one of these is a contract change authors would absorb; under `0.x` that's allowed, but it should be signposted.                                                                                                           |

### 4.6 Distribution (tier 3, later)

Distribution needs bundle signing, a published index, update checks and a review process. Obsidian's model is a cheap starting point: a JSON list in a GitHub repo that points at releases whose versions match the manifest, with review at submission and automated scans after that. The app itself is also unsigned today (README, "Building a release").

---

## 5. What tier 2 looks like, end to end

```mermaid
sequenceDiagram
    participant U as User
    participant App as App (host, main realm)
    participant Core as core (Rust)
    participant W as Worker (plugin)

    U->>App: Plugins → Install from file
    App->>Core: plugin_install(zip)
    Note over Core: unpack to {appData}/plugins/{id}/{version}/<br/>verify bundle hash against the manifest
    Core-->>App: manifest
    App->>U: consent: "talks to the address you enter, port 8080;<br/>stores a secret in your keychain"
    U->>App: Allow → restart
    Note over App,Core: next launch: phases 1–2 unchanged<br/>(validate, grant, seal) for bundled + installed
    App->>W: new Worker("plugin://{id}/index.js")
    Note over W: served with CSP default-src 'none'
    W->>App: port: activate() → driver ids
    App->>W: port: readState(ref)
    W->>App: port: ctx.http.request(...)
    App->>Core: http_request(token held by the host, ...)
    Core-->>App: Ok(response)
    App-->>W: port: Ok(response)
    W-->>App: port: Ok(LightState)
```

The new components, in dependency order:

1. **Contract bump.** Manifest metadata (G7), decided together with the capability-model shape (G22).
2. **Worker runtime.** A worker shim (with an optional SES Compartment inside), an RPC proxy in the host, and call deadlines (G15, G18).
3. **Plugin protocol and CSP.** The custom scheme with a per-response CSP, and `worker-src` (G9, G17), verified on WebView2 along with G16.
4. **Allowlist v2.** Connection-scoped grants and LAN-only enforcement in `core`, plus a per-plugin HTTP budget (G19, G20).
5. **Install, uninstall and consent.** Install from file or folder, restart to install, a keychain index for cleanup, and the Plugins screen (G10–G14).
6. **SDK.** Publish `plugin-api` and `plugin-testing`, with a template and the `check` CLI (G3–G6). This can run in parallel with 2–5, and it is useful even before sideloading exists.

**First-party plugins should move into Workers too.** One loading path is worth more than a fast path, and moving them proves the Worker runtime against the two real drivers before any third-party code depends on it. It is the same reason `plugin-fake` exercised the contract first.

---

## 6. Suggested order

| Phase                     | Delivers                                                                    | Gaps closed      | Rough size                           |
| ------------------------- | --------------------------------------------------------------------------- | ---------------- | ------------------------------------ |
| **P0 — Make it legal**    | LICENSE, CONTRIBUTING (plugin guide and review checklist), SECURITY.md      | G1, G2           | Hours                                |
| **P1 — SDK**              | Published contract and testing kit, template repo, `check` CLI              | G3–G6            | Days                                 |
| **P2 — Contract settles** | Capability-model shape, manifest metadata, rooms 0.2 folded in              | G7, G22          | A design cycle                       |
| **P3 — Isolation**        | Workers for every plugin, host-held tokens, deadlines, plugin protocol, CSP | G15–G18, G21     | The largest piece; a plan of its own |
| **P4 — Sideload**         | Allowlist v2, HTTP budget, install, uninstall, consent, Plugins screen      | G9–G14, G19, G20 | A plan of its own                    |
| **P5 — Index**            | Signing, community list, updates                                            | 4.6              | Later                                |

P0 and P1 already enable tiers 0 and 1: anyone can build, test and contribute a plugin. **P3 is the gate for tier 2.** Nothing should load code we didn't ship until P3 is in place, however convenient a "developer mode" flag would be. A flag that is off by default still leaves the hole in place for the people who turn it on, and those are exactly the people downloading other people's plugins.

---

## 7. Decisions open

1. **Licence.** MIT across the repo, matching `Cargo.toml`? Or MIT/Apache-2.0 dual-licensed for the SDK packages, which is common in the Rust world and gives a patent grant?
2. **When to publish the contract.** Publish `0.x` now, labelled unstable, so authors can experiment while it changes? Or wait for P2 so the first plugins don't break?
3. **Allowlist model for third parties.** Connection-scoped grants only (the plugin may talk to the address the user typed), LAN-only patterns, or both? Should internet hosts be allowed at all, and if so with what consent wording?
4. **Worker now, WASM for native reach.** This narrows the wording of D-2 in the 2026-08-30 design rather than overturning it. Confirm, or keep WASM as the only third-party path.
5. **Will first-party plugins move to Workers as well?** The recommendation is yes (section 5).

---

## 8. Sources

**Code read for this report:** `packages/plugin-api/src/*`, `packages/host/src/{discovery,loader,boundary,context,manifest-schema}.ts`, `packages/host/package.json`, `core/src/acl.rs`, `core/src/transport/{http,store,secrets}.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, and `node_modules/@tauri-apps/api/core.js` (2.11.1).

**Earlier project documents:** `docs/plans/2026-08-28-monkideck-architecture-design.md` (VS Code model, "first-party now, runtime-loadable later"); `docs/plans/2026-08-30-system-integration-and-wasm-design.md` (D-1–D-3, §4.5 policy, §7 native plugins rejected); `docs/knowledges/2026-08-28-ipc-adapter-and-tokens.md` (AD-1 and AD-2 revisit triggers); `docs/knowledges/2026-08-28-host-plugin-loader.md`; `docs/knowledges/2026-08-29-host-rendered-config-forms.md` (AD-3).

**External sources:**

- Figma: [How to build a plugin system on the web and also sleep well at night](https://www.figma.com/blog/how-we-built-the-figma-plugin-system/) and [An update on plugin security](https://www.figma.com/blog/an-update-on-plugin-security/). These cover the Realms shim escapes and the move to QuickJS in WASM.
- MetaMask Snaps: [security guidelines](https://docs.metamask.io/snaps/concepts/security-guidelines) (manifest permissions, least authority), the [Least Authority audit report](https://leastauthority.com/metamask_snaps_final_audit_report_least_authority) and [OtterSec's "playing in the sand"](https://osec.io/blog/metamask-snaps) (SES in an isolated execution environment, manifest shasum).
- SES / Hardened JavaScript: [endojs/endo `ses` README](https://github.com/endojs/endo/blob/HEAD/packages/ses/README.md). Compartments start with no ambient authority and are given only their endowments.
- Tauri: [GHSA-57fm-592m-34r7](https://github.com/advisories/GHSA-57fm-592m-34r7), the invoke key that blocks IPC from sub-frames. It doesn't mention Workers.
- Worker CSP: the [HTML spec, "initialize worker policy container"](https://html.spec.whatwg.org/#initialize-worker-policy-container); the [Chromium change "Fix dedicated worker inheritance"](https://chromium.googlesource.com/chromium/src/+/f7c475b89dc0281b63133497efefa6b6cc007c64); and [Firefox bug 1800890](https://bugzil.la/1800890), where `connect-src` was not applied to WebSockets opened inside a worker.
- WASM: [ComponentizeJS](https://github.com/bytecodealliance/componentizejs) (experimental), the [Component Model JavaScript tooling guide](https://component-model.bytecodealliance.org/language-support/building-a-simple-component/javascript.html), and [Extism](https://github.com/extism/extism) with its [JS PDK](https://extism.org/docs/write-a-plugin/js-pdk/), which is QuickJS-based, has no `fetch`, and gives the host control of HTTP.
- Obsidian: [Plugin security](https://obsidian.md/help/plugin-security) (no sandbox, by its own account) and [Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin) (a `community-plugins.json` list with GitHub releases).
- Stream Deck: [SDK plugin architecture](https://docs.elgato.com/sdk/plugins/architecture). It runs a Node.js backend process with a Chromium property inspector, and there is no sandbox.
