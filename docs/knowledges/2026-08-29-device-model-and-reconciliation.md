# The thin device model: quantisation, races, and why `===` is the wrong question

**Date:** 2026-08-29
**Scope:** v0 plan task 9 (SG-3) — `packages/host/src/model/` and `packages/host/src/store/`: unit conversion, normalisation of untrusted device state, the optimistic-apply state machine, and the Zustand store the UI will render from.
**Delivered:** four source files and four test suites. **541 TypeScript tests** (up from 418), 99 Rust tests unchanged. All 28 mutations caught — three only after the tests they exposed were fixed, and one of those uncovered a real bug.

---

## 1. What this task is actually about

`state.ts` has described `LightState` since task 3: `on`, `brightness` in 0–1, and an
optional colour as a discriminated union. Task 9 is not about inventing that
shape. It is about the three things that turn out to be hard once real hardware
is on the other end:

1. **Devices cannot represent most of the values you ask for.**
2. **Three actors write to one device's state, asynchronously.**
3. **A driver's output is untrusted, but not equally untrustworthy in every way.**

Each has a wrong answer that looks obviously right, and all three wrong answers
produce bugs that only appear against real devices — which is exactly the class
of bug this project is arranged to catch before hardware arrives.

```mermaid
graph LR
    UI["UI: drag a slider"] -->|LightStatePatch| ST["store/useDevices"]
    ST -->|beginApply| M["model/device — the machine"]
    M -->|normalisePatch| N["model/normalise"]
    N -->|clamp, wrap| U["model/units"]
    M -->|"normalised patch + revision"| DRV["driver.applyState"]
    DRV -->|"raw LightState"| M
    POLL["coordinator poll"] -->|"raw LightState + revision"| M

    style M fill:#e8f0fe
    style U fill:#e8f5e9
```

Nothing in `model/` knows about Zustand or React. The store is a shell; every
rule is a pure function, and the tests call the functions.

---

## 2. Mired is reciprocal, and that changes the question

Both launch devices describe colour temperature in **mired** — Elgato says
mired, Hue says mirek, and it is the same unit: `1e6 / kelvin`. The contract
normalises to Kelvin because a reciprocal unit inverts the axis and a slider
built on it runs backwards.

The conversion is one line. The consequence is not.

Because mired is an integer and reciprocal, its steps are wildly uneven in
Kelvin. The gap between adjacent representable values is `K² / 1e6`:

| Kelvin | Nearest mired | One step is |
| ------ | ------------- | ----------- |
| 2000   | 500           | ~4 K        |
| 4000   | 250           | ~16 K       |
| 6993   | 143           | ~49 K       |

So an Elgato asked for 7000 K answers **6993 K**, because mired 143 is the
closest thing it has. And here is the bug that produces:

```ts
if (requested !== reported) markReconciledDifferent(); // fires forever
```

`applyState` returns the device's own state precisely so the host can reconcile
immediately. Compare it with `===` and the device "disagrees" on every single
colour-temperature write, permanently, and the `confirmed` state is unreachable.
Worse, it is invisible without hardware: a mock returning exactly what it was
given passes.

The fix is not an epsilon. There is no single correct epsilon — 25 K is generous
at 2000 K and too tight at 7000 K. `sameKelvin` instead compares the two values
**as integer mired** and allows one step:

```ts
export function sameKelvin(a: number, b: number): boolean {
  const miredA = kelvinToMired(a);
  const miredB = kelvinToMired(b);
  if (miredA === 0 || miredB === 0) return false;
  return Math.abs(miredA - miredB) <= 1;
}
```

That is exactly "the device cannot represent anything between these". It needs
no floating-point slack and stays correct across the whole range.
`sameBrightness` follows the same rule in the integer 0–100 both devices accept,
and `sameHue` in degrees — **cyclically**, so a light sitting just past red does
not report maximal disagreement with itself.

### The other reciprocal trap

