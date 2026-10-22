# Host-rendered config forms: rendering a plugin's questions without running a plugin's code

**Date:** 2026-08-29
**Scope:** v0 plan task 12 — a Radix renderer for plugin-declared `ConfigSchema`,
covering both trivial IP entry and Hue's multi-step pairing wait. Also a new
`@monkideck/test-utils` package, and a repo-wide test-infrastructure fix that
had been silently breaking component tests.

---

## 1. The problem this shape solves

The host has to ask the user for connection details, and it cannot know what to
ask. "Type an IP address" and "press the button on your bridge while I poll"
have nothing in common, and the host has never heard of either device.

The Stream Deck SDK answers this by letting a plugin ship its own HTML — a
"Property Inspector". The underlying insight is right and worth keeping. The
implementation is wrong for MonkiDeck, and increasingly wrong the closer plugins
get to being loadable at runtime: plugin-authored markup needs a UI sandbox or a
plugin can reach the rest of the app, it escapes the design system so every
plugin looks slightly different, and it cannot be tested without rendering a
plugin's DOM.

`plugin-api/src/config-schema.ts` (task 3) chose the declarative alternative: a
plugin describes **what to ask**, the host decides **how it looks**. Task 12 is
the "how it looks" half, and its central property is that **no plugin code and
no plugin markup is involved in rendering at all**. A plugin contributes strings.

```mermaid
graph LR
  subgraph plugin["a plugin — untrusted"]
    S["ConfigSchema<br/>steps · fields · labels"]
  end
  subgraph ui["@monkideck/ui — the host's own elements"]
    CF["ConfigForm"]
    FC["ConfigFieldControl"]
    AA["AwaitActionStep"]
    V["validate.ts"]
    CF --> FC & AA & V
  end
  subgraph coord["coordinator — plan task 14"]
    L["the connect / poll loop"]
  end
  S -- "data only" --> CF
  CF -- "onSubmitStep(values, secrets)" --> L
  L -- "stepIndex · awaitState · stepError · busy" --> CF
  L -- "values" --> D["driver.connect"]
  L -- "secrets" --> K["ctx.secrets → OS keychain"]
```

---

## 2. What was built

Five files under `packages/ui/src/config-form/`:

| File                            | Job                                                               |
| ------------------------------- | ----------------------------------------------------------------- |
| `validate.ts`                   | Field validation, the secret split, and timing clamps. No React.  |
| `fields/ConfigFieldControl.tsx` | One field: label, input, help, error, ARIA wiring.                |
| `AwaitActionStep.tsx`           | The "press the button" step. Renders; does not poll.              |
| `ConfigForm.tsx`                | Walks a step, owns field state, validates, emits.                 |
| `config-form.css`               | Every rule the host's. No selector can be reached by plugin data. |

### It is controlled on `stepIndex`, and that is the load-bearing decision

Advancing through a schema is not a UI concern. Deciding whether a form step
succeeded means calling `connect`. Deciding whether an `awaitAction` step is done
means polling `connect` on an interval until it stops answering `pending`.

Both belong to the coordinator (task 14), because whoever drives that loop must
also own rate limiting — one throttle in one place is the whole reason plugins do
not own I/O. A renderer that owned the step index would have to own `connect`
too, and `packages/ui` would then depend on the transport.

So the caller says which step to show and is told when one is completed. What is
left in this package is rendering, validation and accessibility — all testable
with no transport at all, which is why the whole suite runs in 3 seconds.

A consequence worth noticing: because the caller accumulates values across steps,
**the renderer never holds a completed config**, and never holds secrets from a
previous step at all.

---

## 3. Where a secret could leak, and the one line that stops it

The contract says a secret field's value is absent from `connect`'s config
argument, "so that a plugin cannot accidentally persist it". That promise is kept
in exactly one place — `splitValues` in `validate.ts` — because that function is
the only path by which a form's inputs become a config object:

```ts
switch (field.kind) {
  case "secret":
    secrets[field.key] = value;   // ← the whole promise
    break;
  ...
}
```

Everything else is support for that line:

