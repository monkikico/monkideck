# The Hue driver: a credential, a colour space, and an identity check that promises less than it looks like

**Date:** 2026-08-29
**Scope:** v0 plan task 11 (SG-5) — the Philips Hue driver: link-button pairing,
the application key in the OS keychain, CLIP v2, one bridge to N lights, CIE xy
colour conversion, and bridge-ID verification. Also a consolidation of the
plugin boundary test and two fixes to the secret scanner that this work exposed.

---

## 1. What makes this driver different from the last one

The Elgato driver (task 10) talks plain HTTP to a device with **no
authentication of any kind** and gets back one light. Everything hard about it
was inference: which product is this, what can it do, does a partial write merge.

Hue inverts almost all of that.

|                        | Elgato                             | Hue                                          |
| ---------------------- | ---------------------------------- | -------------------------------------------- |
| Transport              | HTTP, port 9123                    | **HTTPS**, port 443, self-signed certificate |
| Credential             | none                               | a permanent application key                  |
| Devices per connection | one                                | **N**, and the set changes at runtime        |
| Capability             | inferred from the payload          | **reported** by the bridge                   |
| Colour                 | HSV directly on the wire           | **CIE xy**, needing a gamut to interpret     |
| Write semantics        | undocumented, so read–modify–write | documented merge, so write directly          |
| Write response         | the new state                      | a **reference**, so read back after          |
| Identity               | unverified, a known gap            | bridge ID, checked twice                     |

Each of those differences produced a decision, and the interesting ones are
where the obvious answer is wrong.

```mermaid
graph TB
  subgraph webview["webview — untrusted"]
    D["hue driver<br/>index.ts"]
    P["pairing.ts<br/>identity + credentials"]
    C["clip-v2.ts<br/>HTTP + wire shapes"]
    N["normalise.ts<br/>wire ↔ contract"]
    K["color.ts<br/>xy ↔ hue/saturation"]
    D --> P & C & N
    N --> K
    P --> C
  end
  subgraph host["@monkideck/host"]
    CTX["PluginContext<br/>http · secrets · store · log"]
  end
  subgraph core["monkideck-core — Rust"]
    ACL["acl.rs<br/>*.*.*.*:443 accept-invalid-cert"]
    HTTP["transport/http.rs<br/>lenient TLS client"]
    SEC["transport/secrets.rs<br/>OS keychain"]
  end
  BR["Hue bridge"]

  C --> CTX
  P --> CTX
  CTX --> ACL --> HTTP --> BR
  CTX --> SEC
```

---

## 2. Two APIs, because pairing never moved

Everything at runtime is **CLIP v2** — `/clip/v2/resource/*`, authenticated with
a `hue-application-key` header. Two endpoints are still **v1**, and both are
load-bearing rather than legacy debt:

- `POST /api` is the only endpoint that issues an application key. Signify never
  replaced it.
- `GET /api/config` is the only endpoint that answers with **no credential at
  all**, and it reports the bridge ID.

That second one turns out to be the most important request the driver makes, for
reasons that have nothing to do with what it returns. See §4.

---

## 3. Pairing, without a timer

The plugin contract deliberately has **no timer capability**. Waiting for
someone to press a physical button was the one plausible use for one, and the
contract answers it differently: the driver declares an `awaitAction` step, and
the _host_ calls `connect` on the declared interval until it stops answering
`pending`.

So `connect` has to be a pure function of "what is true right now", safe to call
five times in ten seconds, accumulating nothing on the way.

