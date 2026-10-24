# Implementation Plan: MonkiDeck v0.1 — rooms

**Date:** 2026-10-24
**Design:** `docs/plans/2026-10-24-rooms-design.md` (approved 2026-10-24)
**Replaces:** v0 plan task 16, which is rewritten to point here.

> This document is untracked and stays that way. Committing it is the user's
> decision.

## Overview

v0.1 adds **rooms that belong to MonkiDeck rather than to any device
ecosystem**: a room can hold a Key Light beside Hue spots, and be controlled as
one — on/off, brightness and colour temperature. Rooms are populated by hand or
by **importing a Hue room**, either as a new MonkiDeck room or into an existing
one, and an imported room remembers its source so it can be imported again. They
are stored locally in a **settings document shaped for a future sync API** —
globally unique ids, per-record revision and tombstones, sensitive fields
declared — without building that API. Two optional contract additions make it
generic: a stable device `uid` and a `listGroups` driver method, so the panel
never names a plugin and the next importer extends rather than replaces this.

v0 closes at task 15. Scenes follow this plan, designed on top of rooms.

## Ordering

```mermaid
flowchart LR
  T1[1 contract 0.2] --> T2[2 drivers]
  T1 --> T3[3 settings document]
  T3 --> T4[4 room operations]
  T2 --> T4
  T4 --> T5[5 room control]
  T4 --> T6[6 panel]
  T5 --> T6
  T6 --> T7[7 import dialog]
  T2 --> T7
  T7 --> T8[8 hardware + manual pass]
```

Tasks 2 and 3 are independent of each other and can proceed in parallel once 1
lands.

## Tasks

### 1. Plugin contract 0.2 — `uid`, `DriverGroup`, `listGroups`

**Goal:** A driver can give each device a stable identity and describe the
groups it knows about, and the host carries both across the boundary under the
same distrust it applies to everything else a plugin returns.

**Files affected:**

- `packages/plugin-api/src/state.ts` — `uid?` on `DriverDevice` and `DeviceDescriptor`; new `DriverGroup`
- `packages/plugin-api/src/driver.ts` — optional `listGroups` on `DriverPlugin`
- `packages/plugin-api/src/version.ts` — `PLUGIN_API_VERSION` `0.1` → `0.2`
- `packages/plugin-api/src/index.ts` — export `DriverGroup`
- `packages/plugin-api/src/__tests__/contract.test.ts`
- `packages/host/src/boundary.ts` — `guardDriver` wraps `listGroups` when present
- `packages/host/src/registry.ts` — `toDeviceDescriptors` carries `uid`
- `packages/host/src/groups.ts` (new) — zod shape check for `DriverGroup[]`, `uid` de-duplication
- `packages/host/src/__tests__/{boundary,loader,groups}.test.ts`

**Acceptance criteria:**

- [ ] `DriverDevice.uid`, `DeviceDescriptor.uid` and `DriverPlugin.listGroups` are all **optional**; a 0.1 plugin loads unchanged under the existing MAJOR-equal / MINOR-≤ rule — asserted by loading one in a test
- [ ] `DriverGroup` is `{ uid, name, kind: "room" | "zone", memberKeys }`, JSON-serialisable, and `contract.test.ts`'s type-level checks cover it
- [ ] `plugin-api` still has zero runtime dependencies and exports exactly one runtime value, `PLUGIN_API_VERSION` (invariant 1)
- [ ] `DeviceSupports` is untouched — still three fields (invariant 7)
- [ ] `guardDriver` wraps `listGroups` **only when the driver defines it**: a driver without it yields a guarded driver without it, not a method that throws — the same "absent, not a façade" rule as invariant 10
- [ ] A throwing, rejecting, non-`Result`, or unserialisable `listGroups` becomes `ContractError`, exactly as the other five methods do
- [ ] A shape-invalid group list (missing `uid`, unknown `kind`, non-string key) is refused with a reason naming the path; one plugin's bad groups never affect another's
- [ ] A `uid` repeated within one plugin's devices is dropped from **every** device sharing it, and the reason is recorded — those devices fall back to local references downstream
- [ ] `memberKeys` naming no listed device are dropped and noted, not fatal
- [ ] No host log line contains a `uid` — asserted against a captured log

**Risk:** `guardDriver` builds its wrapper method by method, so a new optional method is easy to forget in one of the wrapping layers (guard, transport adapter, mock). The test that a guarded driver has `listGroups` exactly when the raw one does is what catches it.

---

### 2. Driver support — Hue, Elgato, fake

**Goal:** Every shipped driver supplies a `uid`, Hue lists its rooms and zones,
and fake lists synthetic groups so the UI can be built without hardware.

**Files affected:**