- `type="password"`, so it is masked.
- `autoComplete="new-password"` rather than `"off"` — browsers widely **ignore**
  `off` on password inputs and offer a saved credential anyway, which is the one
  thing this field must not invite.
- `spellCheck={false}`, because a spellchecker may ship text to a remote service.
- **A secret is never seeded from `initialValues`**, even when a caller offers
  one. Going back a step must not re-display a credential, and re-displaying one
  is how it ends up copied somewhere it should not be.

### No shipped plugin declares a secret field

Worth stating plainly, because it changes how much to trust this code: Hue's
application key is **issued by pairing**, not typed, and Elgato has no credential
at all. `plugin-fake` does not declare one either. So `kind: "secret"` is entirely
speculative surface — the most likely part of the contract to be wrong when
something finally needs it. The tests use a synthetic schema and say so.

---

## 4. A plugin-supplied regular expression is untrusted input

`ConfigField.pattern` is a serialised regex the host compiles and runs. That is a
real trust boundary with two failure modes, and neither is obvious.

**It might not compile.** Caught; the field is then left unvalidated. This
**fails open** on purpose. Trapping a user in a form they cannot submit, because
of a bug in a plugin, is worse than letting the value through — and the value is
about to be checked again anyway, because both shipped drivers re-validate their
address in `connect` and return `contract` if it is wrong.

That is the framing to keep: **the form's validation is a courtesy; the driver's
is the gate.** Getting it backwards would be a security mistake, because a plugin
shipping a permissive pattern would then appear to have been validated.

**It might backtrack catastrophically.** `(a+)+$` against a long string will hang
the webview, and JavaScript offers no way to time out a regex. Mitigated by
capping what is tested at 512 characters — blow-up is superlinear in _input_
length, so the cap bounds it — and by capping the pattern itself.

Neither is a complete defence, and in v0 it does not need to be: plugins are
in-repo and reviewed, so a hostile pattern implies a hostile plugin already in
the tree. When plugins become runtime-loadable, the answer is to run the match in
a worker with a deadline. Recorded rather than solved.

Two smaller things the tests pinned down:

- **No `g` flag.** A global regex is stateful through `lastIndex`, so the same
  input would validate differently every other call — a bug that presents as "the
  form randomly rejects my address".
- **No anchors are added.** A pattern without `^`/`$` matches a substring, which
  is usually not what its author meant — but adding them would silently change
  the rule a plugin declared and make its `patternMessage` a lie.

---

## 5. The `awaitAction` step renders; it does not poll

```mermaid
sequenceDiagram
  participant U as user
  participant F as AwaitActionStep
  participant C as coordinator (task 14)
  participant D as driver

  C->>F: awaitState { waiting, reason, elapsedMs }
  F->>U: instruction + progress + "…60s left"
  loop every clamped pollIntervalMs
    C->>D: connect(config)
    D-->>C: pending("Waiting for the link button")
    C->>F: awaitState { elapsedMs += interval }
  end
  alt someone presses it
    D-->>C: connected
    C->>F: (advances stepIndex)
  else the clamped timeout elapses
    C->>F: awaitState { timedOut }
    F->>U: "Nothing was changed" + Try again
  end
```

`clampAwaitTimings` is exported so **the coordinator uses the same numbers the
form displays**. A bar counting to sixty seconds while the loop gives up at
thirty is worse than no bar. It enforces:

- a **poll floor of 500 ms**, because a plugin declaring 10 ms would hammer the
  device it is waiting for, and the Hue bridge tolerates roughly ten commands per
  second in total;
- a **timeout ceiling of five minutes** — the contract's own words are "a pairing
  flow may not hang indefinitely";
- and that the timeout is never shorter than one poll, or the loop gives up
  before it has asked even once.

The `pending` reason — "Waiting for the bridge's link button" — is shown verbatim
as text, because the host has no way to write that sentence itself.

---

## 6. `pluginId` is the rule worth defending

`dangerouslySetInnerHTML` is unlikely to arrive by accident. `pluginId` is very
likely: it is in scope everywhere a device is, and `if (pluginId === "hue")` is
the shortest path past any awkward difference between two drivers. The moment
that lands, the plugin list is hardcoded into the view layer and
`DeviceDescriptor.supports` — which exists precisely to prevent it — is
decoration.

