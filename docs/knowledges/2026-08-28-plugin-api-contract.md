# The plugin contract: `@monkideck/plugin-api`

**Date:** 2026-08-28
**Covers:** v0 plan task 3 (SG-1)
**Status:** complete

---

## 1. Why this is the most important file in the project

Every later task either follows from this contract or fights it. The drivers, the host registry, the coordinator, the config UI and the eventual runtime loader are all shaped by decisions made here, and none of them can rescue a bad one — a contract mistake propagates into every implementation written against it.

So the work was done in a particular order: settle what a plugin _is allowed to do_ before writing anything that does it. There is no device code in this package, no HTTP, no validation, and almost no runtime code at all. It is 8 files of types and one string constant.

The governing idea is stated in the design doc and worth restating, because most of the decisions below are consequences of it: **the contract is written as though plugins were already remote.** They are not — in v0 they share the webview realm with the host and could reach anything. The contract pretends otherwise so that the day they do not, nothing here has to change.

---

## 2. The shape of it

```
packages/plugin-api/src/
├─ index.ts          barrel — one runtime export, the rest types
├─ version.ts        PLUGIN_API_VERSION, the only runtime value
├─ json.ts           JsonValue + IsSerialisable<T> compile-time check
├─ errors.ts         the five error kinds + Result<T, E>
├─ manifest.ts       PluginManifest, capabilities, TLS policy
├─ context.ts        PluginContext — what a plugin may touch
├─ state.ts          LightState, DeviceSupports, DriverDevice, DeviceDescriptor
├─ config-schema.ts  declarative setup steps the host renders
└─ driver.ts         DriverPlugin, ConnectOutcome, module lifecycle
```

### 2.1 What a plugin can touch

```mermaid
graph TB
    subgraph plugin["a driver, in the webview realm"]
        D["DriverPlugin<br/>connect · listDevices<br/>readState · applyState"]
    end
    subgraph ctx["PluginContext — the ONLY way out"]
        H["http.request"]
        S["secrets.get/set/delete"]
        ST["store.get/set/delete"]
        L["log"]
    end
    subgraph denied["not reachable"]
        X1["fetch"]
        X2["setInterval / setTimeout"]
        X3["localStorage"]
        X4["the host, the UI, @tauri-apps"]
    end
    D --> H
    D --> S
    D --> ST
    D --> L
    D -.->|"lint error"| X1
    D -.->|"lint error"| X2
    D -.->|"lint error"| X3
    D -.->|"lint error"| X4

    H --> R["Rust core: allowlist + TLS policy"]
    S --> K["OS keychain"]
    ST --> J["namespaced JSON"]

    style ctx fill:#1a365d,color:#fff
    style denied fill:#7f1d1d,color:#fff
```

Four capability groups. Not five — see AD-1.

### 2.2 Connection setup, and how pairing works without a timer

The Hue bridge requires a physical button press before it will issue an application key. That is inherently a wait, and a wait normally implies a timer. Giving plugins a timer would undermine host-owned rate limiting, so the flow is inverted: the plugin never waits, it just answers "not yet" when asked.

```mermaid
sequenceDiagram
    participant U as User
    participant Host as host (drives the loop)
    participant D as driver
    participant B as Hue bridge

    Host->>D: read configSchema
    D-->>Host: steps: [form(bridge IP), awaitAction(pollIntervalMs, timeoutMs)]
    Host->>U: render form in Radix
    U-->>Host: 192.168.x.x
    Host->>U: "Press the button on your bridge"

    loop every pollIntervalMs, until timeoutMs
        Host->>D: connect(config)
        D->>B: POST /api  (request application key)
        alt button not pressed yet
            B-->>D: link button not pressed
            D-->>Host: Ok({ status: "pending", reason })
            Note over Host: keep asking
        else pressed
            B-->>D: application key
            D->>D: ctx.secrets.set(appKey)
            D-->>Host: Ok({ status: "connected", connectionId, devices })
            Note over Host: stop
        else wrong IP / unreachable
            D-->>Host: Err({ kind: "transport" })
            Note over Host: stop immediately
        end
    end
```

The three-way outcome matters. `pending` means keep asking; `Err` stops the loop at once, so a mistyped IP address does not make the user watch a 60-second countdown before being told.

### 2.3 The error model

```mermaid
graph LR
    E["PluginError.kind"] --> T["transport<br/><i>request did not complete</i>"]
    E --> A["auth<br/><i>credential rejected</i>"]
    E --> DV["device<br/><i>device reported failure</i>"]
    E --> C["capability-denied<br/><i>manifest does not grant it</i>"]
    E --> CT["contract<br/><i>plugin misbehaved</i>"]

    T --> RT["host: backoff + retry, mark offline"]
    A --> RA["host: prompt re-pairing"]
    DV --> RD["host: show the message"]
    C --> RC["host: LOUD in dev — always a manifest bug"]
    CT --> RCT["host: fault the connection"]
```

