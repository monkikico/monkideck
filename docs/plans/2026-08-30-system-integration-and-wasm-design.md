# Design: system integration, and leaving room for WASM

**Date:** 2026-08-30
**Status:** exploratory. Not scheduled, not scoped into v0, and explicitly **not
task 14** — v0's coordinator hardening ships as already specified.
**Depends on:** nothing. **Constrains:** v1 task 4, phase 1, phase 2, phase 3.

> This document is untracked and stays that way. Committing it is the user's
> decision.

---

## 1. Why now, when none of it is being built

Three unrelated things pointed at the same seam within a week:

- **SwitchBot** (researched 2026-08-30) has a rate limit of 10,000 calls per
  **day**. Hue's is roughly ten per **second**. A token bucket sized for one
  cannot express the other, and the coordinator currently plans to hold a house
  constant.
- **The Litra** (v1 plan) needs Bluetooth or USB HID — a transport that does not
  exist, reached by a driver that otherwise looks exactly like `elgato`.
- **Phase 1 wants global hotkeys** and phase 2 wants foreground-window and
  microphone state. Those must run in Rust, and must keep running while the
  webview is idle.

The cheap reading is that these are three features. The expensive reading — and
the correct one — is that all three are asking the same question: **how does
something new reach the outside world, and how much does the architecture charge
for it?**

Right now the answer is "about eight files". v1 task 4's own file list, for
adding one capability:

```
packages/plugin-api/src/{manifest,context}.ts, version.ts
packages/host/src/{manifest-schema,context}.ts
packages/host/src/transport/{tauri-transport,mock-transport}.ts
src-tauri/src/commands.rs
```

plus the `core` transport itself. Every capability pays that toll again. That is
the thing to fix, and fixing it is also — not coincidentally — what makes a WASM
plugin host possible later without a rewrite.

---

## 2. Two axes that "system-level plugin" conflates

Separating them removes most of the apparent cost.

|                    | **Axis 1 — what a plugin can reach**   | **Axis 2 — where a plugin's code runs** |
| ------------------ | -------------------------------------- | --------------------------------------- |
| Today              | HTTP, secrets, store, log              | TypeScript, in the webview              |
| Wanted             | Bluetooth, HID, hotkeys, window events | Rust; eventually WASM                   |
| Nature of the work | **capabilities** — additive            | **a new plugin surface** — expensive    |

Almost everything called "system integration" is axis 1. What needs Rust is the
**transport**, not the **driver** — the v1 plan already settled this for the
Litra: _"a Litra driver is a plugin exactly like `elgato` and `hue`. What
changes is that `PluginContext` gains a way to reach a local device, and
`monkideck-core` gains a transport that can enforce it."_

Axis 2 is a separate, later, and much larger decision. §6 says what has to be
true now so that it stays possible.

---

## 3. Decisions already taken

Recorded here because the rest of the document depends on them.

**D-1. Compiled-in Rust is the default set.** First-party providers — HTTP,
secrets, store, and later Bluetooth, HID, hotkeys — are compiled into
`monkideck-core`. "Plugin" for these means a module registered at build time,
not a file dropped in a directory. They are still ACL'd; being first-party earns
no exemption.

**D-2. WASI/WASM is the third-party path, and is not built now.** When a plugin
that is not ours needs more than the TypeScript surface can offer, it arrives as
a sandboxed WASM component, not a native library. Not scheduled. The obligation
this document takes on is to leave the room, not to build the house.

**D-3. Dynamically-loaded native plugins are rejected.** Not deferred —
rejected, and §7 records why so it is not relitigated.

**D-4. The system-integration seam must serve both device transports and host
behaviours** through one mechanism, not two.

---

## 4. The design

### 4.1 Two directions, and only one of them exists

D-4 is the interesting constraint, because a device transport and a host
behaviour are not the same shape:

- **A device transport is called.** A driver says `write this HID report` and
  waits for an answer. Request/response, initiated by the plugin.
- **A host behaviour emits.** Nothing asks for "the user pressed Ctrl+Alt+L" or
  "the foreground window became Zoom". Push, initiated by the system.

The contract today has **only** the first direction. `ctx.http.request`,
`ctx.store.get`, `ctx.secrets.get` — every one of them is a plugin calling out.
There is no way for the host to tell a plugin that anything happened. Even
`awaitAction` is polled: `ConfigForm` re-calls `connect` because the contract
gives a driver no way to be told the link button was pressed.

So the seam needs both directions, and the second one is new.

### 4.2 A provider is the unifying abstraction

A **provider** is a compiled-in Rust module that backs capabilities, emits
events, or both.

