# Elgato fixtures

## Where these came from

The **shape** of every file here is confirmed against a real Elgato Key Light Air
(firmware 1.0.3, board type 200) on 2026-08-29. The **values** are invented, and
the identifying fields are redacted — see Scrubbing below.

They started out written from documentation alone, which is why the driver is
built to distrust them: `variants.ts` prefers evidence from the light payload
over the product name, and an unrecognised product falls back to brightness and
colour temperature. That belt-and-braces design is worth keeping even now that
one variant is confirmed, because two are not:

| Variant          | Shape confirmed?                                      |
| ---------------- | ----------------------------------------------------- |
| Key Light Air    | **yes** — 2026-08-29; captured 2026-10-23             |
| Key Light / Mini | no hardware available; assumed identical to Air       |
| Light Strip      | no hardware available; `hue`/`saturation` unconfirmed |

`light-strip.lights.json` in particular is still a guess. If a Light Strip turns
up, capture it and expect the diff to be interesting.

## What the hardware settled

- `accessory-info` really does carry `productName`, `displayName`,
  `serialNumber` and `firmwareVersion` under those names.
- It **also** carries `hardwareRevision`, `macAddress` and a `wifi-info` block
  that documentation did not mention. The driver ignores all three, and this
  fixture keeps them so that stays tested.
- `lights` really is `{ numberOfLights, lights: [{ on, brightness, temperature }] }`
  with `on` as `0 | 1`, `brightness` as integer percent and `temperature` as
  integer mired.
- The device **quantises**: asked for 3000 K it answers 3003 K, because mired 333
  is the nearest value it has. This is the behaviour `sameKelvin` in the host's
  `model/units.ts` exists to tolerate — with `===`, `confirmed` would be
  unreachable for every colour-temperature write.

- **A partial PUT merges** (settled 2026-10-23, same light, same firmware).
  Brightness set to 23, then `{"lights":[{"on":1}]}` alone, read back 23.
  `applyState` keeps its read–modify–write anyway: one model on one firmware is
  thin evidence, and the GET it would save is an optimisation, not a fix.
- **A chunked body is rejected** with 400 `Fail to parse JSON data`. Found when
  the recorder's first PUT went out from `node:http` without a
  `Content-Length`. The shipping transport always sends one, so the driver never
  meets this — but any hand-written client must.

## `captured/` — what the light actually sent

A real capture, recorded and scrubbed by `scripts/record-fixtures.ts`, with the
firmware in `captured/capture.json`. It sits beside the curated files rather
than replacing them: those cover a Light Strip and an unknown product, which
this desk does not have. `captured.test.ts` runs the driver over it with
assertions about self-consistency rather than values, so a re-capture from a
different light replaces the files without editing the test.

## Capturing

```bash
node scripts/probe-elgato.mjs                 # scan the LAN, dump what it finds
node scripts/probe-elgato.mjs 192.0.2.10      # or probe one address

MONKIDECK_ELGATO_IP=192.0.2.10 npx vitest run packages/plugins/elgato

node scripts/record-fixtures.ts elgato 192.0.2.10 --out <staging dir>
```

The third command runs `hardware.test.ts`, which drives a real light through the
full lifecycle, asks the merge question, and restores whatever state it found.
The last writes a scrubbed capture; stage it outside the repo and read it before
copying it into `captured/`.

## Scrubbing — read before committing a capture

This is a public repository, and these files sit under a `fixtures/` path where
the secret scanner **blocks** rather than warns. A real capture contains more
than it looks:

| Field                | Why it must go                              |
| -------------------- | ------------------------------------------- |
| `wifi-info.ssid`     | **the name of the owner's home network**    |
| `macAddress`         | a permanent hardware identifier             |
| `serialNumber`       | ties the capture to one physical device     |
| any `192.168.*` host | private address; blocked inside `fixtures/` |

Replace the first three with `"REDACTED"` — not with a plausible-looking fake,
because a MAC-shaped placeholder trips the scanner anyway and a fake serial
invites someone to treat it as real. Use `192.0.2.x` (RFC 5737 TEST-NET-1) for
any address, as the tests do.

The `wifi-info` block is the one nobody expects. It was found by capturing from
hardware for the first time, and it is the reason this table exists.