Each kind exists because the host must do something different with it. That only works if the kind survives the trip, which is why the contract returns `Result` rather than throwing — see AD-2.

One subtlety that will bite whoever writes the drivers: **`http.request` returns `Ok` for a 401 or a 500.** Only a failure to _complete_ — DNS, refused connection, timeout, TLS — is an `Err`. The transport cannot know what a status means: Hue answers 403 when an application key has been revoked (an `auth` problem worth prompting re-pairing for), Elgato answers 404 for an unknown endpoint (a `device` problem). Classifying status codes is the driver's job because only the driver knows the device.

---

## 3. What was verified

Both directions, for every guard. A rule nobody has watched reject anything is decoration.

| Check                                                   | Result                                              |
| ------------------------------------------------------- | --------------------------------------------------- |
| `pnpm typecheck`                                        | PASS                                                |
| `pnpm test`                                             | 8 passed                                            |
| `pnpm lint`                                             | PASS                                                |
| 9 negative `@ts-expect-error` serialisability cases     | all error as required (see below)                   |
| 20 positive payload serialisability assertions          | all pass                                            |
| plugin-api imports `@monkideck/host`                    | **lint fails**                                      |
| plugin-api imports `@tauri-apps/api/core`               | **lint fails**                                      |
| plugin-api imports `node:fs`                            | **lint fails**                                      |
| plugin-api imports `zod`                                | lint passes (known gap) → **structural test fails** |
| a driver calls `fetch` / `setInterval` / `localStorage` | **lint fails, 3 errors**                            |
| a driver imports `@monkideck/host`                      | **lint fails**                                      |
| the UI imports a driver                                 | **lint fails**                                      |

### 3.1 The typecheck result is stronger than it looks

`@ts-expect-error` is itself checked: if the following line does _not_ error, TypeScript reports `Unused '@ts-expect-error' directive`. So a clean `pnpm typecheck` proves all nine negative cases genuinely fail — `Date`, `Map`, `Set`, a method, `Error`, `bigint`, a nested `Date`, and two malformed `LightColor` values.

That makes the test self-validating. If someone weakens `IsSerialisable` into a no-op, the negatives stop erroring and typecheck breaks. Without those negatives, a checker that returned `true` for everything would look identically healthy.

### 3.2 Two enforcement layers, because neither suffices

The plan asked for an ESLint rule that fails on imports from `host`, `ui`, `apps/*` or `@tauri-apps/*`. That works and is verified. The stronger goal — _zero dependencies at all_ — turned out to be inexpressible in ESLint.

A broad pattern was tried: block `*`, `*/*`, `@*/*`. It produced 19 errors on the package's **own relative imports**. ESLint normalises an import source before matching, so `./json.js` is tested as `json.js`, and any pattern broad enough to catch `zod` also catches `json.js`. A character-class attempt (`[A-Za-z]*`) failed the same way for the same reason.

So the layers were split by what each does well:

| Layer                          | Enforces                                                                                                    | Why here                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| ESLint `no-restricted-imports` | the named boundaries: host, ui, desktop, `@tauri-apps/*`, Node built-ins                                    | precise, good error messages, fails fast in the editor                                                  |
| A test reading the sources     | _every_ import specifier starts with `.`, and package.json declares no `dependencies` or `peerDependencies` | expresses what patterns cannot; also guards the walker against finding zero files and passing vacuously |

Probe 4 is the demonstration: adding `import { z } from "zod"` passes lint and fails the test. Both layers were needed to catch everything, and knowing _which_ layer catches what is why they are documented rather than merely present.

### 3.3 A runtime-surface test

```ts
const runtimeExports = Object.keys(await import("../index.js"));
expect(runtimeExports).toEqual(["PLUGIN_API_VERSION"]);
```

Types erase, so whatever remains is real emitted code. This keeps "no behaviour in the contract" checkable rather than aspirational: the day someone adds a convenience helper, this test fails and the decision has to be made deliberately.

---

## 4. Architectural decisions

### AD-1 — There is no timer capability

**Decided:** `PluginContext` grants four capability groups (`http`, `secrets`, `store`, `log`). The planned `timer.schedule` was dropped.

**Alternatives:** ship `timer.schedule` as planned; or give plugins a `sleep(ms)` helper.

**Why this won:** polling, debounce, backoff and rate limiting are host-owned by design — the Hue bridge tolerates roughly ten light commands per second, and one throttle in one place is the entire reason plugins do not own I/O. Auditing what a plugin might legitimately need a timer for left exactly one case: waiting for the Hue link button. Modelling that as the host driving an `awaitAction` step against `ConnectOutcome: "pending"` covers it completely, and is _better_ than a plugin loop because the host can show progress, enforce the timeout, and cancel.

