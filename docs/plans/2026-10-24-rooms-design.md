# Design: rooms — app-owned groupings, imported from Hue

**Date:** 2026-10-24
**Status:** approved in brainstorming, 2026-10-24. Implementation plan:
`docs/plans/2026-10-24-monkideck-v0.1-plan.md`.
**Supersedes:** v0 plan task 16 (scenes/presets). Scenes follow this, designed
on top of rooms.
**Starting point:** `docs/reports/2026-10-23-interim-status.md` §4.

> This document is untracked and stays that way. Committing it is the user's
> decision.

---

## 1. What is being built, and why

The first question was _can the app show a Hue light's room and control the
room as a whole?_ The answer that came out of brainstorming is broader than
Hue: **rooms belong to MonkiDeck, not to any device ecosystem.** A MonkiDeck
room can hold a Key Light beside Hue spots, which no single vendor's app can
do. Hue's own rooms are a convenient way to _populate_ them, not their source of
truth.

Two import operations, built for Hue first:

1. **Import a Hue room as a new MonkiDeck room.**
2. **Import a Hue room into an existing MonkiDeck room**, adding the devices not
   already in it.

How other plugins and systems import is left for when they are built; the
contract shape here is meant to be the starting point they extend.

Settings live in the app for now, in a **schema designed to be pushed to an
API** later — for use across several app installations, or simply as a backup.
Nothing in v0.1 talks to a network service.

## 2. Decisions taken in brainstorming

| Question                           | Decision                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Does an imported room stay linked? | **One-time copy that remembers its source.** Nothing changes unless asked; "Import again" adds new members.     |
| How does a room refer to a device? | **A stable, driver-supplied `uid`.** Hardware-derived, so the sync layer must hash or encrypt it before upload. |
| One room per device, or many?      | **Many.** Import never takes a device out of another room.                                                      |
| What does room control do?         | **On/off, brightness, colour temperature.** Each device clamps to its own range. Colour deferred.               |
| Task 16 and scenes                 | **v0 closes at task 15. Rooms become v0.1. Scenes follow, built on rooms.**                                     |
| Architecture                       | **App-owned rooms, drivers optionally describe their groups** (approach 1 of 3, §9)                             |
| A replaced Hue bridge              | **Accepted limitation.** Light ids may change; that is a set-up-from-scratch event, not a case to engineer for. |

## 3. Architecture

```mermaid
flowchart TB
  subgraph plugins["plugins (untrusted)"]
    HUE["hue driver<br/>uid + listGroups"]
    ELG["elgato driver<br/>uid"]
    FAKE["fake driver<br/>uid + listGroups"]
  end
  subgraph host["@monkideck/host"]
    GUARD["guardDriver<br/>+ zod shape check"]
    ROOMS["rooms/<br/>schema · operations · control"]
    SET["settings store<br/>host.json → settings"]
    COORD["coordinator<br/>(unchanged)"]
    DEV["device store"]
  end
  subgraph ui["panel"]
    SECT["room sections"]
    IMP["import dialog"]
    MENU["card: Rooms… menu"]
  end
  HUE & ELG & FAKE --> GUARD
  GUARD -- "groups, uids" --> ROOMS
  ROOMS <--> SET
  ROOMS -- "one apply per member" --> COORD
  COORD --> DEV
  DEV --> SECT
  ROOMS --> SECT & IMP & MENU
```

Three layers, each of which already exists for devices:

- **Plugins** may describe groups and stable device identities. They never see
  rooms, and they never learn which room a device is in.
- **The host** owns rooms: their schema, the pure operations on them, their
  storage, and the translation of a room write into device writes.
- **The panel** renders rooms from the host and never names a plugin.

## 4. The settings document

Rooms live in a new **settings document**, stored in the host namespace
(`{root}/host.json`) under the key `settings`, beside — and separate from —
`connections`. One versioned document holding one collection per kind of
setting: `rooms` now, `scenes` later. That is the unit a future API pushes,
pulls or backs up.

```ts
type SettingsDocument = {
  version: 1;
  installationId: string; // UUID minted once per install: who wrote this
  rooms: RoomRecord[];
};

type RoomRecord = {
  id: string; // UUIDv4, never a counter
  name: string;
  members: MemberRef[]; // ordered: display order
  sources: ImportSource[]; // every group this room was imported from
  revision: number; // +1 on every local change
  updatedAt: string; // ISO 8601
  deleted?: true; // tombstone
};

type MemberRef =
  | { scope: "portable"; pluginId: string; uid: string }
  | { scope: "local"; pluginId: string; connectionId: string; key: string };

type ImportSource = {
  pluginId: string;
  groupUid: string;
  kind: "room" | "zone";
  importedAt: string;
};
```