```mermaid
sequenceDiagram
  participant H as host coordinator
  participant D as hue driver
  participant B as bridge
  participant KC as OS keychain

  H->>D: connect({ ip })
  D->>B: GET /api/config  (no credential)
  B-->>D: { bridgeid }
  D->>D: recorded bridge for this address?
  Note over D: mismatch → auth error, stop.<br/>Nothing has been sent yet.
  D->>KC: secrets.get(bridge/<id>/application-key)
  KC-->>D: null

  loop every 2 s, up to 60 s
    D->>B: POST /api { devicetype }
    B-->>D: [{ error: { type: 101 } }]
    D-->>H: pending "Waiting for the link button"
  end

  Note over B: someone presses the button
  D->>B: POST /api { devicetype }
  B-->>D: [{ success: { username } }]
  D->>KC: secrets.set(bridge/<id>/application-key)
  D->>B: GET /clip/v2/resource/bridge  (authenticated)
  B-->>D: { bridge_id }
  D->>D: compare with the claimed id
  D->>B: GET /resource/light, GET /resource/device
  D-->>H: connected(connectionId = bridge id, devices[])
```

Three details in that flow are worth pulling out.

**`pending` is not a failure, but only error 101 is `pending`.** The v1 endpoint
answers `[{ "error": { "type": 101, "description": "link button not pressed" } }]`
until someone presses it. Any _other_ error — a full whitelist, a malformed
request — is a real refusal and must stop the loop. Treating every error as
"not yet" would leave the user watching a sixty-second countdown for something
that was never going to succeed.

**`devicetype` names the application, never the machine.** The convention is
`app#device`, and most implementations put the machine's host name in the second
half, where it then sits in the bridge's whitelist and in any packet capture. On
a personal machine that is usually a person's name. The constant
`"monkideck#desktop"` is used instead. The cost is that two computers pairing
with one bridge look identical in the Hue app's list; that is a fair trade.

**`generateclientkey` is deliberately not requested.** It would return a second
credential, for the Entertainment streaming API, which v0 does not use. The
cheapest secret to protect is the one that was never issued.

---

## 4. The bridge ID check, and being precise about what it buys

This is the part of the driver most likely to be misread, so it is worth being
exact.

The manifest declares `"tls": "accept-invalid-cert"`, because the bridge serves
its local API with a self-signed certificate and strict verification cannot
succeed against an IP address. `CLAUDE.md` has carried a line since task 1
saying that accepting the certificate "is only safe **because** the bridge ID is
verified on reconnect".

Implementing it showed that sentence claims more than the mechanism delivers,
and the line has been corrected.

**What the check actually defends against: reaching the wrong device.** DHCP
hands the bridge's old address to a printer, an NAS or a television. Without a
check, the driver would send a Hue application key — permanent full control of
every light in the house — to whatever picked up the lease. That is a mundane,
likely, and entirely preventable failure, and it is prevented by ordering:
`readClaimedBridgeId` runs **first**, against the unauthenticated endpoint, and
a mismatch stops the connection before the credential exists in the function.

**What it does not defend against: someone in the path.** A bridge ID is not a
secret. An attacker who can answer at the bridge's address can read the real ID
off the network and claim it at both endpoints. Both checks pass; the key is
handed over. What would actually defeat that is pinning the bridge's
certificate — whose common name _is_ the bridge ID — and the transport offers
only `strict` or `accept-invalid-cert`, nothing in between. That is recorded as a
follow-up rather than papered over. v0's threat model is a home LAN.

The second check, against the authenticated `/clip/v2/resource/bridge`, catches
a narrower thing: a bridge whose two endpoints name **different** IDs, which is
broken or hostile either way.

```mermaid
stateDiagram-v2
  [*] --> ProbeIdentity: connect({ip})
  ProbeIdentity --> Mismatch: recorded ≠ claimed
  ProbeIdentity --> HaveKey: key found for claimed id
  ProbeIdentity --> Pairing: no key for claimed id
  Pairing --> Pairing: error 101 → pending
  Pairing --> Failed: any other error
  Pairing --> HaveKey: success → keychain
  HaveKey --> Mismatch: authenticated id ≠ claimed
  HaveKey --> Recorded: ids agree
  Recorded --> Connected: lights enumerated
  Mismatch --> [*]: AuthError
  Failed --> [*]: DeviceError
  Connected --> [*]
  note right of ProbeIdentity
    No credential has been sent yet.
    This is the whole point of the ordering.
  end note
```

