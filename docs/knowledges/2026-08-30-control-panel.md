# The control panel: a view layer that cannot name a plugin

**Date:** 2026-08-30
**Scope:** v0 plan task 13 (SG-6) — the panel. Design tokens and controls in
`packages/ui`, the app that assembles them in `apps/desktop`, and the
connect/poll loop `ConfigForm` was built to be driven by. Deletes
`ScaffoldCheck`, which said in its own doc comment that task 13 would.

---

## 1. What there was, and what was missing

By task 12a the whole stack ran with no window: plugins loaded, drivers
connected, deltas normalised, connections persisted and restored. The only
React in the repo was `ScaffoldCheck`, a deliberate throwaway proving that
React 19, Radix, workspace CSS imports and IPC all worked.

Two things were genuinely absent rather than merely unstyled:

1. **Nothing called `createTauriTransport` or `createMockTransport`.** Every
   host test injected one. The app had never assembled a session.
2. **`ConfigForm` had no driver.** Task 12 built it controlled on `stepIndex`
   and said in its header that the coordinator owns the connect/poll loop. That
   coordinator did not exist, so a plugin's registration flow could be rendered
   and not completed.

Both are gone. The panel lists devices, drives them, and registers new ones,
against `plugin-fake` with no hardware and no IPC.

---

## 2. The rule the whole package is arranged around

`DeviceDescriptor.supports` exists so the UI can ask a device what it can do
instead of asking which driver produced it. That is easy to say and one line of
convenience away from losing:

```ts
if (pluginId === "hue") {
  /* … */
}
```

is the shortest path past any awkward difference between drivers, and the
moment it lands the plugin list is compiled into the view.

So it is enforced, by a test that reads the shipped manifests for their ids and
scans every source under `packages/ui/src` and `apps/desktop/src`:

```ts
/** A complete string literal equal to `value`, in any of JS's three quotes. */
function literalPattern(value: string): RegExp;
```

**Whole literals, not substrings**, and the reason is the point. `"hue"` is a
plugin id _and_ a colour axis: `ColorPicker` has a `hue` slider, a
`--mk-slider--hue` class and an `aria-label="Hue"`. A substring search flags all
three, and a test that cries wolf three times is turned off within a week.
Matching `"hue"`, `'hue'` or `` `hue` `` as a complete literal catches the
realistic mistake and nothing else — both halves are pinned, with real snippets
asserted to pass and to fail.

Reading the manifests rather than hard-coding a list means a plugin added next
month is covered on the day it lands. `packages/ui` is held to the stricter
rule — the identifier `pluginId` may not appear there at all — because a
component never legitimately needs to know a plugin exists, while the app does,
to look a driver up in the registry.

---

## 3. The theme: both palettes, written once

The obvious structure is a light block on `:root` and a dark block inside
`@media (prefers-color-scheme: dark)`. Every token is then written twice, and a
token added to one block and forgotten in the other is invisible until someone
switches theme.

`light-dark()` removes the second block:

```css
:root {
  color-scheme: light dark;
  --mk-surface: light-dark(#ffffff, #1f1f1e);
  --mk-danger: light-dark(#c23a3a, #ff8a8a);
}

:root[data-mk-theme="light"] {
  color-scheme: light;
}
:root[data-mk-theme="dark"] {
  color-scheme: dark;
}
```

A one-theme token is not expressible. The switch redefines **no token at all** —
`light-dark()` resolves against `color-scheme`, so setting that on the root _is_
the theme change, and `applyThemePreference` writes one attribute.

Three preferences, not a boolean: someone who chose "follow the OS" wants the app
to keep following it at dusk, which a resolved light/dark value cannot express.
`system` **removes** the attribute rather than setting it to `"system"`, so the
CSS needs no third case.

The cost is a floor: `light-dark()` needs Chromium 123+, Safari 17.5+ or
WebKitGTK 2.44+. Tauri uses the system webview, so on Windows that is evergreen
WebView2. Recorded because it is real, not because it is expected to bite.

**Testing it is where the honesty is.** jsdom implements neither `color-scheme`
nor `light-dark()`; `getComputedStyle` hands back the literal `light-dark(...)`
string, so a colour assertion would prove only that jsdom did not parse it. The
test reads the stylesheet and asserts the _invariant_ instead — every
colour-valued token uses `light-dark()`, the override rules redefine nothing —
and the appearance is written into `docs/manual-smoke.md` as something a human
has to look at.