The deeper reason is that a capability which does not exist cannot be misused. With a timer in the context, "plugins must not schedule work" is a rule someone has to remember and a reviewer has to catch. Without one, it is a property of the system.

**Revisit if:** a device needs a genuine subscription rather than a wait — Hue's SSE event stream is the candidate. That is a _subscribe_ capability with host-managed lifecycle, not a timer, and should be designed as such rather than by reintroducing scheduling.

**Consequence accepted:** the design doc and the v0 plan both listed five calls, and both have been amended with a pointer here rather than quietly corrected.

### AD-2 — `Result<T, PluginError>` everywhere, not exceptions

**Decided:** every fallible contract operation returns `Result`.

**Alternatives:** throw typed errors; throw plain `Error`s and let the host classify by message.

**Why this won:** three independent reasons, any one of which would be sufficient.

1. TypeScript types `catch` as `unknown`. Recovering the error kind needs an unsafe narrowing step at every call site, and nothing verifies it.
2. A thrown `Error` does not survive `structuredClone`. The moment plugins move to a Worker, everything except `message` is lost — including the kind the whole five-kind taxonomy exists to convey. The contract would degrade silently at exactly the boundary it was designed for.
3. For LAN hardware, "the device is unplugged" is the _normal_ case. Modelling the common outcome as an exception invites callers to forget it, and forgetting it in a device controller means a UI that hangs on `pending` forever.

It also mirrors `monkideck-core`, so `Result` holds from the webview down through IPC to `reqwest`.

**Cost accepted:** more verbose than throwing, and no helper functions to reduce that, since this package ships no runtime code. Drivers write `{ ok: false, error: {...} }` literals.

**Revisit:** unlikely. If verbosity becomes a real problem the answer is helpers in `packages/host` for host-side code, not runtime code here.

### AD-3 — `LightColor` is a discriminated union

**Decided:** `{ mode: "ct"; kelvin } | { mode: "hsv"; h; s; v }`.

**Alternatives:** the design doc's sketch — optional `kelvin` and optional `hsv` side by side.

**Why this won:** a light is in colour-temperature mode or colour mode, never both. Optional fields make "both present" _representable_, which leaves `applyState` with no defined answer for which one wins — an ambiguity that would have to be documented, then remembered, then eventually violated. The union deletes the question. Two `@ts-expect-error` cases in the test pin it shut.

Kelvin rather than mired/mirek, and HSV rather than CIE xy, for the same reason in both cases: the conversion belongs in the driver that knows its own hardware. Devices disagree on units _and_ direction — mired and mirek are reciprocal, so a slider built on them runs backwards — and xy cannot be interpreted without a per-bulb gamut.

**Revisit at:** device #3, alongside the capability-model refactor.

### AD-4 — `DriverDevice` and `DeviceDescriptor` are separate types

**Decided:** drivers return a connection-scoped `key`; the host composes the globally unique `id`.

**Alternatives:** one type with an optional `id`; or drivers generate global ids.

**Why this won:** global uniqueness spans plugins, so it is not knowable by a plugin. A driver that invents a global id will eventually collide with another plugin's, and the failure will look like a UI bug. Two types cost one extra name and make the ownership obvious.

### AD-5 — Config UI is a declarative schema the host renders

**Decided:** plugins describe fields and steps; the host renders them with its own Radix components.

**Alternatives:** the Stream Deck model — a plugin-supplied HTML "Property Inspector".

**Why this won:** Stream Deck's _insight_ is correct and is kept — the host cannot know what pairing looks like, because "type an IP" and "press the button while I poll" have nothing in common. Its _implementation_ is wrong here and gets worse as plugins approach runtime loading: plugin-authored HTML needs a UI sandbox, escapes the design system, and cannot be tested without rendering a plugin's markup. A schema keeps the insight and drops all three costs — a plugin literally cannot break the visual language.

Secret-typed fields are deliberately **absent** from the config object handed to `connect`; they go straight to the keychain. A plugin cannot accidentally persist a credential it never receives.

### AD-6 — Lifecycle on the module, behaviour on the driver

**Decided:** the module exports `activate(ctx)` / `deactivate()`; drivers carry only device behaviour.

**Alternatives:** the plan's sketch, which put `activate`/`deactivate` on `DriverPlugin`.

**Why this won:** a plugin may contribute several drivers, and activation happens once. Merging them gives a two-driver plugin two activation points and an undefined ordering. This is also the VS Code shape the design already chose.

### AD-7 — One runtime export, and a test that keeps it at one

**Decided:** `PLUGIN_API_VERSION` is the only runtime value.

**Alternatives:** pure types with the version duplicated in the host; or a small set of helpers (`ok()`, `err()`, `isOk()`).

**Why this won:** the host must compare a plugin's `apiVersion` against the version it implements. Putting that number anywhere but next to the contract guarantees drift. One string breaks neither "no dependencies" nor "no behaviour".