So `__tests__/no-plugin-markup.test.ts` reads the shipped sources and asserts:

- no `dangerouslySetInnerHTML`, `innerHTML`, `insertAdjacentHTML`,
  `document.write`, `eval`, `new Function`, or stylesheet injection anywhere in
  `packages/ui`;
- no `pluginId` anywhere in `config-form`;
- no driver import.

You cannot prove that negative by rendering: a test that renders a schema with
`<script>` in a label proves that one schema is handled, not that the package has
no escape hatch. The escape hatches are countable and greppable, so reading the
sources is both stronger and cheaper. Same ESLint-plus-structural split the repo
already uses for `plugin-api`'s zero-dependency rule and the host's Tauri
boundary.

Both rules were verified by injecting real violations and watching them fail:

```
dangerouslySetInnerHTML={{ __html: field.help }}  in ConfigFieldControl → fails
const pluginId = "hue";                            in ConfigForm       → fails
```

### `@monkideck/test-utils`, because the stripper now has two callers

That test needs comments stripped before scanning, or it fires on the doc comment
in `ConfigForm.tsx` that _names_ the thing it forbids — a boundary test that
punishes documentation gets the documentation deleted.

`packages/plugins/__tests__/no-ambient-io.test.ts` already had a character-walk
stripper for the same reason. Copying it would have meant two copies of a
security-relevant helper, which will eventually differ in one place — the exact
thing the plugins boundary test was consolidated to avoid earlier the same day.

So it moved to a new one-file package with its own tests. Its "does not eat code"
test is the load-bearing one: a stripper that removed too much would make **every
assertion in every boundary test silently vacuous**.

---

## 7. What was verified

### The gates

```
pnpm test          959 passed | 9 skipped (968)     32 files
pnpm typecheck     clean
pnpm lint          clean
pnpm format:check  clean
pnpm scan:secrets  exit 0
```

`packages/ui` contributes 4 test files and 70 assertions.

### The tests are driven by the real shipped schemas

`ConfigForm.test.tsx` imports `@monkideck/plugin-fake` and `@monkideck/plugin-hue`
and pulls `configSchema` off the activated drivers. ESLint forbids
`packages/ui/**` from importing a driver and carries
`ignores: ["**/__tests__/**"]` — this is why.

A copy of Hue's schema pasted into the test would pass forever after Hue's real
one changed. Importing the shipped article is the only version of this test that
can fail when it should, and it is confined to a file that ships nothing.

It pays off immediately: the test asserting the pattern message expects "four
numbers separated by dots", which is _Hue's_ `patternMessage`, not a fixture.

### Mutation testing

39 mutations, **all caught** — but only after two rounds.

| Survivor / miss                       | What it was                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F7 do not clamp `awaitAction` timings | **Real gap.** Both shipped schemas declare in-range timings, so nothing could observe the clamp. Added a test with a schema asking for eleven days, asserting the countdown shows the clamped five minutes.        |
| U5, F6                                | **My mutations were wrong**, not the tests: one had stale indentation after Prettier reformatted, and one targeted `ConfigForm.tsx` for a line that lives in `ConfigFieldControl.tsx`. Both caught once corrected. |

The first round confirmed the things most worth confirming: putting a secret into
the config object, rendering a secret as plain text, letting autofill offer a
saved credential, submitting without validating, seeding a secret from
`initialValues`, and dropping `aria-invalid` are all caught.

### A repo-wide test bug, found by accident

Thirteen tests failed on their first run with symptoms that made no sense — an
input whose value read `"bridge.local192.0.2.20"`, and an assertion expecting two
inputs finding three.

**React Testing Library's automatic cleanup only registers when `afterEach` is a
global**, and `vitest.config.ts` sets `globals: false` deliberately. So cleanup
never ran, and every `render` in a file accumulated in the same document.

This had been true since the scaffold. It went unnoticed because
`ScaffoldCheck.test.tsx` has two tests whose queries happened not to collide —
which is exactly how this class of bug survives: it does not fail, it waits.

