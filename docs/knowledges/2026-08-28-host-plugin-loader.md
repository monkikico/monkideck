# The host plugin loader: where untrusted input becomes trusted

**Date:** 2026-08-28
**Scope:** v0 plan task 5 (SG-1) — `@monkideck/host`: discovery, manifest validation, capability scoping, the call guard, and the registry.
**Delivered:** 7 source files, 5 test files, 199 tests. Repo total 240 TS tests + 4 Rust tests.

---

## 1. What this task is really about

Tasks 3 and 4 built a contract and a plugin that honours it. Task 5 builds the component that must assume the _next_ plugin will not.

That is the whole shift in mindset. `plugin-fake` was written by the same person as the contract, on the same afternoon. The Hue driver will be too. But the architecture's stated goal — "first-party now, runtime-loadable later" — means this loader will eventually read a `manifest.json` written by a stranger and hand it capabilities based on what that file claims. So the loader is written for that world now, because retrofitting distrust into a component that was built trusting is how security bugs are born.

Two sentences govern every file in the package:

> **A plugin's code runs. A plugin's data is never trusted.**
>
> **One plugin failing must never cost another.**

The first produces the validation and the guard. The second produces the refusal list.

### The second one deserves a moment

The tempting design is for `loadPlugins` to throw on a bad manifest. It is less code and it fails loudly. It is also wrong, and the reason is a user-facing one: a plugin author's typo would mean the user opens MonkiDeck, sees no devices at all, and has nothing on screen explaining why. Their Hue lights stopped working because someone misspelled a key in the Elgato plugin.

So `loadPlugins` never throws for a plugin's sake. The only way out is a populated `PluginRegistry`, and every plugin that did not make it is on `registry.refusals` with a reason and a source path. Every single test in `loader.test.ts` that supplies a broken plugin also supplies a good one and asserts the good one still loaded.

---

## 2. The architecture

```mermaid
graph TB
    subgraph untrusted["untrusted input"]
        MF["manifest.json<br/><i>data from disk</i>"]
        MOD["src/index.ts<br/><i>plugin code</i>"]
    end

    subgraph host["packages/host — the trusted side"]
        DISC["discovery.ts<br/><i>the only Vite-coupled file</i>"]
        LOAD["loader.ts<br/><i>the refusal gauntlet</i>"]
        SCHEMA["manifest-schema.ts<br/><i>zod + version policy</i>"]
        CTX["context.ts<br/><i>capability scoping</i>"]
        BOUND["boundary.ts<br/><i>JSON walk + call guard</i>"]
        REG["registry.ts<br/><i>lookup, refusals, faults</i>"]
    end

    subgraph contract["packages/plugin-api"]
        API["types + PLUGIN_API_VERSION<br/><i>zero dependencies</i>"]
    end

    BACK["CapabilityBackends<br/><i>injected — Rust IPC in tasks 6-8,<br/>fakes in tests</i>"]

    MF --> DISC
    MOD --> DISC
    DISC --> LOAD
    LOAD --> SCHEMA
    LOAD --> CTX
    LOAD --> BOUND
    LOAD --> REG
    BACK --> CTX
    SCHEMA -.->|reads version| API
    LOAD -.->|types| API

    style untrusted fill:#3a2020,stroke:#a55
    style host fill:#1f2a33,stroke:#5a8
    style contract fill:#2a2a1f,stroke:#aa5
```

Note the dependency direction: the host depends on the contract, never the reverse, and nothing in the host depends on the UI or on a specific plugin. Both are enforced (§5).

---

## 3. File by file

### `discovery.ts` — separated from loading on purpose

`import.meta.glob` is not a function. It is a build-time transform that Vite rewrites into a static object literal, which means it cannot take a computed pattern, does not exist outside a Vite/Rolldown pipeline, and — decisively — **cannot be made to return a broken manifest for a test**.

If the loader did its own globbing, none of these could be tested: a manifest with a bad `apiVersion`, a module that throws on import, a driver missing a method, two plugins claiming the same id. So discovery answers _what is there_ and the loader answers _is it trustworthy_, and only the second one needs hostile inputs.

It is also the seam that phase 1 replaces. Runtime plugin loading is a different `discoverX()` reading a directory from disk, with `loader.ts` untouched.

One trap, found by probing rather than by reading docs. Vite gives a JSON module **a named export per top-level key _and_ a `default`**:

```js
// Object.values(import.meta.glob("*/manifest.json", { eager: true }))[0]
{ id: "fake", apiVersion: "0.1", /* ...every key... */, default: { id: "fake", ... } }
```

Passing that namespace object straight to a strict schema fails on an unexpected `default` key — reported as a manifest error when it is really a bundler detail. Discovery reads `.default`, and a test asserts the unwrapping happened.

### `manifest-schema.ts` — where `strictObject` is a security control

Every object in the schema is `z.strictObject`, and that is not a style preference. Consider:

```json
{ "capabilities": { "secrets": true, "htpp": { "hosts": ["..."] } } }
```

A permissive schema accepts this and grants no HTTP. The plugin then fails on its first request with something that looks like a network problem, and the author debugs the wrong thing for an hour. `manifest.ts` in the contract names this failure mode explicitly — _"a capability that appears to work but does not"_ — so an unknown key is a hard error and the message names it.

**Ids are constrained to lowercase kebab-case**, also for a non-cosmetic reason: the plugin id becomes the namespace prefix for the OS keychain and the JSON store. No dots, no slashes, no colons means an id cannot contain a path separator, cannot spell `..`, and cannot collide with the separators the host composes device ids from. Constraining the alphabet once is cheaper and far more durable than escaping it everywhere downstream. Length caps exist for the same reason `displayName` has one: it is rendered, and a megabyte of display name is a denial of service on the renderer rather than a cosmetic issue.

**The version policy is not semver.** The contract's `version.ts` declares: MAJOR must match exactly, and the plugin's MINOR must be ≤ the host's. Neither `^` nor `~` expresses that — they say "compatible with", which is a symmetric-ish notion, where this rule is directional. A range would also invite three-component versions, and the contract is `MAJOR.MINOR`: a patch component has no meaning for a package whose only runtime value is a version string. `"0.1.0"` is refused with a message that says so.

The comparison is numeric, and there is a test asserting it, because `"2" > "11"` is true for strings. A lexical implementation would pass every test until the day a minor version reached 10.

### `context.ts` — the two promises

```mermaid
flowchart LR
    M["manifest.capabilities"] --> D{"declared?"}
    D -->|no| ABSENT["absent from ctx<br/><i>plugin may branch on it</i>"]
    D -->|yes| B{"host has<br/>a backend?"}
    B -->|no| REFUSE["plugin REFUSED at load"]
    B -->|yes| GRANT["present on ctx,<br/>pluginId injected"]
    GRANT --> K{"key / payload<br/>valid?"}
    K -->|no| DENY["Err capability-denied<br/>or contract"]
    K -->|yes| FWD["forwarded to backend"]
```

The invariant that falls out: **a capability present on `ctx` is declared _and_ functional; a capability absent was not declared.** There is no third state, because a plugin declaring something the host cannot back is refused at load rather than handed a context whose declared capabilities are broken. Refusing once, loudly, beats a plugin that loads and then fails every request looking like a device problem.

`pluginId` is the first argument of every backend function and is supplied here from the validated manifest. **There is no argument through which a plugin could name a different plugin.** That is the entire mechanism behind "one plugin cannot read another's secrets", and it is what plan task 7's criterion ("the plugin ID is supplied by the host, never accepted from plugin-controlled input") means in practice.

Two things are deliberately _not_ symmetrical here:

- **Store and secret keys are validated in TypeScript as well as in Rust.** Duplicating a check is usually a smell, but this one is a three-line fixed rule with no room to diverge, and it is the boundary a compromised plugin attacks first.
- **The HTTP host allowlist is not duplicated at all.** Glob pattern matching is complex enough that two implementations would eventually disagree, and _the disagreement would be the vulnerability_. That check lives only in `monkideck-core`. A test asserts the delegation is real by firing a request at `https://evil.example.com/` from a plugin whose allowlist covers only `192.168.1.5:9123` and checking it still reaches the backend.

The key pattern is `^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$`. Requiring every segment to _start_ with an alphanumeric is what makes `..` **unspellable** rather than filtered — a whitelist, not a blacklist of known-bad sequences.

### `boundary.ts` — the finding that reshaped the file

The plan asked for "a dev-mode `structuredClone` round-trip assertion on all boundary payloads". Before building it I measured what `structuredClone` actually rejects in this runtime. The answer is: almost nothing.