```rust
pub trait Provider: Send + Sync {
    fn id(&self) -> &'static str;

    /// Capability names this provider backs, e.g. ["hid"]. May be empty.
    fn capabilities(&self) -> &'static [&'static str] { &[] }

    /// Event names this provider can emit, e.g. ["hotkey"]. May be empty.
    fn events(&self) -> &'static [&'static str] { &[] }

    /// A call from a plugin. The Runtime has ALREADY authorised it.
    fn call(&self, ctx: &CallContext, method: &str, payload: Value) -> CoreResult<Value>;

    /// Begin emitting. Called once, after the capability table is sealed.
    fn start(&self, _sink: EventSink) -> CoreResult<()> { Ok(()) }
}
```

Bluetooth is a provider with capabilities and no events. Hotkeys is a provider
with events and no capabilities. A future WASM host is a provider that is a
consumer of every other one. The trait covers all three without special cases,
which is what D-4 asked for.

### 4.3 Generic dispatch at the boundary, typed inside

The IPC surface grows by **two** commands total, not two per capability:

```
provider_call(token, capability, method, payload) -> Result<Value>
provider_drain_events(token)                      -> Result<Vec<Event>>
```

`payload` and the return are `serde_json::Value`, which looks like a loss of
type safety and is not: **everything already crosses that boundary as JSON.**
`http_request` takes a typed struct in Rust and a JSON object on the wire; the
types were never enforced across the gap, only on each side of it. This moves
the deserialisation into the provider — where the types it wants actually live —
and leaves the boundary honest about being untyped.

What this buys, concretely: adding a capability becomes **one Rust file and one
name in the manifest schema**, instead of the eight-file list in §1. The
`Runtime` does not grow a method. `commands.rs` does not grow a command. The TS
transport does not grow a backend.

### 4.4 Events, and the shared-realm problem

Push is where this gets dangerous, and the danger is one this project has met
before. Task 12a's whole lesson: **everything in the webview shares one realm**,
so a plugin could call `host_store_set` over IPC after sealing — which is why
host state needed its own token.

The obvious event design has exactly that bug. If core emits a Tauri event and
the TS host fans it out to subscribers, then every plugin in the realm can
listen to the raw event, including ones that were never granted it. A
foreground-window title is a document name, a password manager, a private tab.
That is not a capability to hand out by accident.

So: **events are pulled, not pushed, at the plugin boundary.**

```mermaid
sequenceDiagram
    participant P as Provider (Rust)
    participant R as Runtime (Rust)
    participant H as Host (TS, holds tokens)
    participant Pl as Plugin

    P->>R: emit(event)
    R->>R: which plugins are GRANTED this event?
    R->>R: enqueue per plugin, per grant
    R-->>H: wake signal (no payload)
    H->>R: provider_drain_events(token)
    R-->>H: only THIS plugin's events
    H->>Pl: deliver
```

The Tauri event carries **no payload** — it is a doorbell, not a letter. The
authoritative read is `provider_drain_events`, authorised by the same capability
token as everything else, returning only what that plugin was granted. No new
trust assumption, no second security model, and the shared realm learns nothing.

The doorbell keeps latency low, which matters: a global hotkey that takes 250 ms
to reach its handler feels broken.

### 4.5 Policy is declared, and clamped

The SwitchBot finding, generalised. Coordinator policy moves from a house
constant to manifest data:

```json
"policy": {
  "connection": {
    "requestsPerSecond": 8,
    "burst": 2,
    "concurrency": 1,
    "minPollIntervalMs": 2000
  },
  "budget": { "calls": 10000, "window": "day" }
}
```

Four properties make this safe rather than merely flexible:

- **The host clamps; it never trusts.** `min(declared, hostCeiling)` per field.
  A plugin asking for `requestsPerSecond: 10000` is asking to flood someone's
  bridge. Same discipline as `clampAwaitTimings`, for the same reason.
- **Absent means conservative, never unlimited.** A manifest with no policy gets
  the safe default, so forgetting to declare cannot buy speed.
- **Scope is per connection.** Two Hue bridges get their own budget each; two
  SwitchBot accounts likewise. The manifest declares the _shape_; the
  coordinator instantiates one limiter per connection.
- **A budget needs persistence.** A daily counter that resets on relaunch is a
  lie about the quota. It belongs in the host namespace — which task 12a already
  built, in a place no plugin can reach.

Rate and budget are **different primitives**, not one primitive with different
numbers. A token bucket cannot express "10,000 per day" without becoming a
counter with a reset boundary, and a counter cannot express burst. Both, or the
next vendor does not fit.

---

## 5. What this changes for work already planned