`miredRangeToKelvin` is one line and has its own test, because **the bounds
swap**: the smallest mired is the largest Kelvin. Written inline, the natural
spelling is wrong:

```ts
// Wrong. `range.min` is the smallest mired, which is the LARGEST Kelvin.
return { minK: miredToKelvin(range.min), maxK: miredToKelvin(range.max) };
```

which produces a backwards slider and a clamp that rejects every valid value.

> The ranges themselves — Elgato 143–344, Hue 153–500 — come from the design
> doc, not from hardware. `supports.ct` is filled in by each driver from what the
> device actually reports, so nothing clamps against these constants at runtime;
> they exist for tests and documentation. Confirming them against a real Key
> Light belongs to plan task 15.

---

## 3. Unusable is an error; impossible is an adjustment

`normalise.ts` sits on the one path every value takes, in both directions, and
makes a single decision that the rest of the model depends on.

| What the driver said                        | Answer                     |
| ------------------------------------------- | -------------------------- |
| `on: 1`, `brightness: "loud"`, `mode: "xy"` | `Err(contract)` → fault it |
| `brightness: 1.4`                           | clamp to 1, note it        |
| `9000 K` on a 6993 K light                  | clamp to 6993, note it     |
| a colour on a Key Light                     | drop it, note it           |
| hue `370`                                   | **wrap** to 10, note it    |

Conflating these gives one of two bad apps. Fault on everything and a light
becomes unusable because a number drifted a percent. Adjust everything and a
driver returning a shape nobody defined is silently accepted, which is the thing
invariant 11 exists to prevent.

Adjustments are returned as readable strings and kept on the device rather than
swallowed. A driver reporting colour on a monochrome light has a bug worth
seeing; it is just not a bug worth turning the light off over.

Note the one asymmetry: **hue wraps, everything else clamps.** Hue is an angle,
so 370° is 10°; clamping it to 360° would turn a small rotation past the top of
the wheel into a jump back to red.

---

## 4. Three writers, one device

The user drags a slider, an `applyState` returns, and a poll lands — all
asynchronous, all with different latencies, all claiming to know the truth.
Without an ordering rule the last to arrive wins, which is visibly wrong: the
slider snaps back to where it was two seconds ago.

The rule is a **monotonic `revision`, bumped by local intent only**. Nothing the
device says may touch it. Anything arriving from the device carries the revision
it was _issued_ at.

```mermaid
stateDiagram-v2
    [*] --> unknown
    unknown --> idle: poll succeeds
    idle --> pending: beginApply (revision++)
    pending --> confirmed: device agreed
    pending --> reconciled_different: device answered otherwise
    pending --> offline: transport failure
    pending --> faulted: auth / device / contract
    confirmed --> idle: next poll
    reconciled_different --> idle: next poll
    offline --> pending: user tries again
    faulted --> pending: user tries again
```

`confirmed` and `reconciled-different` are both resting states and a single
`idle` would be simpler. They are kept apart because the UI must say something
different: a confirmed write needs no comment, while a device that answered with
a _different_ value has silently overridden the user and the control is about to
jump. Telling those apart is the whole reason `applyState` returns state rather
than `void`.

### Two races, two defences

This is the part that took the most care, and the plan's criterion names only
half of it.

```mermaid
sequenceDiagram
    participant U as user
    participant M as model
    participant D as device

    rect rgb(245,245,245)
    Note over M,D: Race 1 — read issued BEFORE the intent
    M->>D: readState (revision 0)
    U->>M: beginApply → revision 1, pending
    D-->>M: state (revision 0) ❌ stale revision
    end

    rect rgb(245,245,245)
    Note over M,D: Race 2 — read issued AFTER, returning first
    U->>M: beginApply → revision 1, pending
    M->>D: readState (revision 1)
    D-->>M: state (revision 1) ❌ a write is in flight
    M->>D: applyState (revision 1)
    D-->>M: state ✔ authoritative
    end
```

