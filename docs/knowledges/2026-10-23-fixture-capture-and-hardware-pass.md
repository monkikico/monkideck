# Fixture capture and the hardware pass: what the devices said back

## 1. Date and scope

**2026-10-23** (the captures' `capturedOn` reads 2026-10-22: the recorder stamps
UTC, and the work ran either side of midnight). **v0 plan task 15**, complete
on 2026-10-24 when the in-app pass was reported done. What landed:

- `scripts/record-fixtures.ts` — captures, scrubs and writes fixtures, and
  refuses to write if scrubbing missed anything.
- `fixtures/captured/` for both drivers, from a Key Light Air (firmware 1.0.3)
  and a Hue bridge BSB003 (swversion 2071524040), each with a `capture.json`
  recording the firmware.
- `captured.test.ts` for both drivers, running each over its real capture.
- Both `hardware.test.ts` suites run green against real hardware, with three
  fixes to the Hue one and a new merge-semantics case in the Elgato one.
- A new `eui-64` rule in `scripts/scan-secrets.sh`, prompted by an identifier
  nobody had documented.
- `docs/manual-smoke.md` rewritten from "claims waiting on a bridge" to
  "answers, and the in-app pass still to do".

**The in-app half** of the manual pass — pairing from the form, offline on
unplug, restart restoring connections and the keychain-held key, both themes —
needs a person at the window. It was run by the user on 2026-10-24 and
reported working, all six steps; `docs/manual-smoke.md` records the steps and
that the specifics were not written down. One older check it did _not_ cover,
`capability-denied` over real IPC, stays open there.

## 2. What was built

### Two fixture sets that answer different questions

Before this task every fixture had been written from documentation, and the
driver tests were built against them. The obvious move would be to overwrite
those files with real captures. That would have been a regression, and the
reason is worth spelling out.

The curated Hue `lights.json` holds a colour bulb, a white-ambiance bulb whose
range stops at 454 mirek rather than 500, and an on/off plug with no `dimming`.
They exist _because_ a driver that hardcodes one range or assumes every light
dims passes against a one-light fixture and fails on a real bridge. A capture is
whatever happens to be screwed into this house's ceilings. This house has no
plug, and no Light Strip on the Elgato side. Replacing the curated files would
have deleted the tests for those variants.

So the captures sit **beside** the curated sets, in `fixtures/captured/`, and
answer the other question: _does the driver read what a real device actually
sends?_

```mermaid
flowchart LR
  subgraph curated["fixtures/*.json — curated"]
    C1[shaped to cover variants<br/>plug, short-range white,<br/>Light Strip, unknown product]
  end
  subgraph captured["fixtures/captured/*.json — recorded"]
    R1[what one real device sent<br/>scrubbed, trimmed to shapes<br/>firmware in capture.json]
  end
  C1 --> D[driver.test.ts<br/>exact values, every branch]
  R1 --> T[captured.test.ts<br/>output vs. the resource it was given]
  HW[(real hardware)] --> H[hardware.test.ts<br/>skipped unless MONKIDECK_*_IP]
  HW -. record-fixtures.ts .-> R1
```

`captured.test.ts` deliberately asserts **relationships, not constants**. For
each captured Hue light it checks that `supports.color` is true exactly when the
resource has a `color` block, that the Kelvin range is the reciprocal of the
resource's mirek schema (with the bounds swapped, because the smallest mirek is
the largest Kelvin), and that `readState` reports `ct` when `mirek_valid` is
true and `hsv` when it is not. A re-capture from a different home replaces the
files without touching the test.

That freedom has a cost: a re-capture could silently lose a case. So the one
case that matters most — a colour bulb **in colour mode** — is asserted to be
present, not hoped for. A mutation check confirmed the test has teeth: replacing
`temperature?.mirek_valid === true &&` in `normalise.ts` with `true &&` fails the
colour-mode read, and nothing else.

### The recorder, and why it fails closed

`scripts/record-fixtures.ts` is plain Node with no workspace imports, like the
probe scripts beside it. It records what the hardware says, and that must not
depend on whether the driver reads it correctly.