| value                  | `structuredClone` | JSON round-trip                        |
| ---------------------- | ----------------- | -------------------------------------- |
| `new Date()`           | clones            | becomes a string, never a `Date` again |
| `new Map([["a",1]])`   | clones            | becomes `{}` — **data silently lost**  |
| `new Set([1])`         | clones            | becomes `{}` — **data silently lost**  |
| `new Error("x")`       | clones            | becomes `{}` — kind and message lost   |
| `1n` (bigint)          | clones            | **throws** at stringify time           |
| class instance         | clones            | methods silently stripped              |
| `NaN` / `Infinity`     | clones            | becomes `null` — **silent corruption** |
| `undefined` (property) | clones            | key dropped — legal, and intended      |
| `() => {}`             | **throws**        | key dropped                            |

So `structuredClone` catches functions and nothing else — while v0's actual transport is JSON, because Tauri serialises IPC with `serde_json`. A `Map` returned from a driver would have **passed** the assertion and arrived as `{}`: precisely the "looks like it worked, behaves differently" failure the assertion existed to prevent. A `brightness` of `NaN` would have arrived as `null`.

The primary check is therefore a JSON-representability walk. It is stricter than "`JSON.stringify` did not throw", because the values JSON silently _mangles_ are the dangerous ones. It also reports the **path**:

```
result.value.devices[1].supports.ct  —  a Map is not a plain object
```

versus `DataCloneError: ... could not be cloned`, which names nothing. When the payload is a device list, that difference is the difference between a five-second fix and an afternoon.

`structuredClone` still runs afterwards as a transferability check, because the day plugins move to a Worker it _is_ the transport, and a bug in the walk should not be the only thing standing between a payload and a silent data loss. A test asserts both directions: everything the walk rejects, `structuredClone` accepts (documenting the finding executably), and everything the walk accepts, `structuredClone` also accepts.

Two implementation details that are easy to get wrong:

- **One check rejects `Date`, `Map`, `Set`, `Error`, `RegExp`, `WeakMap`, DOM nodes and every class instance**: none of them has `Object.prototype` as its prototype. This is by far the highest-leverage line in the file — mutating it away breaks 18 tests.
- **Cycle detection tracks ancestors, not everything visited.** One `supports` object shared by two devices is legal JSON; a visited-set reports it as a cycle. There is a test for exactly this, because the naive implementation passes every other test.

#### The call guard

```mermaid
stateDiagram-v2
    [*] --> Invoke
    Invoke --> Threw: sync throw / rejected promise
    Invoke --> Returned: returned a value

    Returned --> BadShape: not a Result / bad `ok` /<br/>invented error kind / no message
    Returned --> BadPayload: Result carries a Date, Map,<br/>NaN, function... (dev only)
    Returned --> Passthrough: valid Result

    Threw --> ContractError
    BadShape --> ContractError
    BadPayload --> ContractError

    ContractError --> Fault: onFault(pluginId, driverId,<br/>method, connectionId)
    Fault --> [*]: Err{kind:"contract"}<br/>attributed by name
    Passthrough --> [*]: unchanged — including a<br/>legitimate transport Err
```

Four ways a plugin can misbehave collapse into one `ContractError`, all attributed as `hue/hue-lights.readState() ...`. The fifth path matters just as much: **a legitimate `Err` passes through untouched and is not recorded as a fault.** "The light is unplugged" is the normal case for LAN hardware; treating a valid `transport` error as misbehaviour would fault every offline device.

One subtlety worth spelling out: an invented error kind is _rejected_, not coerced. A plugin returning `{ok: false, error: {kind: "oops"}}` would otherwise poison the taxonomy the entire UI branches on.

The guard is written out per method rather than generically over the object's keys, because each method identifies its connection differently — `connect` only learns the connection id from its own **result**, so a bad payload on a _successful_ connect still faults the connection it just created. A generic wrapper would have had to erase the types to find that out.

### `registry.ts`

Three responsibilities, and the middle one is the one that gets skipped: lookup, **refusals**, and faults.

Retained faults are **bounded** at 200, with the total count kept separately so nothing is under-reported. This is not premature: the coordinator polls forever, so a driver that violates the contract on every poll would otherwise grow that array until the app dies — turning a plugin bug into a host crash, which is exactly what the guard exists to prevent.