### Where the credential lives, and why the path matters

The key goes to `ctx.secrets` — the OS keychain — under
`bridge/<bridgeId>/application-key`.

That path is not a naming convenience. It means the key for bridge A is
**unreachable without naming bridge A**, so "record the bridge at pairing" is not
a field somebody can forget to check; it is the shape of the storage. A reviewer
looking for the recording step and expecting a `store` write will not find one,
which is why this paragraph exists.

The address→bridge binding _is_ in `ctx.store`, at `paired-address/<ip>`, and it
is deliberately **not** in the keychain: it is an IP and a bridge ID, both
already visible to anything on the LAN, and filling the keychain with
non-credentials makes it harder to reason about what a leak would cost.

It is written **only after** the authenticated check passes, so the record means
"this address was verified end to end" rather than "something claimed this here".
Mutation testing caught that this ordering had no test; there is one now.

---

## 5. Colour: xy, a gamut, and a matrix pair that is not a matrix pair

The contract is explicit that **the host never sees xy** — an xy coordinate is
uninterpretable without knowing a particular bulb's primaries, and a bulb's
primaries are the bulb's business. So `color.ts` converts, and the host sees hue
and saturation.

Converting xy to a hue angle requires choosing an RGB working space, and
different choices put the same xy at different angles. A wide-gamut space clips
fewer of the bulb's colours, which sounds like the better answer.

It is not, because of **which round-trip has to be tight**. The values on this
boundary come from and go to a colour picker rendered in a browser, which is
sRGB by construction. Choosing sRGB makes `hsv → xy → hsv` exact for every
colour the UI can produce — the path a user exercises every time they drag the
picker and watch the state come back. A wider space would trade that for
fidelity in colours the UI cannot express.

### Philips' published matrices are not inverses of each other

The conversion guide on the Hue developer site gives an RGB→XYZ matrix and an
XYZ→RGB matrix. Inverting the first gives `1.6118` in the top-left where the
second says `1.4628`. They are from different sources, and code that copies both
round-trips with a drift that is worst for saturated colours — where it is least
likely to be noticed and most likely to be blamed on the bulb.

The first version of `color.ts` avoided that by transcribing the standard sRGB
D65 pair instead, and asserting in a test that they multiply to the identity.
That test passed at six decimal places and the round-trip test **failed**: hue
came back 3e-5° off. The published pair are each rounded to seven significant
digits _independently_, so they are inverses only to about 1.4e-7, and that is
enough to stop a colour round-tripping to itself.

The fix was to stop transcribing the second matrix and **derive** it:

```ts
export const XYZ_FROM_RGB = [/* the one matrix that is written down */];
export const RGB_FROM_XYZ = invert3(XYZ_FROM_RGB);
```

Now the pair is exact by construction and there is no residual to budget for.
The published inverse still has a job — it lives in the _test_, as an external
reference, because a typo in the forward matrix would invert perfectly and only a
comparison against something external notices that the numbers stopped being
sRGB.

### Value is the dimmer, not the colour

`LightColor`'s HSV carries a `v`, but a Hue light keeps chromaticity
(`color.xy`) and brightness (`dimming.brightness`) in separate fields. So
`color.ts` deals only in hue and saturation, at a fixed value of 1, and
`normalise.ts` attaches `v` from the dimmer. Mixing them would produce a
conversion whose output depended on the brightness slider.

### The gamut triangle

CLIP v2 reports each bulb's gamut directly, so there is no lookup table. A
requested colour is clamped to the nearest point on that triangle before being
sent — pure sRGB blue sits just outside gamut C (x 0.15 against a boundary at
about 0.1535), so this is the ordinary case, not a contrived one. Clamping means
the driver knows what it asked for, instead of letting the bridge substitute
something of its own choosing.

A **degenerate** gamut — three collinear points — falls back to gamut C. That
guard earns its place: three collinear points are not obviously wrong on
inspection, but every colour clamps onto a line, so the bulb shows a handful of
shades and nothing in the driver looks broken.