Race 1 is caught by the revision mismatch. Race 2 **is not**: that poll carries
the _current_ revision, and without the `pendingRevision` check it would
overwrite the optimistic value with a pre-write reading — the exact clobber the
criterion is about. Two checks, two tests, and mutation testing removed each
separately to prove neither is redundant.

One further subtlety, easy to get wrong: a stale `settleApply` is ignored
**entirely, including its `pendingRevision`**. A newer intent owns that field
now, and clearing it would re-open race 2 for the newer write.

---

## 5. The store, and the re-render story

`store/useDevices.ts` is bookkeeping plus one real job: notify React when a
single device changes, and **only** the components that care.

Three things make that work, and all three were mutation-tested:

1. **Immer.** `produce` gives structural sharing: a new `byId` and a new entry
   for the changed id, every sibling keeping its identity. Auto-freeze turns an
   accidental in-place mutation into a thrown error rather than a silent desync.
2. **`order` is stored, not derived.** `Object.keys(byId)` allocates a fresh
   array on every read, so a selector returning it reports a change every time
   and re-renders the list forever. It is also only reassigned when the contents
   actually differ.
3. **`sameDescriptor`.** `toDeviceDescriptors` builds fresh objects on every
   call, so without a field-by-field comparison every re-list replaces every
   entry and re-renders every card.

The criterion says "does not re-render the whole list", so it is measured rather
than argued: a React test renders a list, updates one device, and asserts the
sibling card and the list container rendered **once** while the changed card
rendered twice. Reference identity is necessary but not sufficient — a selector
returning a fresh object would defeat it while every identity assertion still
passed — so both halves are tested.

### Immer, but not `zustand/middleware/immer`

The plan asked for the middleware. It cannot be used, and the reason is worth
recording because it otherwise reads as carelessness.

The middleware's type must compute `Draft<DevicesStore>`, which recurses through
`PluginError.detail` into `JsonObject` — a **deliberately recursive** contract
type (`{ [k: string]: JsonValue }` where `JsonValue` includes `JsonObject`).
Stacked on zustand's mutator generics, that exceeds TypeScript's instantiation
depth:

```
packages/host/src/store/useDevices.ts(130,3): error TS2589:
  Type instantiation is excessively deep and possibly infinite.
```

Confirmed by narrowing `error?: PluginError` to `{ kind: string; message: string }`,
at which point the error vanished. Calling `produce` directly stays comfortably
under the limit — verified with a throwaway probe file, not assumed — and loses
nothing: structural sharing and auto-freeze are `produce`'s doing, not the
middleware's. The alternative was casting the store type to `any`, which buys
syntax sugar at the price of type safety in the one file that mediates every
device update.

---

## 6. What was verified, and what went wrong

**Gates.** `pnpm typecheck`, `pnpm lint`, `pnpm format:check` clean. **541 TS
tests** across 17 files. Rust untouched: 99 tests, clippy clean.

**Mutation testing: 28 mutations, all caught.** Three survived the first run, and
each survivor was informative rather than merely a gap.

| Broken assumption                                          | Outcome                               |
| ---------------------------------------------------------- | ------------------------------------- |
| The reciprocal range does not swap its bounds              | caught                                |
| `sameKelvin` demands an exact mired match / is too lenient | caught                                |
| Hue is clamped rather than wrapped                         | caught                                |
| `sameHue` compares linearly, ignoring the wrap             | caught                                |
| `sameBrightness` uses a float epsilon                      | caught                                |
| Rounding is reported as though the range had clamped       | **survived → real bug found**         |
| An out-of-range brightness is rejected instead of clamped  | caught                                |
| An unsupported colour faults instead of dropping           | caught                                |
| An empty patch is sent to the device                       | caught                                |
| A poll mid-flight clobbers the optimistic value            | caught                                |
| A poll issued before the user acted is accepted            | **survived → test was not isolating** |
| A stale write result settles the device anyway             | caught                                |
| Agreement is judged by equality                            | caught                                |
| The optimistic write uses the unclamped patch              | caught                                |
| The reconciled state echoes our request                    | caught                                |
| An unchanged descriptor replaces the entry anyway          | caught                                |
| A re-list drops every plugin's devices                     | caught                                |
| Re-listing reshuffles the display order                    | caught                                |
| Every write allocates a fresh entry                        | **survived → dead branch found**      |