Device ids are composed here, because `DriverDevice.key` is only unique within a connection and the contract deliberately does not let drivers invent global ids. Segments are percent-encoded, because only `pluginId` has a constrained charset — `connectionId` and `key` are chosen by the driver and may contain anything. Without encoding, a driver picking the key `b:c` could produce the same id as another device with connection `a:b`, and two rows sharing a React key renders as one silently replacing the other.

### `loader.ts` — the gauntlet

```mermaid
sequenceDiagram
    participant L as loadPlugins
    participant S as manifest-schema
    participant C as context
    participant P as plugin module
    participant R as registry

    L->>S: parseManifest(unknown)
    S-->>L: manifest | reason
    L->>S: checkApiVersion(declared, host)
    L->>L: duplicate id? unbacked capability? mdns?
    L->>P: await load()
    P-->>L: module | import error
    L->>L: typeof activate === "function"?
    L->>C: createPluginContext(manifest, backends)
    C-->>L: frozen ctx, scoped
    L->>P: await activate(ctx)
    P-->>L: exports | throw
    L->>L: cross-check contributes.drivers ↔ registered
    L->>L: each driver has 5 methods + configSchema?
    L->>R: register(guardDriver(each))
    Note over L,R: ANY failure → refuse(source, reason) and continue<br/>to the next plugin. Never a throw.
```

The **bidirectional** contributes cross-check earns its place. A driver _declared but not registered_ means the manifest describes a plugin that does not exist. A driver _registered but not declared_ is undeclared code running with declared privileges. Either way the document the host makes security decisions from is no longer a truthful description of the plugin, so it is refused rather than partially trusted.

Driver shape is checked at load, not at call time, because a driver missing `applyState` otherwise fails as a `TypeError` inside the coordinator the first time a user drags a slider — long after the context needed to diagnose it is gone. The `configSchema` check is deliberately shallow: the **renderer** owns what a valid schema is, since it is the only component that knows which field kinds it can draw. Full validation lands with it in task 12, next to the code it constrains.

Loading is sequential. Activation is cheap by contract, so there is nothing to gain from concurrency and two things to lose: duplicate-id detection becomes order-dependent, and refusal order stops being reproducible.

---

## 4. What was verified

```
pnpm typecheck   PASS
pnpm lint        PASS
pnpm test        240 passed (8 files) — 199 of them in packages/host
cargo test       4 passed (unchanged)
```

The highest-value test is the integration one: `discoverBundledPlugins()` finds the real `plugin-fake`, `loadPlugins` accepts it with zero refusals, and a `connect` → `readState` round-trip runs through the guard with `faultCount === 0`. That single test covers the glob paths, the `.default` unwrapping, the real manifest passing the strict schema, the contributes cross-check, and capability scoping against a real plugin.

### Failures found and fixed

**1. zod's output type is not assignable to the contract.** `.optional()` infers `description?: string | undefined`; the contract, compiled with `exactOptionalPropertyTypes`, declares `description?: string` — _absent, never explicitly undefined_. Not assignable. `as PluginManifest` would have silenced a real difference in the one function whose whole job is not to do that, and widening the contract was worse: a manifest comes from JSON, which has no `undefined`, so the exact optional is the truthful type. Fixed with an explicit field-by-field conversion, which turned out to earn its keep twice — see AD-5.

**2. An ESLint boundary rule that enforced nothing.** The host must not import a specific plugin, but `@monkideck/plugin-*` also blocks `@monkideck/plugin-api`, the one package it _is_ supposed to import — and the error message I had written even said so while the rule denied it. The obvious fix, the extglob `@monkideck/plugin-!(api)`, **silently matched zero imports**: ESLint's matcher does not support extglob. I found this only because I injected a real violating import and watched it not fire. This is the second time `no-restricted-imports` has failed this way in this repo (task 3: it normalises `./json.js` to `json.js` before matching), so the pattern is now written down in CLAUDE.md, and enforcement is split the same way task 3 split it — named entries in ESLint, plus `imports.test.ts` reading the sources. Both layers were then verified to fire on the same injected violation and to pass once removed.

**3. A literal NUL byte written into a test file.** A test case labelled "a null byte" ended up containing an actual `U+0000`, which made `grep` treat the whole file as binary. Replaced with a proper `"tok�en"` escape. Caught because a `grep` for an unrelated string returned "Binary file matches" instead of a line.