```mermaid
graph LR
  HS["h, s<br/>from the UI"] --> RGB["hsvToRgb at v=1"]
  RGB --> LIN["inverse gamma"]
  LIN --> XYZ["× XYZ_FROM_RGB"]
  XYZ --> XY["x = X/(X+Y+Z)<br/>y = Y/(X+Y+Z)"]
  XY --> CL["clamp to the bulb's gamut"]
  CL --> WIRE["color.xy on the wire"]

  WIRE2["color.xy from the bridge"] --> CL2["clamp to gamut"]
  CL2 --> XYZ2["X=x/y, Y=1, Z=(1-x-y)/y"]
  XYZ2 --> LIN2["× RGB_FROM_XYZ"]
  LIN2 --> NORM["normalise to the peak channel"]
  NORM --> GAM["gamma"]
  GAM --> HS2["rgbToHsv → h, s<br/>(v comes from the dimmer)"]
```

---

## 6. `LightProfile`: caching capability without caching state

Writing a patch needs facts about a light that never change — does it dim, how
dim can it go, which mirek range, which gamut. Reading its `on` and `brightness`
is _state_, and state belongs to the host; a driver-side copy would be a second
source of truth to keep in step.

Those two things arrive in the same JSON object, so caching "the light resource"
would quietly mean caching both. `profileOf` splits them at the boundary, and
`toWirePatch` takes the **profile**, not the resource — so there is no path by
which stale state could reach a write. The property is structural rather than a
convention someone has to remember.

The cache is refreshed on every `readState`, which means polling keeps it fresh
for free. Without that, a bulb swapped for a different model at the same id would
keep its old `supports` until the next `listDevices`, and `applyState` would
send a `dimming` field to a light that no longer dims.

---

## 7. Small decisions that a test had to pin down

**Colour temperature wins over colour, which is the opposite of Elgato.** A Hue
colour bulb sitting at 2700 K reports _both_ a `color_temperature.mirek` and the
`color.xy` equivalent of that white, simultaneously. `mirek_valid` is the
bridge's own statement of which is the real setting. Preferring xy would show a
colour picker with a washed-out orange selected every time someone chose a warm
white.

**Never send `dimming.brightness: 0`.** Zero is not "off" to a bridge — off is
`on: false` — and firmware rejects a dimming level of zero as out of range, so a
slider dragged to the bottom would fail the apply rather than dim the light. The
value is floored at the light's own `min_dim_level`. The tempting alternative,
turning brightness 0 into `on: false`, is wrong for a reason the contract states
directly: absent fields mean "leave alone", so a patch naming only `brightness`
must not also change `on`.

**Refuse what a light cannot do; do not drop it.** Dropping an unsupported field
would make `applyState` report success while the colour never changed — the
failure mode that gets reported as "the app is broken" and debugged for an hour.

**The Kelvin bounds swap when converting from mirek.** The smallest mirek is the
largest Kelvin. Getting it backwards produces a range whose minimum exceeds its
maximum, which the host's `clampKelvin` collapses to a single value — a bug that
presents as "colour temperature does not move" rather than as a unit error.

**`/api/config` and `/clip/v2/resource/bridge` disagree about case.** The first
reports `bridgeid` upper-case, the second `bridge_id` lower-case, for the same
bridge. A case-sensitive comparison would fail on _every_ reconnect, and fail in
the most convincing direction: an `auth` error telling the user to re-pair
hardware that is working perfectly.

---

## 8. One boundary test for every plugin, not one per plugin

Task 10 added `no-ambient-io.test.ts` to the Elgato package: a source-reading
test that catches `globalThis.fetch` and `window.setInterval`, which ESLint's
`no-restricted-globals` cannot see because it matches bare identifiers only.

Adding Hue would have meant a second copy — and a rule table that exists twice is
a rule table that drifts, silently, in whichever copy someone forgets. The rule
is not a property of one driver anyway; it is a property of _being a plugin_.