### The consolidation that came with it

Moving the tokens into `packages/ui` exposed that `config-form.css` was written
when they lived in the app, so it carried a hidden second palette in fallbacks:

```css
background: var(--mk-accent, #5b8def); /* the theme's accent is #4f46e5 */
```

Six of those are gone. `.mk-button` moved out of `config-form.css` — it is not a
config-form part; three packages render one — and now lives with the tokens, so
every consumer imports it from the same place instead of inheriting it from
whichever component happened to be mounted first.

---

## 4. The controls, and the rule they share

**A drag is not an intent.** Radix distinguishes `onValueChange` (every pointer
move) from `onValueCommit` (release, or a keyboard step), and only the second
reaches a driver. A drag emits a value per pointer move; sending each one is a
burst of writes per second at a bridge that tolerates about ten in total.

This is deliberately **not** debouncing. The host coordinator owns rate limiting
(task 14), and a second throttle invented here would have to be reconciled with
the real one later. Commit-only needs no timer and nothing to reconcile.

`useSliderDraft` holds the thumb still while it is being dragged, so a poll
landing mid-drag does not teleport it out from under the pointer. Releasing the
draft is seamless because `beginApply` is optimistic and synchronous — `value`
already equals what was just asked for.

### `v` is not a control

`LightColor`'s HSV carries `v`, and the colour picker deliberately does not offer
it. The Hue driver settles the question in both directions: it reports
`{ mode: "hsv", h, s, v: brightness }` and applies with `hsvToRgb(h, s, 1)` —
value in, value ignored. On these devices `v` and `LightState.brightness` are one
dimmer. Two sliders for it would fight, and one of them would appear to do
nothing.

So the brightness slider owns brightness, the picker owns hue and saturation, and
`v` is filled in from the device's current brightness at the moment a colour is
sent. Sending `1` instead — the natural-looking choice — drives the light to full
every time the user nudges the hue.

### The mode switch the union forces

`LightColor` is a discriminated union: a light is in colour-temperature mode or in
colour mode, never both. A device that supports both therefore needs a _choice_,
not two sliders side by side, which would suggest exactly the state the union was
chosen to make unrepresentable.

Switching modes is itself an intent, because there is no "colour mode, no
colour". The rule, in order: the last value seen for that mode on this device,
then a documented default (the midpoint of the advertised Kelvin range, rounded
to the slider's 50 K step so the switch and the slider agree; a warm amber for
colour — unmistakably a colour, so the switch visibly did something, but adjacent
to warm white rather than a shock in a room someone is sitting in).

---

## 5. Statuses, as data

Four of the seven statuses want the same treatment, which is invisible when
written as JSX branches and obvious as a table:

| status                 | label           | tone    | controllable | shows error |
| ---------------------- | --------------- | ------- | ------------ | ----------- |
| `unknown`              | Not read yet    | neutral | **no**       | no          |
| `idle`                 | Ready           | neutral | yes          | no          |
| `pending`              | Applying…       | warn    | yes          | no          |
| `confirmed`            | Ready           | ok      | yes          | no          |
| `reconciled-different` | Device adjusted | warn    | yes          | no          |
| `offline`              | Offline         | warn    | yes          | **yes**     |
| `faulted`              | Error           | danger  | **no**       | **yes**     |

Two entries are load-bearing enough to argue about:

- **`pending` stays controllable.** A write in flight is not a reason to lock the
  controls — on a slow bridge that is a second of dead UI, and the user's second
  thought is as valid as their first. The revision counter is what stops a late
  reply overwriting a newer intent, so nothing in the view needs to prevent one.
- **`offline` stays controllable too.** The light may be back before the next
  poll, and locking a transient state means the user cannot even try.

`reconciled-different` is deliberately not an error: a light that clamps a value
it cannot reach is normal hardware, and calling that a fault trains people to
ignore faults.

### The union is restated, not imported

`DeviceStatus` belongs to `@monkideck/host`, and `packages/ui` does not depend on
the host — the arrow runs the other way, and a view package that imports the
runtime it is rendered by is one that will eventually call into it. So the
vocabulary is restated in `device-card/status.ts`, and the drift that invites is
closed by a type-level parity assertion in the tests, where importing the host is
fine. A status added on either side and not the other stops the build.