```mermaid
sequenceDiagram
  participant R as record-fixtures.ts
  participant D as device
  participant S as Scrubber
  participant FS as disk
  R->>D: GET identity (accessory-info / api/config)
  D-->>R: serial, MAC, SSID / bridge id, MAC
  R->>S: secret(serial), secret(mac), secret(ssid)…
  Note over R,D: Hue only: poll POST /api until the link button is pressed
  R->>D: GET every resource the driver reads
  R->>D: PUT the state just read (a no-op), to record the reply shape
  R->>S: pass 1 — known fields by key
  R->>S: pass 2 — every observed literal, every EUI-64, every UUID
  R->>S: leaks(text) for every file
  alt any leak
    S-->>R: "an observed identifier (16 chars) survived"
    R-->>FS: nothing written, exit 2
  else clean
    R->>FS: write all files + capture.json
  end
```

Scrubbing is two passes plus a check:

1. **Known fields by key** — the tables in each fixtures README. `serialNumber`,
   `macAddress`, `ssid`; `bridgeid`, `bridge_id`, `mac`, `username`,
   `clientkey`, `time_zone`, every `name`.
2. **Every observed literal, wherever it appears.** The Key Light's SSID was
   found in a field nobody documented, so field rules alone are not trusted.
   Each identifier the run _saw_ — the IP, both MAC spellings, the bridge ID, the
   serial, the key, every user-chosen name — is replaced as a substring,
   case-insensitively, longest first. Hue's UUIDs are remapped consistently so
   `owner.rid` still joins a light to its device.
3. **The check.** The output is searched for each observed literal and for
   anything shaped like a private IPv4 address, a MAC, a real-looking bridge ID
   or an EUI-64. One hit and **nothing** is written — not the clean files, not
   the manifest. The error names the kind of leak and its length, never the
   value, because the message goes to a terminal.

The application key never leaves one variable. It is never printed, and the
pairing reply is scrubbed by key (`username`) _and_ by literal.

### Trimming a home to its shapes

The first paired capture was 38 lights and 50 devices, 170 KB. Scrubbed names
or not, that is a floor plan: how many lights, which rooms have spots, where the
strips run. The driver needs every _shape_ the bridge sends, not every bulb.

`trimHome` keeps the first light for each distinct signature — the sorted
top-level keys, whether it dims, its mirek schema, whether `mirek_valid` is
currently true, and its gamut type — plus the devices that own the kept lights
and the bridge. The bodies stay real responses; only `data` is shorter. On this
bridge that was 7 of 38 lights and 8 of 50 devices, recorded in
`capture.json`'s `trimmed` field.

`mirek_valid` was added to the signature after the first run, when it turned out
that a colour-mode light and the same model in white mode have identical keys.
Without it, the trim could have kept only white-mode lights and quietly stopped
testing the colour branch.

The trimmed set brought two shapes the curated fixtures never had: a
third-party colour bulb reporting `gamut_type: "other"` with a 50–1000 mirek
range (20 000 K to 1000 K), and a lantern at 222–454. That is the case for
keeping both sets in one table.

### What the hardware answered

The Hue driver was written entirely from documentation. `docs/manual-smoke.md`
listed seven claims it rested on, ordered by how much a wrong one would hurt:

| #   | Claim                                      | Answer                                                         |
| --- | ------------------------------------------ | -------------------------------------------------------------- |
| 1   | A CLIP v2 PUT merges                       | **Yes** — 30%, then `{on}` alone, read back 30.04%             |
| 2   | `bridgeid`/`bridge_id` differ only in case | **Yes** — the identity check passed on every connect           |
| 3   | `brightness: 0` is rejected                | **No** — 200; the `min_dim_level` floor is merely conservative |
| 4   | A removed key gets 401 or 403              | Not tested by removal; an invalid key gets 403 + HTML          |
| 5   | A read right after a PUT shows a fade      | **No** — 0.3004 straight after asking for 0.3                  |
| 6   | `mirek_valid` goes false in colour mode    | **Yes, with `mirek: null`** — green read back as `hsv`         |
| 7   | Undocumented fields                        | **Many**, all ignored — and one identifier (below)             |