**4. The first tree-shaking control experiment was invalid.** `vite build --mode development` produced a bundle byte-identical to the production one, which looked like the dev-only code was never dropped. In fact `vite build` forces `NODE_ENV=production` regardless of `--mode`, so both were production builds. Re-run with `NODE_ENV=development`, the check verifies properly:

| build                             | dev-only marker strings present                                                            | size      |
| --------------------------------- | ------------------------------------------------------------------------------------------ | --------- |
| `NODE_ENV=development vite build` | `not a plain object` ✓ `circular reference` ✓ `structuredClone` ✓ `becomes null in JSON` ✓ | 100,782 B |
| production `vite build`           | none                                                                                       | 98,880 B  |

The positive control matters: without it, "grep found nothing" could equally have meant the bundle was empty or the strings were renamed. Combined with the probe result that `import.meta.env.DEV === true` under Vitest, this confirms the intended behaviour — checks run in `vite dev` and in tests, and are compiled out of shipped builds.

**5. Tooling, for future reference.** `/tmp` does not persist between Bash tool calls (use the scratchpad). `subprocess.run` on Windows needs a command _string_, not a list, when `shell=True`, or it captures nothing. Capturing Vitest output needs `encoding='utf-8'` — its box-drawing characters break the cp1252 default.

### Mutation testing

199 tests passing on the first run is as likely to mean "vacuous" as "correct". Nine mutations, each restored afterwards:

| #   | Mutation                          | Tests failed | Caught by                                                                                     |
| --- | --------------------------------- | ------------ | --------------------------------------------------------------------------------------------- |
| M1  | walk accepts non-plain objects    | **18**       | every `Date`/`Map`/`Set`/`Error`/`RegExp`/class case, plus the structuredClone-contrast pairs |
| M2  | any error `kind` accepted         | **1**        | _an invented error kind_                                                                      |
| M3  | `capabilities` not `strictObject` | **1**        | _catches a misspelled capability instead of silently granting nothing_                        |
| M4  | minor version compared lexically  | **1**        | _compares minors numerically, not lexically_                                                  |
| M5  | key validation disabled           | **10**       | every traversal/charset denial + _applies the same rule to all six accessors_                 |
| M6  | store granted without declaration | **1**        | _omits every capability a manifest does not declare_                                          |
| M7  | undeclared drivers unchecked      | **1**        | _refuses a registered driver that was never declared_                                         |
| M8  | device id not percent-encoded     | **1**        | _stays unambiguous when a driver puts the separator in a key_                                 |
| M9  | fault retention unbounded         | **1**        | _bounds retained faults but not the count_                                                    |

Seven of nine were caught by exactly one test, which is what a well-targeted suite looks like. M1 and M5 are broad because the prototype check and the key validator are each load-bearing across many assertions. All nine restored; 199 green.

---

## 5. Architectural decisions

### AD-1 — The boundary check is a JSON-representability walk, not a `structuredClone` round-trip

**Decided:** `findSerialisationProblem` walks the payload and reports the path to the first value that would not survive a JSON round-trip. `structuredClone` runs afterwards as a secondary transferability check.

**Alternatives:** (a) `structuredClone` alone, as the plan specified. (b) `JSON.parse(JSON.stringify(x))` and deep-compare. (c) No runtime check, relying on the contract's compile-time `IsSerialisable`.

**Why this won:** measurement, not preference — see the table in §3. `structuredClone` accepts `Date`, `Map`, `Set`, `Error`, `bigint`, `NaN` and class instances, so it catches functions and nothing else, while the actual v0 transport is `serde_json`. (b) would catch more but reports no path and treats `NaN → null` as success. (c) is necessary but not sufficient: a plugin is compiled separately, and a runtime-loaded one is not compiled by us at all. Path reporting is the feature that makes the check usable rather than merely present.

**Revisit when:** plugins move to a Worker and structured clone becomes the real transport. At that point the walk can relax to the structured-clone rules — but only if JSON is genuinely out of the path, which it will not be while Tauri IPC exists underneath.

### AD-2 — An undeclared capability is absent from `PluginContext`, not a throwing façade

**Decided:** if the manifest does not declare it, it is not on `ctx`. Plugins may and should branch on `if (!ctx.store)`.

**Alternatives:** (a) A façade rejecting with `capability-denied`, as both the plan and the contract's own doc comment specified. (b) A façade that throws.

