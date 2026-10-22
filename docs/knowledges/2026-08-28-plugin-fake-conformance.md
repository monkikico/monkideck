# `plugin-fake`: the contract's first honest test

**Date:** 2026-08-28
**Covers:** v0 plan task 4
**Status:** complete

---

## 1. What this was for

`plugin-fake` has two jobs, and they pull in different directions often enough to be worth naming separately.

**Conformance.** It is the first real implementation of `@monkideck/plugin-api`, so it is the first thing capable of telling us whether the contract is implementable. A contract reviewed on its own always looks fine; a contract someone has written code against does not. The previous entry ended with a specific instruction to watch for _anywhere the fake driver has to work around the contract rather than with it_ — §3 records what that turned up.

**UI fixture.** The control panel (task 13) is built against this, so the panel can be finished before either real driver exists, and so `pending`, `offline` and `faulted` states can be triggered on demand rather than by unplugging hardware.

It has no network, no hardware, and imports nothing but the contract.

---

## 2. What was built

```
packages/plugins/fake/
├─ manifest.json                    declares store + secrets, NOT http
├─ package.json                     one dependency: @monkideck/plugin-api
└─ src/
   ├─ index.ts                      the driver
   └─ __tests__/
      ├─ mock-context.ts            hand-built PluginContext
      └─ conformance.test.ts        41 assertions
```

### 2.1 Three devices, covering every shape the thin model can express

```mermaid
graph TB
    subgraph conn["one connection, deviceCount = 3 (bridge-shaped)"]
        D1["dimmer<br/>brightness: true<br/>ct: —<br/>color: false"]
        D2["warm<br/>brightness: true<br/>ct: 2900–7000K<br/>color: false"]
        D3["rgb<br/>brightness: true<br/>ct: 2000–6500K<br/>color: true"]
    end
    subgraph single["deviceCount = 1 (Elgato-shaped)"]
        S1["dimmer only"]
    end
```

`deviceCount` is the topology knob, and expressing it as a **count** rather than a named mode was deliberate: the count _is_ the difference between a Key Light and a Hue bridge, so a named enum would add a concept without adding information. It also avoided introducing a `select` variant to `ConfigField` that nothing else in the project needs yet — a small YAGNI win, recorded because it was a near miss.

`warm` mirrors an Elgato Key Light's real capability set: brightness and colour temperature, no colour. That gives the UI a genuine "device with a CT slider and no colour picker" case rather than a hypothetical one.

### 2.2 Pairing without a clock

The Hue bridge needs a physical button press before it issues a credential. The fake reproduces that shape — and does it by **counting attempts, not measuring time**:

```mermaid
sequenceDiagram
    participant Host as host (drives the loop)
    participant F as plugin-fake

    Note over Host: awaitAction step, pollIntervalMs = 500
    Host->>F: connect({ pendingAttempts: 2 })
    F-->>Host: Ok({ status: "pending", reason: "attempt 1 of 2" })
    Host->>F: connect(same config)
    F-->>Host: Ok({ status: "pending", reason: "attempt 2 of 2" })
    Host->>F: connect(same config)
    F->>F: ctx.secrets.set("pairing-token", …)
    F-->>Host: Ok({ status: "connected", connectionId, devices })
```

Attempts are tracked against a stable signature of the config, so repeated `connect` calls during one `awaitAction` step are recognised as the same sequence. Nothing in the plugin schedules or waits.

### 2.3 It behaves like a device, not like a mock

The contract says `applyState` returns _the device's own view_ of its state, not an echo of the patch. Honouring that is what lets the host reconcile an optimistic update against reality, so the fake actually implements it:

| Patch                                  | Device            | Result                          |
| -------------------------------------- | ----------------- | ------------------------------- |
| `brightness: 5`                        | dimmer            | clamped to `1`                  |
| `color: { mode: "ct", kelvin: 99000 }` | warm (2900–7000K) | clamped to `7000`               |
| `color: { mode: "hsv", … }`            | warm (no colour)  | `Err` kind `device`, status 400 |
| `color: { mode: "ct", … }`             | dimmer (no CT)    | `Err` kind `device`, status 400 |

Clamping rather than rejecting matters: real lights clamp, and a UI that shows the requested value instead of the achieved one lies to the user.

### 2.4 Least privilege, demonstrated

The manifest declares `store` and `secrets` and **not** `http`. A synthetic device has no network, so granting HTTP would hand it a capability it has no use for. The mock context honours that by leaving `ctx.http` undefined, and a test asserts it — so the capability model is exercised rather than merely described.

---

## 3. What the implementation taught us about the contract