- `packages/plugins/hue/src/clip-v2.ts` — `room` and `zone` resource paths and types
- `packages/plugins/hue/src/groups.ts` (new) — rooms (children are devices → lights via `owner.rid`) and zones (children are lights) into `DriverGroup[]`
- `packages/plugins/hue/src/index.ts` — `uid` = `<bridgeId>:<light id>`; `listGroups`
- `packages/plugins/hue/src/__tests__/{groups,captured}.test.ts`
- `packages/plugins/hue/src/__tests__/fixtures/{rooms,zones}.json` (curated)
- `packages/plugins/hue/src/__tests__/fixtures/captured/{rooms,zones}.json` (recorded)
- `scripts/record-fixtures.ts` — capture `room` and `zone`; trim to the kept lights
- `packages/plugins/elgato/src/{api,index}.ts` — `uid` from `serialNumber`
- `packages/plugins/fake/src/index.ts` — synthetic `uid`s and two groups (one overlapping, for the many-rooms case)
- both drivers' fixture READMEs

**Acceptance criteria:**

- [ ] Hue `uid` is stable across reconnect and across an address change — asserted by connecting the same fixtures at two addresses
- [ ] Hue `listGroups` returns rooms and zones with correct member keys; a room's device that owns no light (a sensor, a switch) contributes no member
- [ ] A zone and a room may share members, and both are returned
- [ ] Hue `listGroups` reads only — no PUT, and nothing beyond `room` and `zone`
- [ ] Elgato `uid` is the accessory's `serialNumber`; an absent or empty serial yields **no** `uid` rather than an empty one
- [ ] fake exposes two groups with one shared member, and stays importing only `@monkideck/plugin-api`
- [ ] The recorder captures `room` and `zone`, keeps only groups touching the trimmed lights, scrubs room names to stand-ins, and remaps ids consistently so `children` still join
- [ ] `captured.test.ts` asserts every captured group's members resolve to captured lights
- [ ] Fixture READMEs list room and zone names as scrubbed fields, and `uid` placeholders follow the existing rules (all-zero bridge id, `REDACTED` serial)
- [ ] No plugin gains `fetch`, `setTimeout` or `setInterval` — the existing source-reading tests stay green (invariant 27)

**Risk:** The real capture needs one link-button press, and — as established in task 15 — one press pairs exactly one process. Run the recorder alone.

**Risk:** The captured Elgato serial is `REDACTED`, so every captured Key Light has the same `uid`. Fine for one-light captures; a multi-light test must use curated fixtures with distinct placeholder serials.

---

### 3. The settings document — schema and store

**Goal:** A versioned, sync-shaped settings document persists rooms in the host
namespace, under the same validation rules connections already follow.

**Files affected:**

- `packages/host/src/settings/schema.ts` (new) — `SettingsDocument`, `RoomRecord`, `MemberRef`, `ImportSource`; zod; `SENSITIVE_PATHS`
- `packages/host/src/settings/store.ts` (new) — load, save, `installationId`
- `packages/host/src/settings/index.ts` (new)
- `packages/host/src/index.ts` — exports
- `packages/host/src/settings/__tests__/{schema,store}.test.ts`

**Acceptance criteria:**

- [ ] Stored under the host-store key `settings`, beside `connections` — **no Rust or IPC change**: the host store is already a token-guarded key–value namespace
- [ ] The document carries `version`, an `installationId` minted once and then stable, and `rooms`
- [ ] Every record carries a UUIDv4 `id`, `revision`, ISO `updatedAt`, and an optional `deleted` tombstone
- [ ] A `MemberRef` is either `portable` (`pluginId` + `uid`) or `local` (`pluginId` + stored-connection id + `key`) — never the composed device id, which embeds a runtime `connectionId`
- [ ] **No connection, address or secret can appear in the document** — asserted structurally, the way 12a asserts records carry no secret
- [ ] `SENSITIVE_PATHS` names `rooms[].members[].uid` and `rooms[].sources[].groupUid`; a test fails if a new string field is added to `MemberRef` or `ImportSource` without being classified sensitive or not
- [ ] A document from a newer version is refused and left untouched; the caller is told the store is read-only, with the reason
- [ ] An unreadable record is kept and reported, never dropped; two records sharing an `id` report the second
- [ ] `findSerialisationProblem` runs over the document before every save
- [ ] An absent document is the first-run state, not an error

**Risk:** The file outlives the code that wrote it — 12a's lesson. `version` and the sensitive-path list exist from the first commit so that neither the first migration nor the first sync starts with a guess.

---

### 4. Room operations and `useRooms`

**Goal:** Every change to rooms is a pure function from one document to the
next, and the panel reads rooms from a granular store.

**Files affected:**