Helpers were refused because they change what the package _is_. The moment it contains logic, every runtime-loaded plugin has to agree on which copy of that logic it runs against, and a types-only contract that costs nothing to share becomes a versioned runtime dependency. The `Object.keys` test exists to make that boundary hold under pressure.

### AD-8 — Serialisability applies to payloads, not to RPC surfaces

**Decided:** `IsSerialisable` is asserted over manifests, config, state, errors, HTTP request/response and outcomes — explicitly _not_ over `PluginContext` or `DriverPlugin`.

**Why:** a driver is behaviour; an object whose purpose is to hold methods cannot be serialised, and demanding it be would make the rule incoherent. The correct framing is the Language Server Protocol's: the _interfaces_ become proxies when they cross a realm, and their _arguments and results_ become messages. So those must be serialisable, and they are checked. Recorded as a decision because "everything crossing the boundary is JSON-serialisable" is stated flatly in the design doc and reads, wrongly, as including the interfaces.

---

## 5. Deliberately not built

| Not here                              | Where it belongs                                                                                                                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manifest validation (zod)             | `packages/host` — task 5. This package cannot take dependencies, and `as PluginManifest` on untrusted input is a lie the compiler accepts.                                                      |
| Allowlist pattern syntax and matching | `monkideck-core` — task 6. The matcher and its tests belong together, and only Rust is positioned to _enforce_ it; a webview-side check would be advice.                                        |
| Any `Result` helper functions         | nowhere, for now — see AD-7.                                                                                                                                                                    |
| Binary HTTP bodies                    | deferred. Both launch devices speak JSON; Hue's SSE stream and image transfer are the candidates and both are out of v0.                                                                        |
| `mdns` capability                     | reserved slot only. The host **rejects** a manifest declaring it rather than granting nothing — a capability that appears to work but does not is the failure this avoids.                      |
| `bluetooth` capability                | reserved slot only, added 2026-08-30 for the same reason as `mdns` — and with its _shape_ left open too, because the transport is undecided. See `2026-08-30-reserved-bluetooth-capability.md`. |
| A `subscribe` capability              | phase 2 at the earliest, if Hue SSE lands. Explicitly _not_ a timer (AD-1).                                                                                                                     |

---

## 6. References

### Consulted

- Microsoft, _VS Code Extension API_ — https://code.visualstudio.com/api — contribution points, activation, and the extension-host split that AD-6 follows
- Microsoft, _Language Server Protocol specification_ — https://microsoft.github.io/language-server-protocol/ — the interface-versus-payload distinction behind AD-8
- Elgato, _Stream Deck SDK_ — https://docs.elgato.com/streamdeck/sdk/introduction/getting-started — the Property Inspector model weighed and rejected in AD-5
- Home Assistant, _Entity and light integration docs_ — https://developers.home-assistant.io/docs/core/entity/light — `supported_color_modes` and the config-flow model that remains the reference design for the eventual capability refactor
- Philips Hue, _developer documentation_ — https://developers.meethue.com/ — application key issuance, the link-button flow, and CLIP v2 resource shapes behind AD-3 and §2.2
- TypeScript, _Handbook — conditional and mapped types_ — https://www.typescriptlang.org/docs/handbook/2/conditional-types.html — the recursive walk in `IsSerialisable`
- TypeScript release notes on `@ts-expect-error` — https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-9.html — the self-validating property in §3.1
- ESLint, _no-restricted-imports_ — https://eslint.org/docs/latest/rules/no-restricted-imports — including the pattern-normalisation behaviour that forced the two-layer split in §3.2
- MDN, _structuredClone_ — https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone — what actually survives a realm boundary, behind AD-2 and the `Date` exclusion

### Background reading

- Martin Kleppmann, _Designing Data-Intensive Applications_, ch. 4 ("Encoding and Evolution") — schema evolution, forward and backward compatibility. The `contributes`-as-a-map decision and the `MAJOR.MINOR` policy are both straight applications of that chapter.
- Titus Winters et al., _Software Engineering at Google_, ch. 24 ("Large-Scale Changes") and the API-design chapters — why a contract's cost is dominated by how hard it is to change once implementations exist.
- Scott Wlaschin, _Domain Modeling Made Functional_ — making illegal states unrepresentable, which is precisely the argument in AD-3.

---

## 7. What the next entry should cover

Task 4, `plugin-fake` — the first real implementation of this contract, and therefore its first honest test. Two things to watch for, because they are the signals that a contract decision was wrong rather than merely unfamiliar:

1. Anywhere the fake driver has to work _around_ the contract rather than _with_ it.
2. Whether `Result` literals are tolerable to write by hand at volume. If they are not, AD-7 deserves reopening — but with host-side helpers, not runtime code in this package.