This is the part worth reading. Both findings are contract issues that only an implementation could surface.

### 3.1 `JsonValue` rejected every payload with an optional field — a real bug

The first attempt to persist device state failed to compile:

```ts
await ctx.store.set(key, snapshot); // snapshot: Record<string, LightState>
```

`LightState.color` is optional, so its type is `LightColor | undefined`. `JsonValue`'s object branch was `{ readonly [k: string]: JsonValue }`, and `undefined` is not a `JsonValue` — so `LightState` was not a valid store value. Neither was `PluginError` (optional `retryable`, `status`, `detail`), nor `HttpRequest` (optional `headers`, `body`), nor most of the contract.

**A contract whose own payload types cannot be passed to its own store is broken**, and nothing in task 3 could have revealed it: every type checked fine in isolation, and `IsSerialisable` passed because its mapped walk strips optionality with `-?` before recursing. Only using the API caught it.

Fixed by widening the object branch to `{ readonly [k: string]: JsonValue | undefined }`, which is also the more accurate model — `JSON.stringify` drops undefined properties, and that is exactly what an absent optional field means. The fix does not weaken the check: `Date`, `Map`, `Set` and functions are still not assignable, and the nine negative `@ts-expect-error` cases in `contract.test.ts` still error, which `pnpm typecheck` proves by reporting unused directives if they do not.

### 3.2 "Simulate latency" collided with "plugins may not schedule"

The plan asked this driver to simulate latency. The obvious implementation is `setTimeout`, which is a lint error under `packages/plugins/**` — because polling, debounce, backoff and rate limiting are host-owned, and a driver that schedules its own work bypasses the coordinator.

Three options were available: carve out a lint exception for the fake, weaken the invariant, or invert the dependency.

**Inverting it was strictly better than the implementation the plan implied.** `createFakeDriver(ctx, delay)` takes the delay function as an argument; the file never names a timer. The default is instant, so:

- every test is deterministic with no fake timers and no real waiting,
- a test can _assert on the requested delay_ rather than observe elapsed time (`expect(waited).toEqual([250])`),
- a UI harness can pass a real `setTimeout` wrapper from outside the plugin boundary, where scheduling is legitimate.

A constraint that at first looked like an obstacle produced a cleaner design. That is the strongest evidence so far that the no-scheduling invariant is worth keeping — and worth noting that the _rule_ did the work here, not a reviewer.

### 3.3 What did not need changing

Equally worth recording, since the point of a conformance driver is to find problems:

- **`Result` literals were fine to write by hand.** The previous entry flagged this as the thing that would justify reopening AD-7 (no runtime helpers). Across a full driver the verbosity never became annoying; `{ ok: true, value }` reads as well as `return value`. AD-7 stands.
- **The `LightColor` discriminated union caused no friction** and made `applyPatch` obviously exhaustive.
- **`ConnectOutcome`'s three-way shape** (`connected` / `pending` / `Err`) was exactly what the pairing flow needed. No fourth case wanted.
- **`DriverDevice` vs `DeviceDescriptor`** never came up, which is the desired outcome — the driver simply never needed a global id.

---

## 4. What was verified

| Check                                        | Result                                             |
| -------------------------------------------- | -------------------------------------------------- |
| `pnpm test`                                  | **41 passed** (3 files)                            |
| `pnpm typecheck`                             | PASS                                               |
| `pnpm lint`                                  | PASS                                               |
| `cargo test -p monkideck-core`               | 4 passed                                           |
| `pnpm build`                                 | 121ms                                              |
| secret scan (25 staged files)                | clean                                              |
| plugin lint rules active on the fake package | verified — `fetch` and `setInterval` both rejected |

Coverage of the acceptance criteria: three devices across all `supports` permutations · latency simulated (injected) · all five error kinds injectable, on each of four operations · both topologies · full lifecycle against a hand-built mock context · imports only the contract, asserted structurally.

### 4.1 Mutation testing, because 41 green ticks prove nothing on their own

A suite that passes on the first run is as likely to be vacuous as correct. Four deliberate mutations were introduced to check the tests have teeth:

| Mutation                                 | Caught by                                              | Result               |
| ---------------------------------------- | ------------------------------------------------------ | -------------------- |
| Removed brightness clamping              | _returns what the device did, not an echo_             | 1 failed / 40 passed |
| Stopped refusing unsupported colour mode | _refuses a mode the device does not support_           | 1 failed / 40 passed |
| Skipped store persistence                | _persists state across a reconnect_                    | 1 failed / 40 passed |
| Also wrote the credential to the store   | _writes its credential to secrets, never to the store_ | 1 failed / 40 passed |

