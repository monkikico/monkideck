# The first real driver: writing Elgato without an Elgato

**Date:** 2026-08-29
**Scope:** v0 plan task 10 (SG-4) — `packages/plugins/elgato/`: the Key Light family over its local HTTP API, plus the loader-test changes that a second bundled plugin forced.
**Delivered:** four source files and four test suites. **674 TypeScript tests** (up from 541), 99 Rust tests unchanged. All 19 mutations caught on the first run.

---

## 1. The constraint that shaped everything

The driver was written with no Key Light to test against. The plan anticipated
that and gave a two-part instruction in task 10's risk note:

> Record fixtures from the actual hardware available rather than trusting
> documentation, and treat unknown variants as brightness + CT only.

So it was built the second way first — distrusting its own fixtures by design,
which is section 3 — and shipped with fixtures marked **"synthetic, not recorded
from hardware"** rather than quietly hoping.

Then a Key Light Air turned up on the LAN, and section 7 is what happened when
the driver met it. That ordering is worth keeping in mind while reading: nothing
below was designed knowing the answer.

---

## 2. What the driver is

Three endpoints on port 9123, plain HTTP, **no authentication of any kind**. A
Key Light answers anyone who can reach it. That is the device's entire security
model, and it is why the manifest reads:

```json
"capabilities": { "http": { "hosts": [{ "pattern": "*.*.*.*:9123" }] } }
```

No `secrets`, no `store`. The design doc called this out as the point of
declaring capabilities per plugin — _"the Elgato driver needs no secret at all,
precisely the asymmetry the `secrets: true` declaration exists to express"_ — and
a test now asserts it rather than leaving it as prose:

```ts
expect(Object.keys(MANIFEST.capabilities).sort()).toEqual(["http"]);
```

The `:9123` suffix is doing real work. `monkideck-core` treats a pattern without
a port as the scheme's default port only, so this grant cannot reach SSH or a
router admin page on the same host — a property established in task 6 and now
inherited for free.

```mermaid
graph LR
    UI[host coordinator] -->|"connect / readState / applyState"| D["elgato driver"]
    D -->|"ctx.http.request"| C["createPluginContext"]
    C --> T["transport → core"]
    T -->|"allowlist: *.*.*.*:9123"| L["Key Light :9123"]

    subgraph "the driver, three files"
      A["api.ts — wire shapes, status → error kind"]
      N["normalise.ts — mired↔K, 0-100↔0-1"]
      V["variants.ts — which Elgato is this"]
    end
    D --- A
    D --- N
    D --- V
```

---

## 3. Variant detection, and why the product name is only a hint

The criterion says `supports` is derived from the variant: Key Light family
reports `color: false`, Light Strip reports `color: true`. The obvious
implementation is a lookup on `productName`, and it is the fragile one — a
product released after the table was written matches nothing, which is exactly
what the plan's risk note warns about.

So the name is a **first guess** and the light payload gets the final word:

```ts
const color =
  evidence.hasHueSaturation || (guess?.color === true && !evidence.hasTemperature);
```

This corrects in both directions, and both are tested:

| Situation                                         | Result                                |
| ------------------------------------------------- | ------------------------------------- |
| Light Strip currently reporting `temperature`     | no colour picker                      |
| Unrecognised product reporting `hue`/`saturation` | colour picker                         |
| Unrecognised product reporting `temperature`      | brightness + CT (the plan's fallback) |
| Unrecognised product reporting neither            | brightness + CT                       |

A colour device reporting only hue/saturation gets **no `ct` range**: nothing has
evidenced that it accepts a temperature, and over-promising makes the UI draw a
control the device will refuse.

That last point had a consequence I only noticed while writing the test for it.
The doc comment claimed `listDevices` recomputed `supports`, and the code used
the value frozen at `connect`. Rather than fix the comment, I fixed the code —
recomputing is the better behaviour (a Light Strip that switches mode gains its
`ct` range), it is nearly free because `listDevices` has just fetched the
payload, and the host's store already compares descriptors so a stable device
causes no re-render. The cached copy is updated too, because `readState` and
`applyState` consult `supports` to decide how to interpret a light.

---

## 4. Read–modify–write, and an honest reason for the extra round-trip

`applyState` does GET → merge → PUT, sending the **whole** light array.

The tempting alternative is to PUT only the fields in the patch. Whether that
works depends on the device merging rather than replacing, and that is not
documented — so with no hardware to establish it, relying on it would be
guessing about behaviour that silently resets a field. One extra GET per apply
buys not having to guess.

```mermaid
sequenceDiagram
    participant H as host
    participant D as driver
    participant L as light

    H->>D: applyState(ref, { brightness: 0.8 })
    D->>L: GET /elgato/lights
    L-->>D: { on: 1, brightness: 34, temperature: 213 }
    Note over D: merge — temperature and on survive
    D->>L: PUT { lights: [{ on: 1, brightness: 80, temperature: 213 }] }
    L-->>D: { on: 1, brightness: 80, temperature: 213 }
    D-->>H: the device's own answer, normalised
```

The returned state is the device's answer, never an echo of the patch. Devices
clamp, and the host's reconciliation exists to notice when they do — which is
why `applyState` returns state rather than `void`.

Two smaller decisions in the same file:

- **The colour modes are mutually exclusive on the wire.** Setting `temperature`
  deletes `hue`/`saturation` and vice versa; leaving both would ask the device to
  be in two modes at once.
- **HSV's V and the device's brightness are one channel.** Reading, `v` mirrors
  `brightness` — inventing `1` would be a lie about the colour. Writing, an
  explicit `brightness` wins over `v` as the more specific instruction.

---

## 5. Errors: what is the device's fault and what is the plugin's

`ctx.http.request` returns `Ok` for any completed round-trip, so this driver is
where an Elgato status becomes an error kind. The mapping is short because the
device is simple:

| What happened                       | Kind        | Why                                                   |
| ----------------------------------- | ----------- | ----------------------------------------------------- |
| DNS / connect / timeout             | `transport` | passed straight through from the host                 |
| Any non-2xx                         | `device`    | no authentication exists, so there is no `auth`       |
| 2xx with an unparseable body        | `device`    | the device sent it; no plugin is at fault             |
| `config.ip` is not an IPv4 address  | `contract`  | the host renders the schema and applies its `pattern` |
| A connection `connect` never opened | `contract`  | the host asked about something it never opened        |

The `device`-not-`contract` line matters more than it looks. `contract` marks a
_plugin_ as misbehaving, and the host's design says a contract error faults the
connection. A Key Light returning HTML because a captive portal intercepted the
request would, under the wrong kind, blame the driver and fault a device that is
fine.

Transport errors are **passed through unchanged** rather than re-wrapped, so the
`retryable` flag and the kind the coordinator backs off on survive.

---

## 6. `globalThis.fetch` sails past ESLint

`eslint.config.js` has forbidden `fetch`, `setInterval`, `setTimeout`,
`localStorage` and `sessionStorage` in `packages/plugins` since task 3. The
criterion for this task repeats it: "contains no `fetch` and no `setInterval`".

`no-restricted-globals` matches **bare identifiers only**. So this file adds a
source-reading test, and rather than assume the gap, I measured it — injecting
each spelling into `api.ts` in turn:

| Injected                          | ESLint       | `no-ambient-io.test.ts` |
| --------------------------------- | ------------ | ----------------------- |
| `fetch(url)`                      | 1 error      | fails                   |
| `globalThis.fetch(url)`           | **0 errors** | fails                   |
| `import … from "@monkideck/host"` | 1 error      | fails                   |

`globalThis.` is not a contrived spelling — it is how you write it in code meant
to run in more than one environment, which makes it the form most likely to
arrive by accident. The structural test covers twelve capabilities including
`WebSocket`, `EventSource`, `indexedDB` and the `Function` constructor, and each
rule is checked against a snippet it must reject so a regex that stops matching
fails loudly rather than approving everything.

### The test that punished its own documentation

The first version scanned raw text and failed immediately — on the driver's own
doc comment, which _names_ the globals it promises not to call. A boundary test
that makes documentation a build failure gets the documentation deleted, so the
scan now strips comments first.

A comment stripper that ate real code would open a silent hole, so it is a
character walk rather than a regex (`"http://x"` is not a comment, and neither is
`` `http://${ip}:9123` ``), and it has its own tests — including one asserting it
does _not_ eat `globalThis.fetch("x")` following a comment. A final test asserts
the driver still contains the word `setInterval` somewhere in prose, so stripping
comments cannot quietly become a reason to stop writing them.

---

## 7. What was verified, and what went wrong

**Gates.** `pnpm typecheck`, `pnpm lint`, `pnpm format:check` clean. 674 TS tests
across 21 files. Rust untouched: 99 tests, clippy clean. Secret scan: no blocks.

**Mutation testing: 19 mutations, all caught on the first run** — including `on`
read as truthiness rather than `=== 1`, the product name overriding the payload
evidence, the PUT dropping the unpatched lights, and `listDevices` reusing the
frozen `supports`.

### The escaping bug that a regex with no test would have hidden

`IPV4_PATTERN` needs to exist as a string, because `configSchema` fields carry a
serialised regex the host compiles. Writing it out as a string literal produced:

```ts
"^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.…";
```

`"\d"` is not a syntax error in JavaScript — the unknown escape is dropped, so
the pattern silently became `2-4d` and would have matched nothing that looks like
an address, in a field whose whole job is validation. Caught by reading the bytes
back rather than by any test, which is the uncomfortable part.

The fix removes the hazard rather than the symptom: one regex **literal** is the
source of truth and the string is `IPV4.source`. Two spellings cannot diverge if
there is only one.

### A second bundled plugin broke the host's loader tests

`discoverBundledPlugins` globs `packages/plugins/*/manifest.json`, and until now
that was one plugin. Two of the host's loader tests assumed it:

- "loads it with no refusals" ran with backends providing `secrets` and `store`
  but not `http`, so the new plugin was refused — correctly.
- "refuses it when the host cannot back its declared capabilities" asserted on
  `refusals[0]`, which was no longer plugin-fake's.

Both were the tests' assumptions, not a regression. The fixes made them stronger
rather than merely green: the first now backs every capability and asserts
**every bundled plugin** loads cleanly, so a broken manifest in any future plugin
fails there; the second looks its refusal up by plugin id rather than by index. A
third test was added asserting the capability asymmetry between the two manifests
directly.

---

## 7b. Then it met a real Key Light

`scripts/probe-elgato.mjs` sweeps the local /24 for port 9123 and dumps whatever
answers. It found one: a Key Light Air on firmware 1.0.3. `hardware.test.ts` —
skipped unless `MONKIDECK_ELGATO_IP` is set, mirroring the `#[ignore]`d hardware
tests in `core/tests/` — then drove the driver through the whole lifecycle
against it, with a real `fetch` standing in for the Tauri transport but the
**real** `createPluginContext` in between.

```
connected:     Key Light Air · { brightness: true, color: false, ct: 2907–6993 }
readState:     { on: false, brightness: 0.65, color: { mode: "ct", kelvin: 4348 } }
after on+20%:  { on: true,  brightness: 0.2,  color: { mode: "ct", kelvin: 4348 } }
after 3000K:   { on: true,  brightness: 0.2,  color: { mode: "ct", kelvin: 3003 } }
restored:      { on: false, brightness: 0.65, color: { mode: "ct", kelvin: 4348 } }
```

It works. Three things fell out of it that no fixture could have told us.

**The device quantises, exactly as task 9 assumed.** Asked for 3000 K it answered
**3003 K**, because mired 333 is the nearest value it has. That is the whole
premise of `sameKelvin` — that agreement is a tolerance question and `===` would
make `confirmed` unreachable — and it had until now been argued from the
arithmetic of a reciprocal unit rather than observed. It is nice to be right; it
would have been much better to find out here than after shipping.

Note also the line above it: `after on+20%` kept `kelvin: 4348` even though the
patch named only `on` and `brightness`. That is read–modify–write working on real
hardware, which is the thing it was built defensively for.

**`accessory-info` carries three fields documentation never mentioned** —
`hardwareRevision`, `macAddress`, and a `wifi-info` block. The driver ignored all
three, which is the correct behaviour and is now a tested one: the fixture keeps
them so "reads four fields, ignores the rest" survives the next firmware that
adds a fifth.

**One of those fields is a privacy leak.** `wifi-info.ssid` is _the name of the
network the light is on_ — in a capture destined for a `fixtures/` directory in a
public repository. The secret scanner blocks MAC addresses and private IPs there,
and would have caught two of the three; it has no rule for an SSID, and nor would
anyone think to write one before seeing it. So:

- the fixture carries `"REDACTED"` for the SSID, MAC and serial — **not**
  plausible-looking fakes, since a MAC-shaped placeholder trips the scanner
  anyway and a fake serial invites someone to treat it as real;
- the fixtures README now leads with a table of what must go and why;
- CLAUDE.md's "unscrubbed device fixtures" line names the SSID explicitly,
  because "device fixtures contain identifiers" reads as _IPs and serials_ and
  this is neither.

**What is still unverified**, and now recorded in `docs/manual-smoke.md` rather
than implied: no Light Strip, Key Light Mini or plain Key Light was available, so
`light-strip.lights.json` remains a guess and the other two are assumed identical
to the Air. And whether a **partial** PUT merges is still unknown — which is
precisely why `applyState` does not depend on it.

## 8. Architectural decisions

### AD-1: `connectionId` is the IPv4 address

**Decision.** One connection is one device at one address, and the id is that
address.

**Alternatives.** (a) The `accessory-info` serial number. More stable across DHCP
changes, but every request needs the address anyway, so this only adds a map to
keep in step. (b) A generated UUID. Stable and meaningless — worse in a log line,
and it would still need the address stored beside it.

**Revisit when** there is somewhere to persist device identity. See AD-3.

### AD-2: Evidence from the payload overrides the product-name table

**Decision.** `guessVariant` proposes; `evidenceFrom` disposes.

**Alternatives.** (a) Name only. Rejected: it is the failure mode the plan's risk
note describes, and it makes every new product a code change. (b) Payload only.
Tempting, and nearly right — but the name is what produces a readable `model`
string for the UI, and a device that happens to be off may report a thinner
payload.

**Revisit when** a device is found whose payload does not distinguish its modes.
The answer would then be to ask the device, not to trust the name harder.

### AD-3: No device identity check, and it is written down

**Decision.** The driver does not verify it is still talking to the same light.

**The gap, stated plainly:** if DHCP moves a Key Light and hands its old address
to a different one, this driver will control the new device under the old
connection. Hue defends against the equivalent by recording the bridge ID at
pairing.

**Why not now.** Doing it needs somewhere to persist the serial number, which
means declaring `store` — and v0 has no reconnect-across-restart path for that
check to protect. Declaring a capability for a defence that has nothing to defend
yet is the opposite of what the capability model is for.

**Revisit when** connections persist across restarts. Record the serial at
`connect` and refuse a reconnect where it differs, exactly as Hue will with its
bridge ID.

### AD-4: The manifest declares `http` and nothing else

**Decision.** No `secrets`, no `store`.

**Alternatives.** (a) Declare `store` speculatively for future device identity.
Rejected — see AD-3, and because every capability that does not exist cannot be
misused. (b) Declare `secrets` for symmetry with Hue. Rejected: the asymmetry is
the point, and it is now asserted by a test.

**Revisit when** AD-3 is acted on.

### AD-5: Fixtures are synthetic, and say so at the top

**Decision.** Ship documentation-derived fixtures with a README that opens by
saying they are not real captures.

**Alternatives.** (a) Wait for hardware. Rejected: it would block SG-4 entirely
and the UI depends on nothing here. (b) Ship them without the caveat. Rejected
for the obvious reason — a fixture that looks recorded gets trusted like one.

**Revisit at** task 15, when the diff against real captures is the interesting
artefact.

---

## 9. References

Consulted directly while building this:

- `docs/plans/2026-08-28-monkideck-architecture-design.md` §5 — the Elgato/Hue
  comparison table (plain HTTP on `:9123`, poll only, 1 connection → 1 light,
  colour on the Light Strip only) and §"Two security details fixed now" for the
  capability asymmetry this manifest expresses.
- `packages/plugin-api/src/{state,driver,config-schema}.ts` — `DeviceSupports`,
  the `ConnectOutcome` shape, and the `pattern`/`patternMessage` fields the
  config form declares.
- `packages/plugin-api/src/version.ts` — the one-runtime-value rule, which is why
  `normalise.ts` writes out `1e6 / x` again instead of importing the host's copy.
- `core/src/acl.rs` — the default-port rule that makes `*.*.*.*:9123` a tight
  grant rather than a broad one.
- `packages/host/src/transport/mock-transport.ts` — the fixture-keyed double
  built in task 8, used here for the first time as intended.

The Elgato local API's endpoint paths and payload shapes are widely documented in
community projects; **none of it was verified against a device here**, which is
the subject of section 1 and of the fixtures README.

Repo documents this entry builds on:

- `docs/knowledges/2026-08-29-ts-transport-adapter.md` — the mock transport, and
  AD-2 there on why it enforces no core policy.
- `docs/knowledges/2026-08-29-device-model-and-reconciliation.md` — the host-side
  units and tolerances this driver converts into.
- `docs/knowledges/2026-08-28-plugin-api-contract.md` — the contract this driver
  is the second real implementation of.
