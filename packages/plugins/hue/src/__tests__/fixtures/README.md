# Hue fixtures

## Where these came from

Two sets, answering two different questions.

**The files in this directory** were written from documentation and shaped on
purpose — a colour bulb, a short-range white, a plug — so that every variant the
driver must handle is exercised whether or not a given home has one. Their
shapes are now **confirmed** against a real bridge: partly on 2026-08-29
(BSB003, swversion 2071401010, unauthenticated endpoints only), and in full on
2026-10-23 (swversion 2071524040, paired). The documentation was right about
every field the driver reads, including `mirek: null` in colour mode.

**`captured/`** is what a real bridge actually sent, recorded by
`scripts/record-fixtures.ts`, scrubbed, and trimmed to one light per distinct
shape — 7 of 38 lights, 8 of 50 devices. The firmware is in
`captured/capture.json`. `captured.test.ts` runs the driver over these and
compares its output with the resource it was given, so a re-capture from a
different home replaces the files without editing the test.

| File                       | Result                                                               |
| -------------------------- | -------------------------------------------------------------------- |
| `bridge-config.json`       | **exact** — all ten field names match, `bridgeid` upper-case         |
| `pairing-link-button.json` | **byte-for-byte** what the bridge sends when the button is unpressed |
| `auth-denied.html`         | captured verbatim, 432 bytes                                         |
| `pairing-success.json`     | **shape confirmed** — `[{ "success": { "username": … } }]`           |
| CLIP v2 files              | **shape confirmed**; real resources carry many more fields, ignored  |

The real capture added two light shapes the curated set lacks — a third-party
colour bulb with `gamut_type: "other"` and a 50–1000 mirek range, and a lantern
at 222–454 — which is exactly the case for keeping both sets. The answers to the
seven open claims are in `docs/manual-smoke.md`.

### What the confirmed half changed

`auth-denied.json` describes the **documented** CLIP v2 error shape. The bridge
does not use it for an authentication failure: a bad or missing application key
gets **HTTP 403 with a 432-byte `text/html` page** on every v2 resource. Both
fixtures are kept, because the JSON shape is what the spec promises and a
different firmware may yet send it.

That page is worth reading once. It says _"Oops, there appears to be no lighting
here"_ and never mentions authentication — so `describeErrors` correctly finds
nothing to quote, and the driver's own sentence is the **only** thing telling a
user to press the link button again.

## What each file is

| File                       | Endpoint                              | Notes                                             |
| -------------------------- | ------------------------------------- | ------------------------------------------------- |
| `bridge-config.json`       | `GET /api/config` (v1, no credential) | The identity probe. Reduced body, as unauthed.    |
| `pairing-link-button.json` | `POST /api` (v1)                      | Error 101 — the expected answer until pressed.    |
| `pairing-success.json`     | `POST /api` (v1)                      | Carries the application key as `username`.        |
| `pairing-refused.json`     | `POST /api` (v1)                      | Error 7 — a refusal that must stop the poll loop. |
| `bridge.json`              | `GET /clip/v2/resource/bridge`        | `bridge_id`, authenticated.                       |
| `lights.json`              | `GET /clip/v2/resource/light`         | Three deliberately different lights.              |
| `light-colour-mode.json`   | `GET /clip/v2/resource/light/<id>`    | Same bulb, `mirek_valid: false`.                  |
| `devices.json`             | `GET /clip/v2/resource/device`        | Product names, joined by `owner.rid`.             |
| `put-accepted.json`        | `PUT /clip/v2/resource/light/<id>`    | A reference, **not** state. Hence the read-back.  |
| `auth-denied.json`         | any v2 resource, 403                  | The **documented** JSON error shape.              |
| `auth-denied.html`         | any v2 resource, 403                  | What a real bridge sends. Captured verbatim.      |

`lights.json` holds a colour bulb, a white-ambiance bulb whose mirek range stops
at 454 rather than 500, and an on/off plug with no `dimming` at all. The three
exist so that "capability is read, not guessed" is exercised rather than
asserted — a driver that hardcoded one range or assumed every light dims passes
a one-light fixture and fails on a real bridge.

## Scrubbing — read before committing a capture

This is a public repository, and these files sit under a `fixtures/` path where
the secret scanner **blocks** rather than warns.

| Field                         | Why it must go                                           |
| ----------------------------- | -------------------------------------------------------- |
| `username` (pairing response) | **the application key — full control of the bridge**     |
| `clientkey`, if ever present  | the Entertainment API credential                         |
| `bridgeid` / `bridge_id`      | a permanent hardware identifier — see below              |
| `mac` (in `/api/config`)      | the bridge's MAC, served unauthenticated                 |
| `import.origin` (v2 `bridge`) | **another** bridge's ID — the one this was migrated from |
| `replacesbridgeid`, if set    | likewise                                                 |
| `metadata.name`, any `name`   | the owner's room and lamp names                          |
| resource `id`s (UUIDs)        | random per installation; remapped, joins preserved       |
| `time_zone`                   | where the owner lives                                    |
| any `192.168.*` host          | private address; blocked inside `fixtures/`              |

`scripts/record-fixtures.ts` does all of this, then refuses to write if any
identifier it observed, any private address, any MAC or any EUI-64 survives.
It also trims a home to one light per distinct shape: a full resource list is a
floor plan — how many lights, which rooms have spots — and the driver needs the
shapes, not the bulbs.

### The bridge ID is a MAC address in disguise

A Hue bridge ID is a MAC with `FFFE` spliced into the middle — an EUI-64. So it
is exactly as identifying as a MAC, and the scanner's `mac-address` rule **cannot
see it**, because there are no colons. That is why `scan-secrets.sh` carries a
separate `hue-bridge-id` rule, and why it now matches `bridge_id` as well as
`bridgeid` — CLIP v2 uses the underscored spelling, and the original rule only
knew the v1 one.

**Redacting the `mac` does not redact the bridge ID.** It is tempting to assume
the ID is just the advertised MAC in another format, and on the bridge tested
here it is not: same OUI, different low byte, so the ID is derived from an
interface `/api/config` never mentions. Two independent identifiers; scrub both.

Note also that `GET /api/config` serves the MAC and the bridge ID to **anyone on
the network, with no credential**. That is the bridge's design, not a mistake in
this driver, but it means a capture of the very first request already contains
two identifiers.

**And there was a third.** The first paired capture (2026-10-23) found
`"import": { "origin": "ecb5fa…" }` in `/clip/v2/resource/bridge` — lower-case,
under a key no documentation mentioned, holding the ID of the bridge this one
was migrated from. A rule keyed on `bridge_id` cannot see it, and nor could the
recorder's first draft, which replaced only the identifiers it had already
observed. Both now match the EUI-64 shape itself — six hex digits, `FFFE`, six
hex digits — wherever it appears: `eui-64` in `scan-secrets.sh`, and `EUI64` in
the recorder. Its placeholder is `0000000000000002`.

### The two placeholders, and why they look the way they do

- **Bridge ID `0000000000000001`.** The scanner exempts an ID whose first ten
  characters are all zero, because no real bridge can look like that — the first
  half is a manufacturer OUI. A structurally valid ID is needed here or the
  driver's own validation would reject the fixture, so the exemption is what
  makes an honest fixture possible.
- **Application key `REDACTED-not-a-real-key`.** Under the scanner's
  30-character floor, so it passes; obviously not a credential, so nobody treats
  it as one. Do **not** replace it with a realistic-looking 40-character string:
  that is what the rule is for, and it will block.

Use `192.0.2.x` (RFC 5737 TEST-NET-1) for any address, as the tests do.