- `packages/host/src/rooms/refs.ts` (new) — `sameMember`, resolving a ref to a live descriptor, local→portable upgrade
- `packages/host/src/rooms/operations.ts` (new) — create, rename, delete, add/remove member, `importAsNewRoom`, `importIntoRoom`, `importAgain`
- `packages/host/src/store/useRooms.ts` (new)
- `packages/host/src/rooms/__tests__/{refs,operations}.test.ts`
- `packages/host/src/store/__tests__/useRooms.test.tsx`

**Acceptance criteria:**

- [ ] Every operation is pure — same input, same output, no I/O; `now` and the id generator are parameters, so tests are deterministic
- [ ] Every mutating operation bumps `revision` and sets `updatedAt`; reads change nothing
- [ ] `deleteRoom` leaves a tombstone with members and sources cleared; tombstoned rooms are invisible to every read and every other operation
- [ ] `importAsNewRoom` names the room after the group (overridable), keeps the group's member order, and records one source
- [ ] `importIntoRoom` appends only members not already present, preserves existing order, never removes, and adds or refreshes the source
- [ ] `importAgain` runs `importIntoRoom` once per remembered source still on offer, and reports a source no longer offered rather than failing
- [ ] "Already present" follows the design's equality rule; a local reference is **upgraded in place** to portable when the device now reports a `uid`, never duplicated
- [ ] A device in no room is listed as unassigned; a device may be in any number of rooms
- [ ] An unresolvable member stays in the room and resolves to "unavailable" with a reason
- [ ] Every import returns `{ added, alreadyPresent, skipped }`
- [ ] A save is computed, persisted, then published — on a failed save `useRooms` still holds the last saved document
- [ ] `useRooms` selectors are granular: renaming one room re-renders that room's subscribers only — counted, as task 9 counted device renders

---

### 5. Room control — `planRoomApply` and the header's state

**Goal:** One room write becomes one coordinator write per member, and the room
header shows a state derived from its members.

**Files affected:**

- `packages/host/src/rooms/control.ts` (new) — `planRoomApply`, `applyToRoom`
- `packages/host/src/rooms/header.ts` (new) — derived room state
- `packages/host/src/rooms/__tests__/{control,header}.test.ts`
- `packages/host/src/coordinator/__tests__/rooms.test.ts` (new)

**Acceptance criteria:**

- [ ] `planRoomApply` is pure; `applyToRoom` only calls `coordinator.apply` once per planned write — **no second write path** (invariant 4)
- [ ] `on` and `brightness` go to every resolvable member; `kelvin` becomes `color: { mode: "ct", kelvin }` only for members with `supports.ct`
- [ ] A member without CT, or unavailable, appears in `skipped` with a reason and is not an error
- [ ] Clamping stays the normaliser's job: a kelvin below a member's range produces a clamped write and an adjustment note, not a refusal (invariant 25)
- [ ] Each member's revision bumps and each reconciles individually; a poll landing mid-room-write does not clobber any member (invariant 24) — fake timers
- [ ] A room write across two connections proceeds in parallel; within one connection it is serialised by the existing limiter — fake timers
- [ ] Dragging a room slider coalesces per member; the last value wins for each
- [ ] Header state: on if any member is on; brightness is the mean over members that are on; CT is a value only when every CT member agrees within `sameKelvin`, otherwise `mixed`; unavailable members are excluded and counted
- [ ] A partial failure is reported as "n of m updated", never as applied

**Risk:** A large Hue room ripples for about a second at ~10 commands/s. That is accepted for v0.1; if it is noticeable, the Hue `grouped_light` optimisation in the design (§7) is the follow-up, and it belongs in the coordinator's per-plugin `policies` seam, not in this task.

---

### 6. The panel — room sections, "Rooms…", "Not in a room"

**Goal:** The panel is organised by room, any device can be put in any room, and
a room can be controlled from its header.

**Files affected:**

- `packages/ui/src/rooms/RoomSection.tsx` (new)
- `packages/ui/src/rooms/RoomHeader.tsx` (new)
- `packages/ui/src/rooms/RoomsMenu.tsx` (new) — the per-card checkbox menu
- `packages/ui/src/rooms/__tests__/`
- `packages/ui/src/device-card/DeviceCard.tsx` — hosts the "Rooms…" menu
- `packages/ui/src/index.ts`
- `apps/desktop/src/DeviceList.tsx`, `apps/desktop/src/session.ts` — wire `useRooms` and `applyToRoom`
- `apps/desktop/src/app.css`

**Acceptance criteria:**