So it moved to `packages/plugins/__tests__/no-ambient-io.test.ts`, which
discovers plugin directories rather than listing them. A plugin added tomorrow is
covered the moment its directory exists. The Elgato copy is gone.

Both rules were verified by injecting real violations and watching them fail:

```
globalThis.fetch("https://example.com")  in hue/src/clip-v2.ts   → test fails
import { clampKelvin } from "@monkideck/host"  in hue/normalise  → "hue imports more than the contract"
```

---

## 9. What was verified

### The gates

```
pnpm test          886 passed | 4 skipped (890)     27 files
pnpm typecheck     clean
pnpm lint          clean
pnpm format:check  clean
pnpm scan:secrets  exit 0, 23 warnings (all pre-existing 192.168.* in host tests)
cargo test -p monkideck-core   99 passed
cargo clippy --workspace --all-targets   clean
```

The Hue package contributes 5 test files and about 210 assertions.

### Mutation testing

57 mutations in total. The first pass ran 46 and **8 survived**:

| Survivor                                | What it turned out to be                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C4 keep negative channels               | **dead code.** `rgbToHsv` already clamps, so the explicit `Math.max(channel, 0)` changed nothing. Removed; the comment now describes the real mechanism, and `rgbToHsv`'s own clamp got tests so the reliance is not spooky.                                        |
| H2 ignore errors in a 200 envelope      | real gap. A CLIP v2 200 can carry a non-empty `errors` array; nothing tested it. Now covered in `clip-v2.test.ts`.                                                                                                                                                  |
| H3 schema pattern stops matching        | real gap. `IPV4_PATTERN` feeds the host-rendered form; nothing asserted it agreed with `isIpv4`. Now tested — including the exact **dropped-`\d`-escape** shape that bit the Elgato driver in task 10.                                                              |
| I10 record the address before verifying | real gap. Nothing asserted the address record is _not_ written when verification fails.                                                                                                                                                                             |
| I12 do not refresh the profile on read  | real gap. Nothing covered the poll refreshing cached capability.                                                                                                                                                                                                    |
| N7, I2, I6                              | **invalid mutations.** Mine did not model what they claimed — N7 produced a mangled expression that still returned an error, I2 read the keychain instead of sending a header, and I6 removed a log line rather than the best-effort behaviour. Rewritten properly. |

After the fixes and the rewrites, **all 57 are caught**.

The C4 result is the interesting one, and it is the same lesson as task 9's
survivor S4: a mutation that survives is not always a missing test. Sometimes it
is code that cannot be tested because it does nothing, and the honest fix is to
delete it rather than to write a test that passes either way.

### Two failures worth recording

**The colour round-trip did not round-trip.** The first run reported a hue error
of 3e-5°, which is far above float noise. The cause was the transcribed matrix
pair (§5). Deriving the inverse fixed it, and the round-trip is now exact to
1e-9 for every colour gamut C can reach.

**And then it "failed" again for a completely different reason.** The next run
reported an error of **1.37°** — for four fully-saturated blues. Those were not
drifting; they were being **clamped**, correctly, because sRGB blue is outside
gamut C. The test's filter asked "is the output in gamut?", which is always true,
that being the function's entire job. It should have asked "was the point moved?"
— which needs the _unclamped_ point, obtained by converting through a
deliberately oversized reference gamut. The filter now does that, and asserts
that some colours _were_ skipped, so it cannot quietly stop filtering.

That is the same class of mistake as task 8's "test that passed by doing
nothing": a guard whose condition can never be false.

### Two fixes to the secret scanner

Writing the fixtures exposed two gaps, both found by trying to write an honest
fixture and discovering what the scanner would and would not see:

1. **`hue-bridge-id` only matched `bridgeid`.** CLIP v2 spells it `bridge_id`,
   which is what a recorded v2 fixture actually contains — so the rule was blind
   to the modern spelling. Now matches both.