### What makes it sync-ready without building sync

- **Identifiers are globally unique.** Two installations creating rooms offline
  never collide.
- **Each record carries its own `revision`, `updatedAt` and tombstone.** A future
  API can merge per record, last-writer-wins, with no migration. Tombstones are
  kept locally from v0.1 so that when sync arrives, a deleted room cannot be
  resurrected by a device that has not heard about the delete.
- **Rooms refer to devices, never to connections.** Connections stay local-only
  and outside this document: they hold network addresses and depend on keychain
  credentials, and neither belongs in a backup. The one exception is the
  explicit `scope: "local"` fallback, which marks itself as non-portable so a
  sync knows it cannot carry it to another machine.
- **Two fields are declared sensitive**, `MemberRef.uid` and
  `ImportSource.groupUid`, because they are hardware-derived — a serial number,
  a bridge ID. The schema exports the list of sensitive paths. Locally they are
  stored readable; the sync layer must transform them (a per-account keyed hash)
  before anything leaves the machine. That transform is not built in v0.1; the
  list is, so it cannot be forgotten.

### Validation — the connection-persistence rules, reused

- Parsed with zod.
- A document whose `version` is newer than this build understands is **refused,
  never overwritten**: rooms go read-only and a banner says why. Reading what it
  can and writing it back would delete whatever the newer version added.
- A record that cannot be read is **kept and reported**, not dropped.
- `findSerialisationProblem` runs over the document, as over connection
  configs.

### Members that cannot be resolved

A member whose device is offline, unpaired, or whose plugin failed to load
**stays in the room** and is shown as unavailable. Rooms never lose devices
silently — the same principle as rejected records.

## 5. Contract additions — plugin API 0.1 → 0.2

Both additions are optional, so a 0.1 plugin still loads under the existing
version rule (MAJOR equal, plugin MINOR ≤ host MINOR). `supports` is not touched
(invariant 7).

```ts
type DriverDevice = {
  readonly key: string;
  readonly name: string;
  readonly model?: string;
  readonly supports: DeviceSupports;
  /** Stable across reconnects, address changes and reinstalls. Opaque. */
  readonly uid?: string;
};

type DriverGroup = {
  readonly uid: string;
  readonly name: string;
  readonly kind: "room" | "zone";
  /** Device keys within this connection. */
  readonly memberKeys: readonly string[];
};

type DriverPlugin = {
  // …existing methods unchanged…
  listGroups?(connectionId: string): Promise<Result<readonly DriverGroup[]>>;
};
```

`DeviceDescriptor` gains the same optional `uid`, carried through by
`toDeviceDescriptors`.

### Per driver

| Driver | `uid`                                   | `listGroups`                                                                                                   |
| ------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Hue    | `<bridgeId>:<light id>`                 | `GET /clip/v2/resource/room` (children are devices → lights via `owner.rid`) and `/zone` (children are lights) |
| Elgato | `serialNumber`, already read at connect | not offered — a Key Light has no groups                                                                        |
| fake   | synthetic                               | synthetic, so the import UI can be built and demoed without hardware                                           |

### How the host treats them — a plugin's data is never trusted (invariant 11)

- `listGroups` is wrapped by `guardDriver` like every other method, then its
  result is shape-checked with zod and walked by `findSerialisationProblem`.
- A `uid` repeated within one plugin is treated as **absent** for every device
  sharing it: those devices fall back to local references, and the reason is
  recorded.
- `memberKeys` naming no listed device are dropped and noted, not fatal.
- **The panel never names a plugin** (invariant 6). The host exposes "the
  connections that offer groups" — any driver implementing `listGroups` appears
  in the import dialog with no UI change.
- **`uid`s are hardware-derived and never logged.** Test fixtures use
  placeholders, under the existing scrubbing rules.

## 6. Room operations

Every operation is a **pure function** from one `SettingsDocument` to the next.
The settings store persists the result; nothing else mutates the document. Pure
operations also give the import dialog its preview for free — run the operation,
show the diff, do not save.