Fixed centrally in `vitest.setup.ts` with `afterEach(cleanup)` and a comment
explaining the `globals: false` interaction, so the next component test does not
rediscover it.

---

## 8. Architectural decisions

**AD-1 — the renderer is controlled on `stepIndex`.**
Advancing a schema requires calling `connect`; polling an `awaitAction` step
requires an interval. Both belong to the coordinator that owns rate limiting.
_Alternative:_ let the form own the step and take an `onAdvance` promise.
Rejected — it drags the transport into `packages/ui` and makes the whole suite
async. _Revisit if_ a schema ever needs a branch the caller cannot compute, which
would mean the schema had grown conditionals and is a bigger change than this.

**AD-2 — validation fails open.**
An uncompilable pattern lets the value through; the driver is the gate.
_Alternative:_ fail closed, refusing everything the pattern cannot approve.
Rejected: a plugin bug would lock the user out of their own hardware, and the
value gets checked again a moment later regardless. _Revisit if_ the form ever
becomes the only validation for something — at which point the right fix is to
give that thing a driver-side check, not to change this.

**AD-3 — untrusted regexes are bounded by input length, not sandboxed.**
512 characters caps the backtracking a hostile pattern can cause.
_Alternative:_ a worker with a deadline, or a non-backtracking engine. Rejected
for v0 as disproportionate: plugins are in-repo and reviewed. _Revisit_ the day
plugins load at runtime — this is on the list with the capability ACL, which is
defence-in-depth for the same reason.

**AD-4 — one field component, not three.**
`text`, `number` and `secret` differ by four attributes and share all the label,
help, error and ARIA plumbing.
_Alternative:_ a file per kind, as the plan sketched. Rejected: it triples the
accessibility wiring and gives it three places to drift apart — the part most
likely to be subtly wrong and least likely to be noticed. _Revisit if_ a field
kind arrives that is genuinely a different control, such as a picker or a
toggle.

**AD-5 — `@monkideck/test-utils` exists rather than a second copy of the stripper.**
Two callers, one security-relevant helper.
_Alternative:_ duplicate ~70 lines. Rejected on the second caller, the same day
the plugins boundary test was consolidated for the same reason. _Revisit:_ if it
ever grows past a handful of helpers it should be split by concern rather than
becoming a junk drawer.

**AD-6 — RTL cleanup is registered globally rather than per file.**
The interaction with `globals: false` is non-obvious and the failure is quiet.
_Alternative:_ `afterEach(cleanup)` in each test file. Rejected: it is a repo-wide
property of the runner configuration, and per-file means the next person to forget
it gets a mysterious failure. _Revisit if_ `globals` is ever turned on, at which
point this becomes redundant but harmless.

---

## 9. References

- **WAI-ARIA Authoring Practices — form errors and `aria-describedby`** — <https://www.w3.org/WAI/ARIA/apg/> — the pattern behind wiring both help text and error into one `aria-describedby`, in that order.
- **MDN, `autocomplete` attribute** — <https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/autocomplete> — why `new-password` and not `off` on a credential field.
- **Radix Primitives — `Label`, `Progress`** — <https://www.radix-ui.com/primitives> — `Progress.Root` carries `role="progressbar"`, so the accessible name has to come with it.
- **Testing Library — auto-cleanup** — <https://testing-library.com/docs/react-testing-library/api#cleanup> — the `afterEach`-must-be-global condition that §7 turned up.
- **OWASP, Regular expression Denial of Service** — <https://owasp.org/www-community/attacks/Regular_expression_Denial_of_Service_-_ReDoS> — the failure mode behind the input cap.
- **Elgato Stream Deck SDK — Property Inspector** — <https://docs.elgato.com/streamdeck/sdk/guides/property-inspector> — the design this deliberately diverges from, and the insight it is right about.
- Earlier entries, particularly [the plugin contract](./2026-08-28-plugin-api-contract.md) (why `awaitAction` exists instead of a timer capability) and [the Hue driver](./2026-08-29-hue-driver.md) (the schema this renders, and where its application key really comes from).