**Why this won:** three independent reasons, all surfaced by building it. A façade makes the contract's optional unfalsifiable, so the documented degradation path — which `plugin-fake` already relies on — becomes unreachable and untested. It gets the error _kind_ wrong: a plugin calling a capability it never declared has a bug in its own code, and `capability-denied` sends the author to the wrong file, while the call guard already reports it as `contract` with the plugin named (the plan's actual intent, with an accurate kind). And it does not survive Workers, where the plugin side rebuilds the context from a capability list — if everything is always present, a plugin can only discover its grants by trying and failing, making `capability-denied` normal control flow everywhere. Decisively: `mock-context.ts` from task 4 already implements absence, having been written to mirror this file, so the façade would have meant every `plugin-fake` test ran against a context the host never produces. Both the plan and `context.ts` in the contract were amended rather than left to lie.

**Revisit when:** a plugin needs to distinguish "not granted" from "granted but temporarily unavailable". Today that state cannot exist, because the loader refuses a plugin whose declared capability is unbacked.

### AD-3 — Discovery is separated from loading

**Decided:** `discovery.ts` owns `import.meta.glob` and is the only Vite-coupled file. `loader.ts` takes a plain list of `{source, manifest: unknown, load}`.

**Alternatives:** (a) The loader globs directly. (b) Discovery returns fully-parsed manifests.

**Why this won:** `import.meta.glob` is a build-time transform that cannot be made to yield hostile input, so (a) would make the loader's most important behaviours — bad manifest, version mismatch, import failure, duplicate id — untestable. (b) would put validation upstream of the component whose job is validation. The split also names the seam phase 1 replaces: runtime loading is a different discovery function with the loader unchanged.

**Revisit when:** runtime plugin loading arrives (phase 1). The expectation is a second discovery implementation, not a change to this split.

### AD-4 — A plugin declaring a capability the host cannot back is refused at load

**Decided:** `unbackedCapabilities` is checked before `activate`, and a mismatch is a refusal.

**Alternatives:** (a) Omit the capability and let the plugin degrade. (b) Grant a stub that returns `transport` errors.

**Why this won:** it makes the invariant "a capability on `ctx` is declared _and_ functional" total, which is what makes AD-2 safe. (a) would silently mislead an author whose manifest is correct. (b) produces errors that look like a device problem and get debugged as one — a plugin failing on every request is worse than a plugin that never started, because the failure is further from the cause.

**Revisit when:** capabilities become independently degradable at runtime (a keychain that is locked rather than absent, say). That is a different state and deserves its own error kind rather than being folded into this one.

### AD-5 — Validated manifests are rebuilt field by field, not cast

**Decided:** `toManifest` constructs a `PluginManifest` explicitly from zod's output.

**Alternatives:** (a) `parsed.data as PluginManifest`. (b) Widen the contract's optionals to `?: T | undefined`. (c) A type-level helper stripping `| undefined` from optional properties.

**Why this won:** (a) is a cast inside the one function that exists to avoid casts. (b) blunts a type that is _more_ truthful — a manifest comes from JSON, which has no `undefined` — to suit a validator's inference quirk. (c) is (a) wearing a hat. The explicit conversion is compiler-checked field by field, and it turned out to pay for itself: it is also a **whitelist**, so a field added to the schema but not wired through cannot silently become something the host acts on. `mdns` is the live example — it validates, it is refused by policy, and it does not exist on the value handed onward.

**Revisit when:** the manifest grows enough fields that the conversion becomes a maintenance burden. At that point the fix is a codegen step or a zod `.transform()`, not a cast.

### AD-6 — Key validation is duplicated in TypeScript and Rust; the HTTP allowlist is not

**Decided:** namespaced-key syntax is checked in both the host façade and `monkideck-core`. HTTP host-pattern matching lives only in Rust.

**Alternatives:** (a) Both checks only in Rust. (b) Both checks in both places.

**Why this won:** the two differ in the one property that matters for duplication — complexity. The key rule is a fixed three-line pattern with no room to diverge, and it is the boundary a compromised plugin attacks first, so defence in depth is cheap and worth it. Glob host matching is complex enough that two implementations would eventually disagree, and _the disagreement would be the vulnerability_ — the host would approve a request Rust rejects, or vice versa, and the two would drift silently. A test asserts the host does not second-guess the allowlist.