---

## 6. Assembling it

```mermaid
sequenceDiagram
    autonumber
    participant App as App.tsx
    participant Session as session.ts
    participant Loader as loadPlugins
    participant Core as monkideck-core
    participant Store as devices store

    App->>Session: launch(deviceActions())
    Session->>Session: isTauriAvailable()? tauri : mock
    Session->>Loader: loadPlugins(discovered, { backends, grantCapabilities })
    Loader->>Core: acl_grant_host + acl_grant per plugin
    Loader->>Core: acl_seal
    Note over Loader,Core: sealed BEFORE any plugin module is imported
    Loader-->>Session: registry (+ refusals)
    Session->>Session: connections.load()
    loop each stored connection, sequentially
        Session->>Loader: driver.connect(config)
        Session->>Store: sync(origin, devices) — only when connected
    end
    Session-->>App: { session, problems }
    App->>Store: useDeviceIds()
    Note over App,Store: one card per id, each subscribed on its own
```

Three things in that picture are worth naming.

**The transport seam.** Under Tauri it is the real IPC transport; in a plain
browser it is the mock. Not a testing convenience bolted on — it is the mode the
plan asks for by name ("demoed against `plugin-fake` with no hardware present"),
and `plugin-fake` needs only `store` and `secrets`, both of which the mock backs.
A driver that wants real HTTP fails in browser mode and should: the mock answers
recorded fixtures only, so an unmatched request is reported as a missing fixture
rather than quietly reaching the network. The header says so where a user can see
it, because nobody should mistake a fixture for a light.

**`grantCapabilities` is absent in browser mode, not a no-op.** The loader treats
a present hook as a grant that happened. One that quietly did nothing would be
"a capability that appears to work but does not", one layer up from where the
manifest names that failure.

**The launch is memoised at module level.** React StrictMode runs every mount
effect twice in development, and an unguarded launch runs the whole thing twice —
wasteful in browser mode and fatal under Tauri, because `grantCapabilities` seals
the capability table on its way past and the second attempt to grant into a
sealed table fails, so the loader correctly refuses every plugin and the app
comes up empty. A module-level promise is the honest shape, because there really
is one capability table per window.

---

## 7. Registration, and why `connect` is called in a loop

```mermaid
stateDiagram-v2
    [*] --> Form
    Form --> Form: more form steps
    Form --> Connecting: last answer, schema has no awaitAction
    Form --> Awaiting: last answer, schema has an awaitAction
    Connecting --> Form: failed (message on the form)
    Connecting --> [*]: connected
    Awaiting --> Awaiting: pending, wait pollIntervalMs
    Awaiting --> Form: failed (message on the form)
    Awaiting --> TimedOut: timeoutMs elapsed
    Awaiting --> [*]: connected
    TimedOut --> Awaiting: Try again
```

The loop exists because that is the contract: a driver needing physical
confirmation returns `{ status: "pending", reason }` and says nothing more — no
callback, no subscription — and `connect` is documented as safe to call
repeatedly with the same config. Timings come from the plugin's own `awaitAction`
step, clamped by the host's `clampAwaitTimings`; a driver asking to be polled
every 10 ms for an hour is a typo, and the clamp means nobody has to decide
whether it was.

**Each attempt is awaited before the next is scheduled**, rather than fired on an
interval. An interval shorter than a slow `connect` stacks requests, and the
overlap gets worse the slower the device is — exactly backwards.

**An error is not a timeout.** `AwaitActionStep` offers "Try again" only once it
has timed out, and its copy says nobody pressed the button. So a `connect` that
_fails_ mid-wait — unreachable address, refused certificate — does not become a
fake timeout; it returns the user to the last form step with the driver's own
message, which is both truthful and the screen where the thing they need to
change actually is.

Two smaller decisions:

- The wait step is shown **before** the first attempt, so the instruction is on
  screen rather than arriving after a silent pause.
- A connect that succeeds while the record fails to save says so loudly. The
  light would work until the next restart and then vanish, and a silent success
  becomes a bug report about connections disappearing overnight.

---

## 8. What was verified

### The gates

| Gate                | Result                            |
| ------------------- | --------------------------------- |
| `pnpm test`         | 1114 passed, 9 skipped (39 files) |
| `pnpm typecheck`    | clean                             |
| `pnpm lint`         | clean                             |
| `pnpm format:check` | clean                             |
| `pnpm scan:secrets` | exit 0                            |
| `pnpm build`        | 280 modules, 3 lazy plugin chunks |