| Operation                      | Effect                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `createRoom(name)`             | New record, no members, no sources                                                               |
| `renameRoom(id, name)`         | Name changes; nothing keys on it                                                                 |
| `deleteRoom(id)`               | Tombstone: `deleted: true`, members and sources cleared, revision bumped                         |
| `addMember(id, ref)`           | Appends if not already present                                                                   |
| `removeMember(id, ref)`        | Removes if present                                                                               |
| `importAsNewRoom(group, …)`    | New room named after the group (editable before confirm), members in group order, one source     |
| `importIntoRoom(id, group, …)` | Appends members not present, keeping existing order; never removes; adds or refreshes the source |
| `importAgain(id, groups)`      | `importIntoRoom` once per remembered source still on offer                                       |

Every mutating operation bumps `revision` and sets `updatedAt`. Import operations
also return a summary for the dialog:

```ts
type ImportSummary = {
  added: number;
  alreadyPresent: number;
  skipped: { name: string; reason: string }[];
};
```

### "Already present" means the same device

Two references are the same when both are portable and agree on `pluginId` and
`uid`, or both are local and agree on `pluginId`, `connectionId` and `key`. A
portable and a local reference to the same physical device count as different —
which can only happen when a driver starts supplying `uid` after a room was
made. The next import **upgrades** the local reference in place rather than
appending a duplicate.

### Name clashes are allowed

Room names are labels; nothing keys on them. The new-room path says when a room
of that name exists, so a duplicate is a choice rather than an accident.

### Not imported

Hue scenes, room icons, room archetypes. Scenes are the next design.

## 7. Room control

The coordinator does not change. A room write becomes one write per member
through the existing `coordinator.apply(deviceId, patch)`, so the debounce, the
per-connection limiter and the backoff all apply unchanged.

```ts
type RoomPatch = { on?: boolean; brightness?: number; kelvin?: number };

// pure: no timers, no I/O
planRoomApply(room, devices, patch): {
  writes: { deviceId: string; patch: LightStatePatch }[];
  skipped: { member: MemberRef; reason: string }[];
};
```

```mermaid
sequenceDiagram
  participant H as room header
  participant P as planRoomApply
  participant C as coordinator
  participant L as limiter (per connection)
  H->>P: { brightness: 0.4, kelvin: 3000 }
  P-->>H: writes ×N, skipped (no CT, unavailable)
  loop each write
    H->>C: apply(deviceId, patch)
  end
  Note over C: per-device debounce: last value wins
  C->>L: Hue members, serialised (~10/s)
  C->>L: Key Light, in parallel (own connection)
  L-->>C: each device's own state
  Note over C: each member reconciles individually
```

- **`on` and `brightness`** go to every resolvable member.
- **`kelvin`** becomes `color: { mode: "ct", kelvin }` only for members with
  `supports.ct`. A dimmable-only light gets on/brightness and is listed as
  skipped-for-temperature — not an error.
- **Clamping is per device**, by the existing normaliser (invariant 25): 2200 K
  sets a Key Light to its warmest, 2907 K, and notes it.
- **Each member reconciles individually.** A room write is local intent for each
  light, so each member's revision bumps (invariant 24 permits that), each goes
  `pending`, each reconciles against its own read-back. There is no aggregate
  state to disagree with.
- **A big Hue room ripples** for about a second: ~10 commands/s across 8 bulbs.
  Other connections move in parallel.

### The header's state is derived, never stored

- **on** if any resolvable member is on;
- **brightness** — the mean over members that are on;
- **colour temperature** — a value only when every CT-capable member agrees
  within tolerance (`sameKelvin`, invariant 23), otherwise "mixed";
- unavailable members excluded, and counted ("1 unavailable").

### Partial failure is per member

A failing member shows its own error on its own card; the header says "3 of 4
updated". A room is never reported as applied when one member failed — task
16's original criterion, kept.

### Deliberately not in v0.1: Hue's native group command

When a room's Hue members exactly equal one Hue room, a single
`PUT grouped_light/<id>` could replace N commands, with no ripple. It needs a
separate rate budget (Hue's guidance is about one group command per second,
**unverified**) and its reads are aggregate-only. Revisit if the ripple is
noticeable in practice; the coordinator's per-plugin `policies` seam is where a
group budget would go.

## 8. The panel

- **Grouped by room.** Each room is a section: a header (name, derived state,
  on/off, brightness slider, CT slider when any member has CT) over the existing
  device cards.