- [ ] With no rooms the panel is indistinguishable from v0 — existing panel tests pass unchanged
- [ ] Each room renders a header (name, derived state, on/off, brightness, CT when any member has CT) over its member cards
- [ ] A device in two rooms appears in both, and one card updating re-renders only that card's instances
- [ ] "Not in a room" lists exactly the unassigned devices
- [ ] Unavailable members render as unavailable, with their reason, inside their room
- [ ] "Rooms…" on a card toggles membership per room; it works identically for every plugin
- [ ] Room menu: Rename · Add devices… · Import again (imported rooms only) · Delete
- [ ] A read-only settings store (newer version, unreadable) shows a banner and disables every room edit
- [ ] No `pluginId` literal in any new file — `no-plugin-ids.test.ts` covers them without editing it (invariant 6)
- [ ] Both themes render the new surfaces — the structural token test extended to them
- [ ] Built and demoed against `plugin-fake` with no hardware

---

### 7. Import — the dialog and "Import again"

**Goal:** A user imports a Hue room as a new MonkiDeck room or into an existing
one, sees the result before committing, and can import again later.

**Files affected:**

- `packages/host/src/rooms/sources.ts` (new) — the connections that offer groups, and their groups
- `packages/ui/src/rooms/ImportDialog.tsx` (new)
- `packages/ui/src/rooms/__tests__/ImportDialog.test.tsx`
- `apps/desktop/src/DeviceList.tsx` — the "Import rooms…" entry point

**Acceptance criteria:**

- [ ] "Import rooms…" appears only when at least one connection's driver offers `listGroups` — decided by capability, never by plugin (invariant 6)
- [ ] Groups are listed under their connection's label, tagged room or zone, with member counts
- [ ] Destination is **New room** (name prefilled, editable; warns when the name exists) or **Add to existing room** (choose one)
- [ ] The preview is the pure operation's summary — `added`, `alreadyPresent`, `skipped` with reasons — and nothing is saved until confirm
- [ ] A connection whose `listGroups` fails shows its error in place; the others stay usable
- [ ] Confirming saves once; cancelling saves nothing
- [ ] "Import again" on an imported room runs task 4's `importAgain` with the same preview-then-confirm step
- [ ] Driven end to end in jsdom against `plugin-fake`'s groups, including the overlapping member

---

### 8. Hardware pass, manual smoke, and the logbook

**Goal:** Rooms are verified against the real bridge and Key Light, and the work
is recorded.

**Files affected:**

- `packages/plugins/hue/src/__tests__/hardware.test.ts` — a read-only `listGroups` case
- `docs/manual-smoke.md`
- `docs/knowledges/YYYY-MM-DD-rooms.md`, `docs/knowledges/README.md`
- `CLAUDE.md` — the invariants listed in the design's §12

**Acceptance criteria:**

- [ ] The Hue hardware suite lists the real rooms and zones, every member resolves to a listed light, and it writes nothing
- [ ] Manual pass, recorded: import a real Hue room as new; add the Key Light to it by hand; import a second Hue room into it; control the mixed room — on/off, brightness, and a warm colour temperature the Key Light clamps; restart and confirm rooms and memberships survive; "Import again" after adding a bulb to the Hue room in the Hue app picks it up
- [ ] The Key Light stays in its room after its address changes — reassign its DHCP lease, or re-register it at a new address
- [ ] CLAUDE.md gains the three invariants: rooms refer to devices by `uid` or explicit local reference, never the composed device id; the settings document's sync shape and sensitive-path rule; room writes go through `coordinator.apply`
- [ ] A logbook entry per completed task, per CLAUDE.md, with diagrams, verification including failures, and decisions
- [ ] `pnpm test`, `pnpm typecheck`, `pnpm lint`, `cargo test -p monkideck-core` green; `scan-secrets.sh` clean over the new fixtures

**Risk:** "Import again" and the address-change check both need deliberate changes to the real environment — a bulb added to a Hue room, a DHCP lease moved. Do them on purpose, and put them back.

---

## Cross-cutting risks

- **This lifts "no groups" from the contract.** `state.ts` says so in its first paragraph. Update that paragraph in task 1, and keep the line it draws: groups are a separate axis, `supports` stays three fields, and device #3 is still the trigger for a real capability model.
- **`uid`s are hardware identifiers in a file a future sync will upload.** The sensitive-path list is the only thing standing between that file and a cloud service. Task 3's test that forces every new field to be classified is what keeps it honest.
- **Two stores now persist host state.** `connections` and `settings` are separate on purpose — connections are local-only. Do not merge them for tidiness; that is how an address ends up in a backup.
- **Pure operations, one save path.** Any room change that bypasses `operations.ts` → settings store is a second write path, and the first one to disagree with the other loses the user's rooms.

## Out of scope

The sync API and its keyed-hash transform · scenes, and Hue scene import ·
imports from non-driver sources (design §9, approach 2) · Hue `grouped_light`
as a single-command optimisation · drag-reordering, room icons, persisted
section collapse · colour as a room control.