Claim 1 was the one that mattered. The driver does not read before writing, on
the documentation's word that a PUT merges. Had it replaced, `applyState({ on:
true })` would have wiped brightness on every bulb in the house.

On the Elgato side the open question was the reverse: the driver _does_ read
before writing, because nobody knew. A raw PUT carrying only `on` left
brightness at 23, so **a Key Light Air on 1.0.3 merges**. The read–modify–write
stays (see AD-4).

### The identifier nobody listed

`/clip/v2/resource/bridge` on this bridge carries:

```json
"import": { "origin": "ecb5fa…fffe…", "time": "2026-05-14T00:26:46.000Z" }
```

That is an EUI-64 — Signify's OUI, `FFFE`, a NIC — and it is the ID of the
bridge this one was **migrated from**. A third permanent hardware identifier,
lower-case, under a key no documentation or README mentioned.

**The recorder did not catch it.** Its literal pass only replaces identifiers
this run had observed, and nothing had observed the old bridge. Its check
looked for `"bridge_id": "…"` by key. It was caught by reading the staged
output before copying it into the repo — which is why the script's usage says
to stage first. And the repository's own scanner would not have caught it
either: its `hue-bridge-id` rule is keyed on the field name too.

The fix is to match the **shape** rather than the key:

```mermaid
flowchart TD
  V["any 16 hex digits"] --> Q{"positions 7–10<br/>are FFFE?"}
  Q -- no --> P[pass]
  Q -- yes --> F{"under fixtures/?"}
  F -- yes --> B[BLOCK]
  F -- no --> W[warn]
  Z["placeholders 0000000000000001 / …02"] -. "no FFFE: pass" .-> P