No Rust changed, so the `cargo` gates stand from task 12a. The suite went from
1018 to 1114: 98 new tests across seven files, less the two that went with
`ScaffoldCheck`. The build is worth a sentence: the three plugins come out as
separate lazy chunks, which is `discoverBundledPlugins` working through the real
Vite glob rather than a stub.

### Mutation testing

26 distinct mutations across `session.ts`, `useRegistration.ts`,
`DeviceCard.tsx`, `status.ts`, `theme.ts` and `color-mode.ts`. Twenty caught on
the first pass; of the five that survived, **three were real gaps, one mutation
was invalid, and one was unreachable**. The five were re-run after the tests were
fixed, with the invalid one re-written to actually change behaviour.

| survivor                                        | verdict                                   |
| ----------------------------------------------- | ----------------------------------------- |
| apply sends the caller's patch, not the model's | **real gap** — closed                     |
| a save failure is reported as success           | **real gap** — closed                     |
| the colour picker sends `v: 1`                  | **real gap** — closed                     |
| `offline` locks the controls                    | invalid mutation; the valid one is caught |
| a pending connection is published as empty      | **unreachable** — see below               |

The three real gaps are the ones worth reading:

- **The normalised patch.** The test applied `{ brightness: 4 }` and asserted the
  _store_ ended up ≤ 1 — which the fake driver also clamps, so it passed whichever
  patch was sent and proved nothing about this file. Fixed by spying on
  `applyState` and asserting what the **driver was handed**.
- **The save failure.** No test covered it, because the mock's host store cannot
  be made to fail. Fixed with a `Session` whose `connections.add` returns an
  error, which is a two-line stub and covers the branch exactly.
- **`v: 1`.** The mode-switch path was tested and the colour picker's own commit
  path was not — and that is the one a user hits every time they adjust a colour.

The unreachable one taught something and changed the code's comment rather than
its behaviour. `publishConnected` reads as a policy — _don't publish `pending`,
or you would wipe that connection's devices_ — and the mutation that published an
empty list survived because **it had to invent a connection id to do it**: the
pending variant of `ConnectOutcome` carries a `reason` and no `connectionId`, so
there is no key to sync under. The type is holding that line, not the check. The
comment now says so.

### Failures worth recording

**The card kept a bug alive that the store's model had already ruled out.**
`applyToDevice` originally checked for a missing driver _before_ `beginApply` and
called `devices.abandon`. `abandonPending` is for a write already in flight, so
with nothing pending it returns the entry untouched — the click vanished and the
device sat at `unknown` for ever. The fix inverts the order: begin the intent,
_then_ discover it cannot be sent, and settle it as a failure. Found by the test
written for it, which is the only reason it is a paragraph here rather than a
support ticket.

**`Toggle` rendered correctly and was anonymous.** Its `<label htmlFor={id}>`
only associates when the caller passes an `id`, and `DeviceCard` did — so every
card test passed while a standalone `<Toggle>` had no accessible name at all. It
now generates one with `useId`. Querying by role and accessible name throughout
is what surfaced it; a test reaching for `.mk-switch` would have agreed with the
bug.

**A comment claimed something React does not do.** `useSliderDraft` cleared its
draft before calling `commit`, documented as "so a throwing commit snaps the
slider back". It does not: the throw escapes the batch and the enqueued update is
discarded. The claim was removed rather than engineered around — the real handler
is an async `applyToDevice` that cannot throw, so the case does not exist.

**Radix's `disabled` is `boolean`, not `boolean | undefined`**, which
`exactOptionalPropertyTypes` refuses. Spread conditionally, the same pattern
`toManifest` and the device model already use.

**jsdom exposes no `localStorage` here**, so the theme-preference tests inject a
stub. That also made "storage that throws" — a real state in private windows —
expressible at all, which the jsdom one would not have been.

### What is not verified

Three things, all in `docs/manual-smoke.md` with the reason each cannot be
automated: both themes actually rendering (jsdom implements neither
`color-scheme` nor `light-dark()`), a slider under a real pointer (no layout, and
`ResizeObserver` is a stub), and the panel under Tauri.