2. **`hue-username-field` matched alphanumerics only.** Real application keys
   contain `-` and `_`, so a dashed key went straight through. Character class
   widened.

Both rules also gained a **documented placeholder exemption**, because a fixture
needs a structurally valid bridge ID or the driver's own validation rejects it.
The exemption is `0{0,9}[1-9A-Fa-f]` — "a non-zero digit within the first ten
characters" — which lets `0000000000000001` through and cannot match a real
bridge, whose first half is a manufacturer OUI.

Verified in an isolated repository rather than by reasoning about the regex:

```
leak.json    BLOCKED ×5 — hue-username-field, private-ip, mac-address, hue-bridge-id ×2
clean.json   clean
```

Note that `pnpm scan:secrets` (`--all`) reads `git ls-files`, so it sees
**tracked** files only. An untracked fixture is invisible to it; the pre-commit
hook is what catches those, at `git add` time. Worth knowing before concluding a
new file is clean.

### And a correction to CLAUDE.md

The line claiming the bridge-ID check makes accepting the certificate "safe" now
says what it actually defends against, and what it does not. §4 has the detail.

### What is not verified

**No bridge was available, so every fixture is written from documentation.** The
seven claims that only hardware can settle are listed in `docs/manual-smoke.md`,
ordered by how much they would hurt. The first is the one to read: _does a CLIP
v2 PUT merge or replace?_ The driver does not read before writing on the strength
of the documented answer. If it replaces, `applyState({ on: true })` wipes the
brightness, and the fix is Elgato's read–modify–write.

The Elgato driver was also written blind and, on first contact with real
hardware, turned up three undocumented fields and one privacy leak. Expect the
same here.

---

## 10. Architectural decisions

**AD-1 — `connectionId` is the bridge ID, not the address.**
The Elgato driver uses the address, and its header comment records that device
identity is therefore unverified. A bridge has an identity that survives DHCP and
is checked on every connect, so using it makes the check load-bearing rather than
advisory, and a log line naming a connection names a specific piece of hardware.
_Alternative:_ the address, for symmetry with Elgato. Rejected because symmetry
with a known gap is not a virtue. _Revisit if_ a future device type has no stable
identity and the asymmetry becomes confusing — the answer then is to give the
host a notion of verified versus unverified identity, not to weaken this one.

**AD-2 — the application key is namespaced by bridge ID in the keychain.**
`bridge/<id>/application-key`. Recording the bridge at pairing becomes the shape
of the storage rather than a field to remember to check.
_Alternative:_ one key plus a `store` entry naming the bridge. Rejected: two
things that must agree, and nothing forces them to. _Revisit if_ a bridge can ever
change its ID, which would strand the key — recovery today is to re-pair.

**AD-3 — the unauthenticated identity probe runs first, before the credential.**
This is the only mitigation available against sending a Hue application key to
whatever inherited the bridge's DHCP lease.
_Alternative:_ authenticate first and check the ID from the authenticated
resource, one request instead of two. Rejected: it gets the ordering exactly
backwards on the one thing that matters. _Revisit if_ the transport gains
certificate pinning, which would make identity a transport property and this a
belt-and-braces check rather than the primary one.

**AD-4 — `accept-invalid-cert` is scoped to `*.*.*.*:443`, and the port is
written out.**
`monkideck-core` treats a pattern with no port as the scheme's default only, so
writing `:443` means this plugin's relaxed-TLS grant cannot be pointed at a
router admin page on 8443.
_Alternative:_ a narrower pattern once the bridge's address is known. Not
possible — the manifest is static and the address is user-supplied. _Revisit if_
mDNS discovery lands, which would let the grant be issued per discovered host.

**AD-5 — sRGB as the colour working space.**
The round-trip that must be tight is the one through the UI's own colour space,
and the UI is a browser.
_Alternative:_ a wide-gamut space, clipping fewer of the bulb's colours.
Rejected: it trades an exact round-trip on the path users exercise for fidelity
in colours the UI cannot produce. _Revisit if_ the UI ever renders in a
wide-gamut space (`display-p3`), at which point the working space should follow
it.

