# Interim status — 2026-10-23

A checkpoint to resume from. It records where v0 stands, what the hardware pass
established, whether the repository is safe to push, and the groundwork for the
next piece of design work: **Hue rooms and room-level control**.

Nothing here is a decision. Section 5 lists the decisions still open.

> **Update, 2026-10-24.** Several open items here are now settled:
>
> - **Task 15 is closed.** All six in-app steps were run and reported working;
>   recorded in `docs/manual-smoke.md`. Still open there, outside task 15:
>   `capability-denied` over real IPC, and the production bundle under the
>   shipping CSP.
> - **v0 is complete.** Task 16 is superseded.
> - **Rooms were designed and planned** as v0.1, refining §4 here: app-owned
>   rooms holding any plugin's devices, populated by importing Hue rooms —
>   `docs/plans/2026-10-24-rooms-design.md` and
>   `docs/plans/2026-10-24-monkideck-v0.1-plan.md`. Scenes follow, built on rooms.
> - **The plans were committed** (`50db3fd`), so §3's question of whether to
>   keep them tracked was answered by that commit.
>
> The rest of this report is unchanged, as it stood on 2026-10-23.

---

## 1. Where v0 stands

| Task                                               | Status                                                       |
| -------------------------------------------------- | ------------------------------------------------------------ |
| 1–4 — scaffold, core split, contract, fake plugin  | done                                                         |
| 5–8 — loader, Rust transport, IPC adapter, TS seam | done                                                         |
| 9–11 — device model, Elgato driver, Hue driver     | done                                                         |
| 12, 12a, 12b — config forms, persistence, BT slot  | done                                                         |
| 13 — control panel                                 | done 2026-08-30                                              |
| 14 — coordinator hardening                         | done 2026-09-09                                              |
| **15 — fixture capture and hardware smoke test**   | **3 of 4 criteria**; the fourth reported working, unitemised |
| 16 — scenes / presets (cut line, droppable)        | not started                                                  |

### Task 15 in detail

Done on 2026-10-23, against a Key Light Air (firmware 1.0.3) and a Hue bridge
BSB003 (swversion 2071524040):

- **Captured fixtures** for both drivers in `fixtures/captured/`, beside the
  curated sets, with firmware recorded in each `capture.json`.
- **`scripts/record-fixtures.ts`** — records, scrubs, trims a home to one light
  per distinct shape, and refuses to write if scrubbing missed anything.
- **`captured.test.ts`** for both drivers; a mutation check confirmed the Hue one
  catches a broken colour-mode discriminator.
- **Both `hardware.test.ts` suites green** against the real devices.
- **`cargo test -p monkideck-core -- --ignored`** green: the real Windows
  Credential Manager, and badssl strict/relaxed TLS.
- **Docs:** logbook entry
  `docs/knowledges/2026-10-23-fixture-capture-and-hardware-pass.md`, both
  fixture READMEs, `docs/manual-smoke.md`, CLAUDE.md, plan checkboxes.