**Revisit when:** the allowlist matcher is extracted to a shared, single-source implementation — e.g. compiled to WASM from the Rust, so there is genuinely one matcher rather than two.

### AD-7 — Import boundaries are enforced twice: ESLint for names, a test for shapes

**Decided:** ESLint lists forbidden packages explicitly; `imports.test.ts` reads every host source and asserts the specifier set.

**Alternatives:** (a) ESLint only. (b) The structural test only.

**Why this won:** ESLint has now failed this repo twice in the same way — normalising specifiers before matching (task 3), and silently not supporting extglob (task 5). Both times the rule _looked_ strict and enforced nothing. ESLint is good at "this exact package is forbidden" and unreliable at "everything except this one thing"; the structural test is precise, needs no update when a plugin is added, and cannot quietly degrade because the tests that assert the rules _do_ match would fail. Keeping ESLint too preserves the fast editor feedback the test cannot give.

**Revisit when:** a linter is available whose pattern semantics are documented and testable enough to trust alone. Until then, always verify a new boundary rule by adding a real violation and watching it fail.

### AD-8 — Retained faults are bounded, the count is not

**Decided:** 200 retained `PluginFault`s, ring-buffered; `faultCount` is a separate running total.

**Alternatives:** (a) Unbounded. (b) Bounded with no total. (c) Only the latest fault per connection.

**Why this won:** the coordinator polls forever, so (a) turns a plugin bug into a host crash — the outcome the guard exists to prevent. (b) makes truncation silent, which is the reporting failure this codebase keeps rejecting elsewhere. (c) loses the pattern; "faulted 300 times in a minute" and "faulted once an hour ago" need different responses.

**Revisit when:** the coordinator has real backoff (task 14), which should make sustained fault storms impossible and may allow a smaller window.

---

## 6. References

**Plugin architecture**

- VS Code — [Activation Events](https://code.visualstudio.com/api/references/activation-events) and [Contribution Points](https://code.visualstudio.com/api/references/contribution-points). The manifest-plus-`activate` shape, and specifically the decision to make `contributes` a map keyed by contribution kind so new kinds are additive.
- Home Assistant — [Light entity](https://developers.home-assistant.io/docs/core/entity/light/). The reference design for the capability model MonkiDeck deliberately is _not_ building yet; device #3 is the agreed trigger.

**Validation and types**

- [zod](https://zod.dev/) — v4. `strictObject`, `safeParse`, and the `issues` array shape used to format refusal messages.
- TypeScript — [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig/#exactOptionalPropertyTypes). The source of the zod-output collision in §4.
- ESLint — [`no-restricted-imports`](https://eslint.org/docs/latest/rules/no-restricted-imports). Read carefully after the extglob failure; the docs do not promise extglob support, which is the point.

**Serialisation**

- HTML Standard — [StructuredSerializeInternal](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserializeinternal). The normative list of what structured clone accepts, which is why the table in §3 looks the way it does.
- MDN — [`structuredClone()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone).
- [RFC 8259](https://datatracker.ietf.org/doc/html/rfc8259) §6 — JSON numbers cannot express `NaN` or `Infinity`, which is why the walk rejects them rather than letting `JSON.stringify` turn them into `null`.
- Tauri v2 — [Calling Rust from the frontend](https://v2.tauri.app/develop/calling-rust/). Confirms IPC payloads travel through `serde_json`, which is what makes JSON (not structured clone) the v0 boundary.

**Build tooling**

- Vite — [Glob Import](https://vite.dev/guide/features.html#glob-import), [Env Variables and Modes](https://vite.dev/guide/env-and-mode.html), [Library Mode](https://vite.dev/guide/build.html#library-mode). The `.default` trap on eager JSON globs, and the `NODE_ENV`-vs-`--mode` distinction that invalidated the first tree-shaking experiment.

**Books**

- _Secure by Design_ — Dan Bergh Johnsson, Daniel Deogun, Daniel Sawano. Chapters 4–5 on domain primitives and validation order (length → charset → syntax → semantics). The plugin-id charset restriction and the namespaced-key whitelist follow this directly: constrain the type once at the boundary rather than escaping everywhere downstream.
- _Release It!_ (2nd ed.) — Michael T. Nygard. Stability patterns, particularly Bulkheads and Fail Fast. The per-plugin isolation in `loadPlugins`, the bounded fault window, and "refuse at load rather than fail on every request" are all this idea applied to a plugin host.