**AD-6 — the XYZ→RGB matrix is derived, not transcribed.**
Two independently rounded 7-digit matrices are inverses only to 1.4e-7, which is
enough to break a round-trip. Deriving makes the pair exact by construction.
_Alternative:_ transcribe both and loosen the tolerance. Rejected: it budgets for
an error that need not exist, and the budget would have to be justified again
every time someone tightened a test. _Revisit:_ never, but keep the test that
compares the derived matrix against the published table — it is the only thing
that catches a typo in the forward matrix.

**AD-7 — `LightProfile` separates capability from state.**
So the driver can cache what never changes without caching what the host owns.
_Alternative:_ cache the whole light resource and be careful. Rejected: "be
careful" is not a mechanism. _Revisit if_ a device appears whose capability
changes with its state, which would collapse the distinction.

**AD-8 — the plugin boundary test covers all plugins from one file.**
A rule table that exists twice drifts silently.
_Alternative:_ one per plugin, as task 10 had. Rejected on the second plugin.
_Revisit if_ a plugin ever needs a legitimate exception — the answer then is a
per-plugin allowlist inside the one file, not a second file.

**AD-9 — the scanner gained a placeholder exemption rather than the fixtures
gaining a fake.**
A fixture needs a structurally valid bridge ID, and any realistic-looking one
trips the rule — correctly. The exemption is defined so that no real bridge can
satisfy it.
_Alternative:_ add the fixtures directory to `.secretsallow`. Rejected: that
would disable _every_ rule for exactly the path where fixtures need them most.
_Revisit if_ a second field needs the same treatment, which would suggest a
general "documented placeholder" convention instead of per-rule carve-outs.

---

## 11. References

A note on honesty first: **this driver was written from existing knowledge of the
Hue APIs, not from a live read of the documentation during implementation.** That
is precisely why nothing here is treated as confirmed and why
`docs/manual-smoke.md` lists seven specific claims for hardware to settle. The
sources below are what the design draws on and what should be re-checked against
a real bridge.

- **Philips Hue CLIP API v2 reference** — <https://developers.meethue.com/develop/hue-api-v2/api-reference/> — resource shapes for `light`, `device` and `bridge`; the `{errors, data}` envelope; `mirek_schema`, `min_dim_level`, `gamut_type`.
- **Hue getting-started / pairing** — <https://developers.meethue.com/develop/hue-api-v2/getting-started/> — the v1 `POST /api` exchange, `devicetype`, `generateclientkey`, and error 101.
- **Hue "Supported colour gamuts"** — <https://developers.meethue.com/develop/application-design-guidance/color-conversion-formulas-rgb-to-xy-and-back/> — gamut A/B/C triangles, and the RGB↔xy matrices that are **not** mutual inverses (§5).
- **Bruce Lindbloom, RGB/XYZ matrices** — <http://www.brucelindbloom.com/index.html?Eqn_RGB_XYZ_Matrix.html> — the sRGB D65 pair used as the external reference in `color.test.ts`, and the companding equations.
- **IEC 61966-2-1 (sRGB)** — the 0.04045 / 0.0031308 companding thresholds.
- **RFC 5737, "IPv4 Address Blocks Reserved for Documentation"** — <https://www.rfc-editor.org/rfc/rfc5737> — the `192.0.2.0/24` addresses used throughout the tests.
- **IEEE EUI-64** — why a Hue bridge ID is a MAC with `FFFE` spliced in, and therefore why it is a hardware identifier the scanner's MAC rule cannot see.
- Earlier entries in this logbook, particularly [the Elgato driver](./2026-08-29-elgato-driver.md) (the contrast this entry is built on), [the thin device model](./2026-08-29-device-model-and-reconciliation.md) (why quantisation is a tolerance question) and [the plugin contract](./2026-08-28-plugin-api-contract.md) (why there is no timer capability).