```

`EUI64` in the recorder replaces any match with `0000000000000002` and counts
one in its leak check. `eui-64` in `scan-secrets.sh` blocks one inside fixture
paths and warns elsewhere, like the MAC and private-IP rules. The test-file
placeholder `AAAAAAFFFE000009` now warns, which is the honest outcome — it is
shaped like an identifier, and a reader should see that it was chosen.

## 3. What was verified

| Command / action                                                                  | Outcome                                                                                   |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `pnpm test`, `pnpm typecheck`, `pnpm lint` before starting                        | 1217 passed, clean                                                                        |
| `MONKIDECK_ELGATO_IP=… vitest run …/elgato/…/hardware.test.ts`                    | 6 / 6, including the new merge case: **MERGES**                                           |
| `node scripts/record-fixtures.ts elgato … --out <scratch>`                        | **First run: PUT → 400.** Fixed (below); second run all 200                               |
| Hue suite, first pairing attempt                                                  | Timed out — the press landed after the 240 s window                                       |
| Hue suite, second attempt                                                         | Paired, enumerated 38 lights, then **failed** in the test's own code (below)              |
| Hue suite, third attempt                                                          | **Passes**; wrote to a light that was already on; restored 100% / 4329 K                  |
| Hue suite with `MONKIDECK_HUE_LIGHT="<a colour light>"`                           | **Passes**; green read back `hsv`, 2700 K read back 2703 K; restored                      |
| `node scripts/record-fixtures.ts hue … --out <scratch>`                           | 10 files, then audited by hand: **found `import.origin`** — scrubber fixed, re-recorded   |
| Distinct-string audit of the re-recorded capture                                  | Only product names, models, firmware versions, placeholders and stand-ins remain          |
| `vitest run …/captured.test.ts` (both)                                            | 4 / 4 Elgato, 8 / 8 Hue                                                                   |
| Mutation: `mirek_valid === true &&` → `true &&` in `normalise.ts`                 | The colour-mode read test fails; the file restored byte-for-byte (`cmp`)                  |
| `cargo test -p monkideck-core -- --ignored`                                       | Real Credential Manager round-trip **ok**; badssl strict rejects / relaxed accepts **ok** |
| `scan-secrets.sh --staged` against a throwaway index holding every candidate file | 268 files, **0 blocks**, 31 warnings — all synthetic examples                             |
| grep of every candidate file for each real identifier and room name seen tonight  | No hits; the nearest is `ECB5FA0123456789`, Signify's public OUI plus an invented suffix  |
| `pnpm test` at the end                                                            | 1229 passed, 10 skipped                                                                   |

### Failures, and what fixed them

**A chunked PUT is not JSON to a Key Light.** The recorder's no-op PUT — the
exact body the light had just served — came back `400 Fail to parse JSON data`.
The driver's identical write had succeeded minutes earlier in the hardware
test. The difference was the client: `node:http` given a body through
`request.write()` with no `Content-Length` uses `Transfer-Encoding: chunked`,
and the light's embedded server evidently reads only a length-delimited body.
`fetch`, which the Elgato hardware test uses, and reqwest, which the shipping
transport uses, both send a length for a buffered body. Setting
`Content-Length` fixed the recorder; the Hue hardware test's own `node:https`
helper had the same latent bug, and now sets it too, so it tests the request
the app actually sends.

**The Hue test forgot its own key.** Its diagnostic raw `GET
/clip/v2/resource/light` sent no `hue-application-key` header, received the
bridge's 403 HTML page, and threw in `JSON.parse` — after pairing had already
succeeded. The key lives only in an in-memory map, so the fix cost another
button press. It now reads the key from the driver's keychain map, as the
brightness-zero probe already did.

**One press, one application.** The plan was for the recorder and the hardware
suite to poll together so one press would pair both — the bridge is commonly
described as accepting pairings for thirty seconds after a press. Twice, both
processes were polling through the same press and exactly one got a key,
whichever asked first. On this firmware the window admits one pairing. The
recorder's header comment, which had claimed the opposite, was corrected.

**A background child dies with its parent.** For one attempt the recorder was
started with `( … &)` inside the same background shell as the hardware test.
When the test finished, the shell exited and took the recorder with it — so a
press made after that reached nothing listening. Run each pairing process as
its own job.

**The test could have woken someone.** The Hue suite wrote to "the first
dimmable light" on the bridge. With 38 lights and the run past midnight, that
could have been a bedside lamp. It now prefers a light that is **already on**,
so it changes a lit lamp's level rather than switching on a dark room, and
`MONKIDECK_HUE_LIGHT` names a light explicitly.

## 4. Architectural decisions

### AD-1. Captures sit beside the curated fixtures, not in place of them

**Decided:** `fixtures/captured/` alongside the existing files, each with its
own test file.

**Alternatives:** overwrite the curated files with captures; or keep only the
curated files and record the captures' facts in a README.

**Why:** the two sets test different properties. Curated files are complete
over variants and wrong only where the documentation was; captures are exact
for one home and silent about every variant it lacks. Overwriting would have
deleted the plug and Light Strip coverage. README-only would leave "the driver
reads real output" as a claim rather than a test.

**Revisit when:** the curated files drift from what real devices send — the
captured tests passing while curated tests encode a shape no device produces
would mean the curated set has become fiction.

### AD-2. Scrubbing fails closed, on observed literals _and_ on shapes

**Decided:** replace known fields, then every literal the run observed, then
check for both observed literals and identifier shapes; write nothing on a hit.

**Alternatives:** field rules only (the README tables); a post-hoc scanner run;
manual review only.

**Why:** field rules miss undocumented fields — the Key Light's `wifi-info` and
the bridge's `import.origin` are both cases. Observed literals catch values in
unexpected places but cannot see identifiers the run never observed —
`import.origin` again. Shape rules catch those but cannot see free text such as
a room name. Each layer covers a gap in the others. Failing closed means a
partial write can never land half-scrubbed files in a fixtures directory where
`git add .` would pick them up.

**Revisit when:** a third device brings an identifier with no fixed shape (a
user-chosen hostname, say); then the observed-literal pass must learn it from
the identity endpoint, as it learns names today.

### AD-3. A capture is trimmed to one light per shape

**Decided:** keep the first light per signature, plus the devices that own them.

**Alternatives:** keep everything; keep a fixed number; hand-pick.

**Why:** everything is a floor plan of the owner's home and 170 KB of diff
noise. A fixed number loses shapes. Hand-picking is not reproducible. The
signature covers what the driver branches on. It must include current mode, not
only capability — learned the first time, when colour-mode lights and the same
model in white mode turned out to share a key set.

**Revisit when:** the driver starts branching on something not in the
signature (effects, gradients); add it, or the trim will drop the case.

### AD-4. The Elgato driver keeps its read–modify–write

**Decided:** no change to `applyState`, despite the light merging partial PUTs.

**Alternatives:** send only the patched fields, dropping one GET per apply.

**Why:** the evidence is one model on one firmware. A Light Strip, a Mini or a
future firmware that replaces would make `{ on: true }` reset brightness, and
the failure would be silent. The cost of keeping it is one extra GET against a
LAN device with no published rate limit. That is an optimisation forgone, not a
bug left in.

**Revisit when:** the coordinator's limiter shows Elgato applies queuing behind
their own reads, or a second Elgato model confirms merging.

### AD-5. Firmware lives in a sidecar `capture.json`, not in each file

**Decided:** one manifest per capture directory, with device model, firmware,
each file's method/path/status, and the trim summary.

**Alternatives:** a `_capture` key inside each JSON body; a header comment.

**Why:** JSON has no comments, and a metadata key inside a body changes the
body. The driver ignores unknown keys, so tests would still pass, but the
fixture would no longer be what the device sent — the very property a capture
exists to have. The plan's risk note asked for firmware "in each fixture file";
the sidecar meets its purpose (a future mismatch is diagnosable) without that
cost. `captured.test.ts` reads the manifest to name its `describe` block, so the
firmware appears in every test report.

**Revisit when:** a single directory needs captures from two firmware versions.

### AD-6. `eui-64` warns outside fixtures rather than blocking everywhere

**Decided:** the same path-based severity as `mac-address` and `private-ip`.

**Alternatives:** block everywhere; exempt known placeholders.

**Why:** a test that exercises the wrong-bridge refusal needs a bridge-shaped ID
that is not the fixture placeholder, and that is a legitimate need. Blocking
would force `secrets-allow` markers on test files, training people to add them.
Inside `fixtures/`, a match reliably means an unscrubbed recording, so it
blocks. This is the trade-off already recorded for the other device-identifier
rules in the secret-scanning entry.

**Revisit when:** warnings become numerous enough that nobody reads them.

## 5. References

- Philips Hue developer documentation, **CLIP API v2** — the `light`,
  `device` and `bridge` resources, `mirek_schema`, `mirek_valid`, `gamut_type`;
  developers.meethue.com/develop/hue-api-v2/api-reference/
- Philips Hue developer documentation, **v1 configuration API** — `POST /api`
  with `devicetype`, error 101 "link button not pressed", and the
  unauthenticated `GET /api/config`; developers.meethue.com/develop/hue-api/7-configuration-api/
- IEEE Registration Authority, _Guidelines for Use of Extended Unique Identifier
  (EUI), Organizationally Unique Identifier (OUI), and Company ID (CID)_ —
  the MAC-48 → EUI-64 mapping by inserting `FFFE`, which is why a bridge ID is
  a MAC in disguise.
- RFC 9112, _HTTP/1.1_, §6.1 (Transfer-Encoding) and §6.3 (message body
  length) — what a server must do with a chunked body, and what a minimal one
  evidently does not.
- Node.js documentation, `http.request` — a request written with
  `request.write()` and no `Content-Length` header is sent with
  `Transfer-Encoding: chunked`; nodejs.org/api/http.html#httprequestoptions-callback
- RFC 5737, _IPv4 Address Blocks Reserved for Documentation_ — `192.0.2.x` in
  every fixture and test.
- Earlier entries this builds on: `2026-08-28-public-repo-secret-scanning.md`
  (path-based severity), `2026-08-29-elgato-driver.md` and
  `2026-08-29-hue-driver.md` (the claims tested here).