That last one changed state today rather than being resolved. The real `invoke`
still has never run — but it is no longer _blocked_, it is runnable and not yet
run, with **eighteen** IPC commands riding on conventions read out of
`tauri-macros` rather than observed. That is a more urgent kind of unknown than
it was yesterday.

---

## 9. Architectural decisions

### AD-1 — `light-dark()`, not a duplicated dark block

**Decided:** every colour token carries both values; `color-scheme` is the switch.

**Alternatives:** (a) `:root` plus a `prefers-color-scheme` block, with the dark
values repeated again under `[data-mk-theme="dark"]` so the toggle wins.
(b) Runtime theming in JS.

**Why this won:** (a) writes every token three times and makes a one-theme token
easy to create and invisible to review. (b) puts colour in the layer that has the
least business owning it. The cost is a webview floor, which Tauri's evergreen
WebView2 clears.

**Revisit when:** a target platform ships a webview without `light-dark()`. The
fallback is mechanical — a duplicated block — and the structural test would need
replacing with something that compares the two blocks key for key.

### AD-2 — The status vocabulary is restated in the UI, not imported

**Decided:** `DeviceCardStatus` duplicates the host's `DeviceStatus`; a type-level
parity assertion in the tests keeps them equal.

**Alternatives:** (a) add `@monkideck/host` to the UI's runtime dependencies and
import the type. (b) have the app translate status into presentation props.

**Why this won:** (a) points the dependency arrow at the runtime the view is
rendered by, which is the first step towards a component calling into it — the
type import is harmless, the precedent is not. (b) scatters the vocabulary across
the app and leaves the card unable to own its own visual language.

**Revisit when:** a second app renders these components. Two translations of the
same vocabulary would be worse than one shared import.

### AD-3 — Commit-only writes, no debounce

**Decided:** `onValueCommit` sends; `onValueChange` only updates the local draft.

**Alternatives:** (a) debounce `onValueChange` in the control. (b) send every
change and let the coordinator throttle.

**Why this won:** (b) is correct _once task 14 exists_ and is a request flood
until then. (a) invents a second throttle that would have to be reconciled with
the real one, and picks a window with no evidence. Commit-only needs no timer.

**Revisit when:** task 14's coordinator lands. Live-follow dragging becomes
possible then, and is a real improvement — the throttle just has to be the
coordinator's.

### AD-4 — Two screens and no router

**Decided:** `view: "devices" | "add"` in `useState`.

**Alternatives:** a router (React Router, TanStack).

**Why this won:** a router is a dependency and a URL scheme for an app with two
screens and nothing worth linking to. A desktop panel has no address bar, no back
button and no deep links.

**Revisit when:** phase 2's automation rules add screens with state worth
restoring, or anything becomes addressable — a notification that should open one
device.

### AD-5 — The startup promise is module-level

**Decided:** `launch()` memoises; `resetLaunch()` exists for tests.

**Alternatives:** (a) a ref in `App`. (b) drop `StrictMode`.

**Why this won:** (a) is per-component state describing a per-window resource,
and would break the moment anything else needed the session. (b) turns off the
check that found the problem. The capability table really is one per window, and
module scope is where that lives.

**Revisit when:** the app supports more than one window. The memo becomes wrong
then, and the fix is to key it by window rather than to remove it.

---

## 10. References

### Consulted

- [MDN — `light-dark()`](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark) — and the `color-scheme` dependency that makes the toggle work
- [Radix Slider](https://www.radix-ui.com/primitives/docs/components/slider) — `onValueChange` vs `onValueCommit`, and `role="slider"` living on the thumb
- [React — `useId`](https://react.dev/reference/react/useId) — for label association without a caller-supplied id
- `docs/plans/2026-08-28-monkideck-v0-plan.md` — task 13's criteria, task 14's coordinator
- `docs/knowledges/2026-08-29-host-rendered-config-forms.md` — the form this drives, and the split it left open

### In this repository

- `packages/ui/src/theme/` — tokens, preference, toggle
- `packages/ui/src/controls/` — `Toggle`, the three sliders, `useSliderDraft`
- `packages/ui/src/device-card/` — the card, the status table, the colour-mode rules
- `apps/desktop/src/session.ts` — transport choice, launch, `applyToDevice`
- `apps/desktop/src/useRegistration.ts` — the connect/poll loop
- `packages/ui/src/__tests__/no-plugin-ids.test.ts` — the rule from §2