### The real bug

The surviving mutation on `changed()` sent me to look at what that helper
actually guarded, and the answer was: not much, and the wrong thing.

`clampKelvin` **rounds as well as clamps**. A driver that computes Kelvin from
mired reports `1e6 / 143 = 6993.006993…` — perfectly in range. That value was
being reported as:

> `state.color.kelvin 6993.006993006993 clamped to 6993 (device range 2907–6993 K)`

on **every poll of every light**, forever. Wrong on its face (nothing was
clamped) and relentless enough to bury every real adjustment.

The epsilon was papering over a conflation. The fix was to ask the right
question — _did the range move this value, or did rounding?_ — which needs no
epsilon at all:

```ts
/** True only if the range moved the value, not if rounding did. */
function wasClamped(value: number, clamped: number): boolean {
  return Math.round(value) !== clamped;
}
```

`changed()` is gone; brightness, saturation and value use an exact
`value < 0 || value > 1`, and hue an exact `< 0 || >= 360`. This is now
invariant 25: _rounding is not clamping — do not report it as one._

### A test that was not isolating what it claimed

"Drops a read issued before the user acted" passed with the revision check
removed, because after `beginApply` the entry is _also_ `pending` — so the second
defence caught it and the test could not tell which one had fired. The case that
isolates the revision check needs the write to have **already settled**: a poll
from before the drag, arriving after the write confirmed. That test now exists,
and it is the more realistic scenario of the two.

### A dead branch

`replace()` in the store had an early return for `next === previous`. Mutating it
away changed nothing observable — because Immer's proxy already ignores an
assignment of a value that is already `===` what is there, so `produce` returns
the same state and Zustand's `Object.is` check stops before notifying. The guard
was removed, and the comment now records that the property comes from the
model's identity discipline plus Immer, with the test pinning that dependency
rather than assuming it.

### Two smaller corrections

- `sameHue(359, 1)` was asserted `true`. Those are two degrees apart cyclically,
  so `false` is correct — the test was wrong, not the code. It now asserts
  `false`, which is a better test: it proves the tolerance is one degree near the
  wrap point as everywhere else.
- A `normalisePatch({ on: undefined })` test would not compile.
  `exactOptionalPropertyTypes` makes that shape unreachable from TypeScript
  entirely, which is worth knowing: the runtime check exists for callers the type
  system does not reach, and the test now says so with a cast through `unknown`.

---

## 7. Architectural decisions

### AD-1: Agreement is judged in the device's integer unit, not with an epsilon

**Decision.** `sameKelvin` compares integer mired; `sameBrightness` integer
percent; `sameHue` degrees, cyclically. One step of tolerance in each.

**Alternatives.** (a) A Kelvin epsilon. Rejected: no single value is right at both
ends of a reciprocal range, and picking one hides the reason. (b) A relative
tolerance (`|a-b|/a < 0.01`). Rejected: it happens to approximate the right
answer for Kelvin and is meaningless for hue. (c) Exact equality. Rejected: it
makes `confirmed` unreachable, which is the bug the whole file exists to prevent.

**Revisit when** a device arrives whose native unit is neither mired nor percent
— an xy-gamut colour device is the plausible case, and it would want a distance
in a colour space rather than per-channel comparison.

### AD-2: Unusable faults, impossible adjusts

**Decision.** `normalise.ts` returns `Err(contract)` for a shape it cannot read,
and a clamped/dropped value plus a readable note for anything merely out of
range or unsupported.