Each mutation was caught by exactly one test, and the one you would expect. Restoring the file returned the suite to 41 green.

One test was also strengthened after review. _"Persists state across a reconnect"_ originally worked because two driver instances happened to allocate the same connection id, so a change to the id scheme would have silently stopped it testing persistence. It now asserts the value is in the backing store _and_ asserts the id match explicitly, so that dependency fails loudly instead of quietly.

---

## 5. Architectural decisions

### AD-1 — Latency is injected, not scheduled

**Decided:** `createFakeDriver(ctx, delay?)`. Default instant.

**Alternatives:** `setTimeout` with a lint exception for the fake package; drop latency simulation.

**Why this won:** see §3.2. It keeps the no-scheduling invariant intact with no exception to explain, makes tests deterministic by default, and lets tests assert the _requested_ delay rather than wait for it. The lint rule that appeared to be in the way produced the better design.

**Revisit if:** a real driver needs a genuine wait. It should not — `ConnectOutcome: "pending"` covers device confirmation, and everything else is the coordinator's job.

### AD-2 — `deviceCount` as a number, not a named topology mode

**Decided:** `deviceCount: 1..3` drives the topology.

**Alternatives:** `topology: "single" | "bridge"`, which would have required adding a `select` field to `ConfigField`.

**Why this won:** the count is the actual difference between the two device shapes, so a name adds a concept without adding information. It also avoided widening the contract's field types for a case only the fake has. If a real driver later needs an enumerated choice, `select` should be added then, driven by that need.

### AD-3 — The fake exercises `store`, `secrets` and `log`, and deliberately not `http`

**Decided:** manifest grants `store` + `secrets` only.

**Why:** a conformance driver that only implements `DriverPlugin` tests half the contract. Using the context proves `PluginContext` is usable and gives the mock a reason to implement it properly. Omitting `http` is least privilege _and_ a test of it — `ctx.http` is asserted undefined, so the capability model is demonstrated rather than assumed.

### AD-4 — The mock context is hand-written and lives under `__tests__`

**Decided:** hand-built, in the fake package's test directory, not exported.

**Alternatives:** a mocking library; or a shared `@monkideck/testing` package.

**Why this won:** the point is to discover whether the contract is implementable _by hand_, since `packages/host` must implement this surface for real — anything awkward here would have been awkward there. Nothing was. Keeping it unexported avoids creating an API surface before a second consumer exists; task 5 should promote it to `packages/host` if it needs it, since a plugin package is the wrong home for shared test infrastructure.

The mock also implements two behaviours a naive stub would skip, because both are load-bearing: real per-plugin key namespacing, and the ~2560-byte keychain limit failing loudly rather than truncating.

---

## 6. References

### Consulted

- Philips Hue, _developer documentation_ — https://developers.meethue.com/ — the link-button pairing flow reproduced in §2.2, and the bridge-as-one-connection-many-lights topology
- Elgato, _Key Light control API_ (community-documented local HTTP interface on port 9123) — the brightness + colour-temperature-only capability set modelled by the `warm` device
- Home Assistant, _light entity_ — https://developers.home-assistant.io/docs/core/entity/light — clamping-not-rejecting, and reporting achieved state rather than requested state
- Vitest — https://vitest.dev/ — suite structure and `expect` semantics
- ESLint, _no-restricted-globals_ — https://eslint.org/docs/latest/rules/no-restricted-globals — the rule that forced AD-1

### Background reading

- Michael Feathers, _Working Effectively with Legacy Code_ — dependency injection as a seam for testability; AD-1 is that idea applied to a clock.
- Steve Freeman & Nat Pryce, _Growing Object-Oriented Software, Guided by Tests_ — "listen to the tests": friction while writing a test is information about the design, which is the whole premise of §3.
- Titus Winters et al., _Software Engineering at Google_, ch. 11–12 (Testing) — the argument that a test suite's value is what it _catches_, motivating the mutation pass in §4.1.

---

## 7. What the next entry should cover

Task 5 — the host plugin loader and registry. It is the first component that must treat a manifest as **untrusted input**, so it is where zod validation lands, where `apiVersion` compatibility is enforced, and where the capability façades that make `capability-denied` real get built.

Two things carry forward from here:

1. `mock-context.ts` should probably be promoted into `packages/host` and reused, rather than duplicated.
2. The loader must cross-check `contributes.drivers` against what `activate` actually registers. The fake asserts this about itself, but the _host_ is what has to enforce it — a manifest that no longer describes its plugin is a manifest you cannot safely grant capabilities from.