| Planned work                                    | Effect                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| **v0 task 14** (coordinator)                    | **None.** Ships as specified, with a house constant. This design would replace that constant later, not now. |
| **v1 task 4** (the capability, in the contract) | Largest effect. If providers land first, task 4 shrinks from eight files to roughly two.                     |
| **Phase 1** (tray, hotkeys)                     | Hotkeys become the first event-emitting provider rather than a bespoke Tauri integration.                    |
| **Phase 2** (event sources)                     | `contributes.eventSources` was reserved for this in the design doc §4. This is its Rust half.                |
| **Phase 3** (HID surface)                       | The transport is already there by then; only the button-binding model remains.                               |

---

## 6. Leeway for WASM — what must be true now

D-2 says WASM later, not now. That is only credible if the things a WASM host
would need are not quietly foreclosed in the meantime. Auditing the current
design against that:

**Already true, and must stay true:**

1. **Capability grants are data, not code.** A WASM component's import table
   would be built from the same validated manifest. (`manifest.json` +
   `parseManifest`.)
2. **Every host↔plugin payload is JSON-serialisable, and it is type-enforced.**
   `contract.test.ts` asserts `IsSerialisable<PluginManifest>` and friends —
   which is exactly why `bluetooth?: unknown` was refused on 2026-08-30 in
   favour of `JsonValue`. A `Map` in a payload would break a WASM boundary; the
   compiler already prevents one.
3. **Authorisation is by token → plugin id, not by object identity.** Nothing
   assumes the caller is in the same realm, so a component holding its own token
   fits the existing check unchanged.
4. **Errors are values with a closed taxonomy.** Five kinds, `Result`, no
   exceptions — because a thrown `Error` loses its kind across a Worker
   boundary. A WASM boundary loses even more.
5. **A plugin is `activate(ctx) → exports`**, with no module-level side effects,
   so instantiation order is the host's to decide.

**Not yet true, and this design is how it becomes true:**

6. **A capability must be addressable by name.** Today `ctx.http` is a closure
   the host constructs. That is fine for TS and impossible for a component,
   which imports functions by name. §4.3's generic dispatch is the fix, and it
   is worth doing for §1's reasons regardless.
7. **Events must exist before something depends on their absence.** Phase 2's
   rules engine is the deadline. An event mechanism designed only for the
   webview realm — the fan-out design §4.4 rejects — would have to be rebuilt
   for WASM rather than extended.

**Deliberately still open:** the component's WIT interface, the runtime
(`wasmtime` vs `wasmer`), the distribution and signing story, and whether
third-party plugins are ever accepted at all. None of those need answering to
keep the door open.

---

## 7. Rejected: dynamically-loaded native plugins

**Decision:** no `libloading`, no cdylib plugin ABI, no native `.dll`/`.so`
dropped into a plugins directory. Not deferred — rejected.

**Why.** The entire capability model exists because code sharing a realm cannot
be constrained by convention. That is why the ACL lives in Rust rather than in
the webview, why the table is sealed before any plugin module is imported, and
why task 12a gave host state its own token. A native plugin loaded in-process
has the token table, the keychain, the filesystem and the network **regardless
of what its manifest says**. It does not weaken the model; it dissolves it —
and it would do so silently, since every manifest check would still appear to
pass.

**What to do instead** when native reach is genuinely needed: add a first-party
provider (D-1), or, for third parties, wait for WASM (D-2).

**Revisit when:** never, on these terms. A different question — "should the app
support out-of-process plugins speaking the contract over a socket?" — is open
and is not this one; that keeps the host mediating and would preserve the model.

---

## 8. Open questions

1. **Does a provider need per-plugin state?** A HID provider probably has to
   hold an open handle per connection. Whether that lives in the provider keyed
   by connection, or is handed back to the plugin as an opaque id, changes the
   trait.
2. **Can a driver adjust its own policy at runtime?** SwitchBot returns remaining
   quota in responses; Hue does not. A `policyHint` return channel is plausible
   and is not needed for a first cut.
3. **What is the event backlog policy?** A plugin that never drains, or a
   provider that emits faster than anything drains, needs a bound and a
   documented drop rule. Silently unbounded is not an option.
4. **Does the mock transport grow a mock provider registry?** It must, or
   provider-backed drivers stop being testable without hardware — which is the
   property that made the Elgato and Hue drivers possible before either device
   was in the room.

---

## 9. What happens next

Nothing, until v0 is finished. Then, in order:

1. Settle §8's four questions.
2. Turn this into an implementation plan — provider registry, the two IPC
   commands, the event queue, and the manifest `policy` block — sequenced so
   v1 task 4 can consume it rather than duplicate it.
3. Only after that, revisit whether the coordinator's constant should become
   manifest data.

The one thing that would change the ordering: if phase 1's global hotkeys are
wanted before v1's devices, the event half lands first and the capability half
waits.