- **A device in two rooms appears in both** — the same card reading the same
  device-store entry, so one drag moves both and the render-count test still
  holds.
- **"Not in a room"** at the bottom lists every device in no room.
- **No rooms means today's panel**, unchanged.
- **Room menu:** Rename · Add devices… · Import again (imported rooms only) ·
  Delete.
- **Device card menu gains "Rooms…"**, a checkbox per room. How a Key Light
  joins a room, for any plugin.
- **"Import rooms…"**, visible only when a connection offers groups:
  1. pick a group, listed by connection label, rooms and zones tagged, with
     member counts;
  2. choose **New room** (name prefilled, editable) or **Add to existing room**;
  3. preview the pure operation's summary;
  4. confirm.
- Radix from the unified `radix-ui` package, existing design tokens. No
  `pluginId` anywhere (invariant 6). A `useRooms` store with granular selectors,
  like `useDevices`.

**Not in v0.1:** drag-reordering, room icons, persisted section collapse.

## 9. Approaches considered

1. **App-owned rooms, drivers optionally describe groups.** Chosen. The smallest
   change that serves both imports; `DriverGroup` is already the neutral format
   a more general importer would standardise.
2. **Importers as a plugin contribution** (`contributes.importers`), producing a
   neutral import bundle that a non-device source — a Home Assistant export, a
   file — could also produce. More general, but designs for a second source
   before one exists. Moving from 1 to 2 later is a wrapper around
   `DriverGroup`, not a redesign; the trigger is the first non-driver source.
3. **Rooms carried on each device**, the host deriving importable rooms from
   tags. No new method, but it grows the thin device model and cannot represent
   a room with no reachable members.

Also rejected, from the interim report: **a room as a fake device** (its colour
never reads back, so reconciliation disagrees forever) and **host fan-out with no
app-owned rooms** (cannot mix vendors, which is the point).

## 10. Error handling

| Situation                             | Behaviour                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Settings document unreadable / newer  | Rooms read-only, banner with the reason; file untouched                                        |
| A save fails                          | Next document computed → saved → only then published; on failure the panel keeps the last save |
| `listGroups` fails for one connection | That connection shows its error in the dialog; others are listed                               |
| `listGroups` returns malformed data   | `guardDriver` → `ContractError`, shown as that connection's error                              |
| Duplicate `uid` within a plugin       | Those devices fall back to local references; reason recorded                                   |
| A member cannot be resolved           | Shown unavailable; kept                                                                        |
| A room write partially fails          | Per-card errors; "n of m updated" on the header                                                |

## 11. Testing

- **Pure functions carry most of it:** schema parsing (valid, newer version,
  unreadable records, non-serialisable values); every operation, including
  "already present", local→portable upgrade, tombstones, and summaries;
  `planRoomApply` (CT gating, clamping notes, unavailable members); derived
  header state.
- **Contract:** the version bump; the existing structural tests in
  `contract.test.ts`; `guardDriver` with a throwing and a malformed
  `listGroups`.
- **Hue:** `listGroups` against a **new real capture** of `room`, `zone` and
  `grouped_light`. `scripts/record-fixtures.ts` gains those resources; room
  names scrub to stand-ins and ids remap consistently, so `children` still
  join. Costs one link-button press.
- **Elgato and fake:** `uid` derivation; fake's groups drive the UI.
- **Panel:** jsdom tests for room sections, the "Rooms…" menu, and the import
  preview; `no-plugin-ids.test.ts` keeps covering the new files automatically.
- **Coordinator, fake timers:** a room write fans out through the limiter and
  the last value wins per member.

## 12. Documentation and invariants

To add to CLAUDE.md once implemented:

- **Rooms refer to devices by `uid`, never by the composed device id** — that id
  embeds a runtime `connectionId`, which for a Key Light is its DHCP address.
- **The settings document is sync-shaped:** UUIDs, per-record revision,
  timestamps and tombstones; connections and secrets never enter it; the
  sensitive-path list is updated whenever a hardware-derived field is added.
- **Room writes go through `coordinator.apply`, one per member.** No second write
  path.

A logbook entry per completed task, as always.

## 13. Open — for later designs, not v0.1

- The sync API itself: transport, auth, conflict resolution beyond
  last-writer-wins, the keyed-hash transform for sensitive fields.
- Scenes, on top of rooms — and whether Hue scenes import the same way.
- Imports from non-driver sources (approach 2's trigger).
- Hue `grouped_light` as an optimisation (§7).