**Alternatives.** (a) Fault on everything. Rejected: a light that stops working
because brightness came back as 1.0000001 is worse than one that clamps. (b)
Adjust everything. Rejected: it silently accepts shapes the contract does not
describe, and a driver bug then presents as a device bug. (c) Reject out-of-range
values back to the driver. Rejected: the plan's criterion says clamp, and the
driver has no better answer than the host does.

**Revisit when** adjustments have somewhere to go. Today they sit on the device
entry for the UI; a support bundle (phase 1) would want them timestamped and
bounded, since a misbehaving driver produces one per poll.

### AD-3: One monotonic revision, bumped by local intent only

**Decision.** Reads carry the revision they were issued at and are accepted only
if it still matches and no write is in flight.

**Alternatives.** (a) Timestamps. Rejected: they need a clock, they tie the model
to wall time, and two events in the same millisecond are indistinguishable. (b) A
"last write wins" ordering on arrival. Rejected: that is the bug. (c) Cancelling
in-flight reads. Rejected: the transport cannot cancel a request already sent,
so the model must be able to ignore an answer it no longer wants — which it must
be able to do anyway.

**Revisit when** the coordinator (task 14) exists and can say whether it wants to
_coalesce_ rapid intents rather than issue one write per drag event. That is a
scheduling decision above this layer, and the revision model supports it
unchanged.

### AD-4: `produce` directly, not the Immer middleware

**Decision.** `createStore` without middleware; each action calls `produce`.

**Alternatives.** (a) The middleware plus `as any` on the store type. Rejected:
it disables checking in the file that mediates every device update. (b) Drop
Immer and hand-write spreads. Rejected: it would lose auto-freeze, which has
already earned its place — the store's contents are genuinely immutable, and a
test asserts that mutating one throws. (c) Flatten `PluginError` out of the
entry. Rejected: the error's `kind` is what the UI branches on.

**Revisit when** TypeScript's instantiation limit or zustand's middleware types
change. The probe that established this is two minutes of work to repeat.

### AD-5: A store factory alongside the singleton

**Decision.** `createDevicesStore()` for tests, `devicesStore` for the app.

**Alternatives.** (a) Singleton plus a `reset()` action. Rejected on the same
grounds as the capability table in task 8: a reset hook is a real runtime path to
clearing state, added for a test's convenience. (b) Singleton only, with tests
cleaning up after themselves. Rejected: cross-test leakage is a class of flake
worth designing out rather than remembering to avoid.

**Revisit when** something legitimately needs two live stores — multi-window,
most plausibly — at which point the hooks need a context provider rather than a
module-level binding.

---

## 8. References

Consulted directly while building this:

- `packages/plugin-api/src/state.ts` — the `DeviceSupports`/`LightState` shapes
  and the reasoning already recorded there for Kelvin over mired and a
  discriminated colour union.
- `packages/plugin-api/src/version.ts` and
  `packages/plugin-api/src/__tests__/contract.test.ts` — the rule that the
  contract exports exactly **one** runtime value, asserted by a test. This is
  what settled where `units.ts` lives: it cannot go in the contract, so drivers
  do their own conversion and the host owns the tolerance.
- `packages/plugin-api/src/driver.ts` — `applyState` returning the resulting
  state rather than `void`, which is what makes immediate reconciliation
  possible and is the reason `confirmed` and `reconciled-different` can differ.
- zustand 5.0.15 peer requirements (`immer >=9.0.6`, `react >=18`) and immer
  11.1.18, checked with `npm view` before adding either.
- `docs/plans/2026-08-28-monkideck-architecture-design.md` §6 — the one-slider-drag
  data flow this task implements the middle of, and the Elgato/Hue mired ranges
  quoted above.

Repo documents this entry builds on:

- `docs/knowledges/2026-08-29-ts-transport-adapter.md` — the transports this
  model will be driven through, and AD-2 there on not duplicating core policy.
- `docs/knowledges/2026-08-28-plugin-api-contract.md` — why the device model is
  deliberately thin, and the device-#3 trigger for revisiting it.