**The in-app pass** — the six steps in `docs/manual-smoke.md` ("Open — the
in-app pass") — was reported as working after this session's hardware work, but
which of the six were run has not been recorded. Closing task 15 needs that
recorded: pairing from the form, offline on unplug, and restart restoring both
connections and the keychain-held key are the three that matter.

## 2. What the hardware established

| Question                                         | Answer                                                         |
| ------------------------------------------------ | -------------------------------------------------------------- |
| Hue: does a CLIP v2 PUT merge?                   | **Yes** — the driver's no-read-before-write design holds       |
| Hue: `bridgeid` vs `bridge_id`                   | Differ only in case; identity check passes                     |
| Hue: is `brightness: 0` rejected?                | **No**, accepted; the `min_dim_level` floor is merely cautious |
| Hue: does a read right after a PUT catch a fade? | **No** — reads the target                                      |
| Hue: colour mode                                 | `mirek_valid: false` **and** `mirek: null`                     |
| Hue: revoked key, 401 or 403?                    | Not tested by removal; an invalid key gets 403 + HTML page     |
| Elgato: does a partial PUT merge?                | **Yes**, on this model and firmware; read–modify–write kept    |

Three findings worth carrying forward:

1. **`import.origin`** in Hue's `bridge` resource is the ID of the bridge it was
   migrated from — a third hardware identifier no documentation listed. The
   scanner now has a key-independent `eui-64` rule because of it.
2. **One link-button press authorises one application** on this firmware, not
   every client that asks within the window.
3. **A Key Light rejects a chunked request body** with 400. The shipping
   transport always sends a length; hand-written clients must too.

## 3. Is it safe to push?

**Yes, as of commit `50db3fd`** (one commit ahead of `origin/main`):

- `scripts/scan-secrets.sh --range origin/main..HEAD` — the exact check the
  pre-push hook runs — **0 blocks**, 31 warnings, every one a synthetic example
  (`192.168.1.5`, `AAAAAAFFFE000009`, `ec:b5:fa:01:23:45` and the like).
- Every file in the range was also searched for each real identifier seen
  during the hardware pass — both LAN addresses, both MACs, the bridge ID and its
  migrated-from ID, the serial, the SSID, room and lamp names, the OS username,
  the employer's domain. No hits.
- No Hue application key was ever written to disk.

**One deliberate exception to flag:** the commit tracks all four files in
`docs/plans/`, which CLAUDE.md says stay untracked. Pushing publishes the v1 plan
and the system-integration/WASM design. If that was not intended, amend before
pushing: `git rm --cached docs/plans/*.md && git commit --amend`.

**Housekeeping on the bridge:** each pairing during the hardware pass left an
entry in the Hue app under Settings → Apps (`monkideck#fixtures`,
`monkideck#desktop`). Remove the unused ones.

## 4. Next: Hue rooms and room-level control

The question asked: _can the app show a Hue light's room, and control the room
as a whole?_ The API says yes. The contract currently says no, deliberately —
`packages/plugin-api/src/state.ts` opens with "no groups, no scenes" — so this
is a design decision before it is an implementation.

### 4.1 What Hue offers

From CLIP v2, partly confirmed (the captured `devices.json` and `lights.json`
carry `owner.rid` joins; `room`, `zone` and `grouped_light` were **not**
captured and should be, as the first step of the design):

- **`room`** — `children` are devices; a device belongs to at most one room.
- **`zone`** — `children` are lights; a light can be in several zones.
- **`grouped_light`** — one per room and zone. A single
  `PUT /clip/v2/resource/grouped_light/<id>` changes every member at once, and
  they change together (one group command on the light network) rather than one
  after another. On, dimming, colour temperature and colour are writable.
- **Reads are aggregate.** A `grouped_light` reports on/off and a brightness, but
  no colour. Members that cannot do colour ignore a colour command.
- **Rate budget.** Hue's guidance is roughly ten light commands per second and
  far fewer group commands — about one per second. **Not confirmed in this
  session**; check the official developer docs before designing the limiter.

### 4.2 Three shapes

| Option                        | How                                                               | Verdict                                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **A. A room is a device**     | Hue lists each `grouped_light` as one more `DeviceDescriptor`     | No contract change, but colour never reads back, so reconciliation disagrees forever (invariants 23–24); member cards go stale |
| **B. The host fans out**      | Lights carry a room label; the host sends one command per light   | Small change, but lights change one by one and spend the ~10/s budget; ignores the bridge's native group                       |
| **C. Groups in the contract** | Optional grouping on descriptors; drivers may offer group control | **Recommended.** MINOR contract bump; Hue maps it to `grouped_light`; Elgato has no rooms and is unaffected                    |

### 4.3 Option C, sketched

```mermaid
sequenceDiagram
  participant UI as panel (room header)
  participant C as coordinator
  participant D as Hue driver
  participant B as bridge
  UI->>C: applyGroup(connection, room, { brightness: 0.4 })
  Note over C: group budget, separate from the per-light budget
  C->>D: applyGroup(ref, patch)
  D->>B: PUT grouped_light/<id>
  B-->>D: 200 (a reference, not state)
  C->>D: readState for each member light
  Note over C: members reconcile individually — no aggregate state to disagree with
  C-->>UI: member cards update
```

Two stages, each shippable on its own:

1. **Display grouping.** An optional room label on each light's descriptor; the
   panel groups cards by it. Useful immediately with many lights, and it is
   read-only — nothing to reconcile.
2. **Room control.** A group operation on the driver, a header control on each
   room, on/off and brightness first, colour temperature and colour after.

### 4.4 Constraints the design must respect

- **Invariant 6 — the UI never names a `pluginId`.** Grouping must arrive through
  the descriptor, generic, not as a Hue special case.
- **Invariant 7 — the thin device model.** This does not grow `supports`, but it
  is a new axis on the model. Record it as an explicit decision; the "device #3
  triggers a capability model" rule still stands.
- **Invariants 23–24 — tolerance and revision.** Group writes must not bump a
  member's revision as though the user touched that light directly, or decide
  explicitly that they should. Reconcile members, never the aggregate.
- **Invariant 4 — rate limiting lives in the coordinator.** A group budget is a
  second limiter per connection. This is the seam the system-integration design
  (`docs/plans/2026-08-30-system-integration-and-wasm-design.md`) already wants
  for per-vendor policy.
- **Invariant 8 — JSON-serialisable.** Room names and membership are plain data.

### 4.5 Questions for the design

1. Rooms only, or zones too? Zones overlap, so "which group is this light in"
   stops having one answer.
2. Does a room write mark its members `pending`? If so, their cards show the
   in-flight state; if not, they snap when the read-back lands.
3. What does a room header show — the bridge's aggregate brightness, or one
   computed from the members the app already holds?
4. Where do Hue **scenes** fit? They are bridge-native and per room, so they
   overlap v0 task 16 (scenes/presets). Rooms are the natural prerequisite.

## 5. Decisions open

| Decision                 | Options                                     |
| ------------------------ | ------------------------------------------- |
| Close task 15            | Record which in-app steps were run          |
| Task 16, scenes          | Build in v0 · defer to v0.1 alongside rooms |
| Plans in the public repo | Keep tracked (decided by commit) · untrack  |
| Rooms scope              | Rooms · rooms + zones                       |
| Rooms timing             | After v0 closes · now                       |

## 6. Resuming

Read, in order:

1. This report.
2. `docs/knowledges/2026-10-23-fixture-capture-and-hardware-pass.md` — what the
   hardware said and why the fixtures look the way they do.
3. `docs/knowledges/2026-08-29-hue-driver.md` — the driver the rooms work extends.
4. `docs/knowledges/2026-09-09-coordinator-hardening.md` — the limiter a group
   budget would sit beside.
5. `docs/plans/2026-08-30-system-integration-and-wasm-design.md` §4.5 — declared,
   clamped per-vendor policy.

Then start the design as `docs/plans/YYYY-MM-DD-hue-rooms-design.md`, with a
first step of capturing `room`, `zone` and `grouped_light` through
`scripts/record-fixtures.ts` (it will need those resources added).

Commands that reproduce the current state:

```bash
pnpm test && pnpm typecheck && pnpm lint
cargo test -p monkideck-core
cargo test -p monkideck-core -- --ignored        # real keychain + internet TLS
MONKIDECK_ELGATO_IP=<ip> npx vitest run packages/plugins/elgato/src/__tests__/hardware.test.ts
MONKIDECK_HUE_IP=<ip> MONKIDECK_HUE_LIGHT="<light>" \
  npx vitest run packages/plugins/hue/src/__tests__/hardware.test.ts   # needs a link-button press
sh scripts/scan-secrets.sh --range origin/main..HEAD                   # what pre-push runs
```

### Sources consulted for section 4

- Philips Hue CLIP 2 API v2 discussion thread, openHAB community —
  community.openhab.org/t/philips-hue-clip-2-api-v2-discussion-thread/142111
- OpenHue API, `GroupedLightService` —
  hub.liblab.com/open-hue-io/open-hue-api/2.0.0/typescript/1.0.0/services/GroupedLightService
- OpenHue API — jentic.com/apis/openhue

Both are third-party. The official CLIP v2 reference at developers.meethue.com
needs an account and was not read; read it before the design is finalised.
