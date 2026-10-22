# Connection persistence: a namespace that belongs to no plugin

**Date:** 2026-08-29
**Scope:** v0 plan task 12a — the connections a user registers survive a restart.
Adds a host namespace to `monkideck-core`, its own capability token, five IPC
commands, and `packages/host/src/connections/`.

---

## 1. The gap this closes

By task 12 the app could ask a plugin's questions and validate the answers. It
could not remember them.

`ConfigForm` handed `{ values, secrets }` to a caller that did not exist. Nothing
wrote the result anywhere. Every launch started with zero connections, which for
Hue means walking to the bridge and pressing the link button again.

The plan was worse than silent about it: task 15 listed _"app restart restoring
connections"_ as a **manual smoke check** — a check for a feature no task built.
That is a specific and useful kind of plan bug, because it reads as covered.

---

## 2. Three stores, three jobs

Conflating these is the failure mode, so they are named before anything else:

| What                                       | Where                                       | Who writes it                             |
| ------------------------------------------ | ------------------------------------------- | ----------------------------------------- |
| Credentials — Hue's application key        | OS keychain, via `ctx.secrets`              | the plugin (or the host, at registration) |
| Plugin state — Hue's `paired-address/<ip>` | `{root}/plugins/<id>.json`, via `ctx.store` | the plugin                                |
| **The connection list**                    | **`{root}/host.json`**                      | **the host, only**                        |

The third is host-owned and deliberately unreachable from `ctx` in any form. A
plugin that could read it would learn about every _other_ plugin's devices; one
that could write it could delete them. Neither is anything a driver needs — a
driver is told which connection to open, it does not decide which exist.

```mermaid
graph TB
  subgraph webview["webview"]
    UI["ConfigForm<br/>task 12"]
    CS["connections/<br/>schema · store · restore"]
    D["drivers — hue, elgato"]
    UI -- "values" --> CS
    UI -- "secrets" --> SB["SecretsBackend"]
    CS -- "connect(config)" --> D
  end
  subgraph core["monkideck-core"]
    HT["host token"]
    ST["StoreTransport"]
    KC["keychain"]
  end
  CS -- "host token" --> HT --> ST
  D -- "plugin token" --> ST
  SB --> KC
  ST --> F1["{root}/host.json"]
  ST --> F2["{root}/plugins/*.json"]
```

---

## 3. The separation is structural, not a reserved name

`StoreTransport` already had a good idea worth extending rather than copying:
**a key never becomes a path component.** One file per plugin, keys are object
keys inside it, so `../../etc/passwd` cannot escape because it is a string in a
map. The only caller-influenced value that becomes a filename is `plugin_id`,
whose alphabet is `[a-z0-9][a-z0-9-]*` — no dots, no separators.

Host state extends that discipline instead of introducing a new one. Plugin files
are `{root}/plugins/{id}.json`; host state is `{root}/host.json`, a **sibling of
that directory**. There is no plugin id that produces it, not because a list
forbids `host` but because the path is built by joining `plugins` first.

The test asserts it on disk rather than through the API, for the same reason the
existing traversal tests do — a validator can be wrong, but a filesystem either
has the file or it does not:

```rust
assert_eq!(tree(directory.path()), vec!["host.json", "plugins/hue.json"]);
```

`read_object` and `write_object` were changed to take a `&Path` and a
description, so both namespaces share one atomic write (temp file + rename), one
256 KB value cap and one 4 MB file cap. Only the path differs.

---

## 4. The host needs its own capability token

Task 7's design is that **no IPC command accepts a plugin id** — a caller
presents an opaque token and core translates it. `plugin_for` is the only such
translation.

The host is not a plugin, so there is nothing to translate. The obvious move is a
token-less `host_store_set`. That is wrong: everything shares one webview realm
in v0, so a plugin could call it directly over IPC — after sealing, when
`acl_grant` has stopped working — and rewrite the user's connections.

So the host gets a token too, minted once before the seal.

It lives in **its own field**, not as an entry in the `token → plugin id` map:

```rust
host_token: RwLock<Option<String>>,
```

Putting it in the map would need a sentinel identity, and a sentinel that
`validate_plugin_id` happens to reject is protection by luck. With a separate
field there is no path from a host token into `plugin_for` at all — which the
tests check in **both** directions, because only one of them is obvious:

- a plugin token reaching host state is the attack, and is denied;
- a host token reaching a _plugin's_ namespace is the mirror image, and is also
  denied.

Honesty about strength: this is exactly as strong as a plugin's token, which is
to say defence in depth against accident and against a plugin reaching for
something it was not handed — not a boundary against code sharing the realm.
`CLAUDE.md` already says this about the capability ACL; nothing here changes it.

```mermaid
stateDiagram-v2
  [*] --> Open: Runtime::new
  Open --> Open: grant_host() once
  Open --> Open: grant(plugin) per manifest
  Open --> Sealed: seal()
  Sealed --> Sealed: grant_host() → denied
  Sealed --> Sealed: grant() → denied
  Sealed --> Sealed: host_store_* with the host token → allowed
  Sealed --> Sealed: host_store_* with a plugin token → denied
  note right of Open
    Every grant happens before
    a single plugin module is imported.
  end note
```

---

## 5. What a stored record is, and what it is not

```ts
type StoredConnection = {
  id: string; // host-minted
  pluginId: string;
  driverId: string;
  label: string; // display text; nothing keys on it
  config: Readonly<Record<string, JsonValue>>; // opaque
};
```

**No `host`, no `ip`, no `address`.** The moment a record has an address column, a
device that is not reachable by address cannot be saved — and the v1 plan is
Bluetooth. An opaque config means a Bluetooth connection storing a device handle
fits with no migration and no change to this file.

**The `id` is host-minted, and the driver's `connectionId` is not it.** A driver
invents `connectionId` at connect time — Hue uses the bridge ID, Elgato uses the
address — so before connecting there is nothing to key on. More to the point,
Elgato's _moves_: persisting it as the identity would make a light that changed
address read as a new device and lose whatever the user named it.

**It never contains a secret**, and that is inherited rather than restated:
`splitValues` returns `values` and `secrets` separately and a secret never enters
`values`. The test asserts it anyway, because it is the property that matters
most and inheritance is not visible at the call site.

**It is versioned from the first commit.** There is nothing to migrate yet; the
field exists so there never has to be a guess. A file from a **newer** version is
refused outright — reading what it can and writing the result back would silently
delete whatever the newer version added, which is the one failure a user cannot
recover from.

### `unknown` was not good enough, and neither was a cast

A strict zod parse of an opaque object yields `Record<string, unknown>`, but
`driver.connect` needs `ConnectionConfig` — `Record<string, JsonValue>`. The
first version simply did not compile.

A cast would have worked and would have been a lie. What the host actually can
check — without knowing what any key _means_ — is that the object is JSON, and it
already owns that check: `findSerialisationProblem`, the same one
`checkBoundaryPayload` runs on every other payload crossing this boundary. So the
config is validated with it and narrowed on the strength of that, with a path to
the offending value in the rejection message.

---

## 6. Restoring, and why it is slow on purpose

Restoring is `driver.connect(config)` — the _same_ call registration made. So
**verification runs on every launch, not only at registration**: Hue re-reads its
bridge ID before sending its application key and refuses if the address now
answers as a different bridge. Nothing shortcuts that, and nothing should. A
"fast path" that skipped the driver would be a fast path around the only identity
check there is.

It is **sequential**. `Promise.all` across N records fires N bursts at once; a
Hue restore costs four requests against a bridge that tolerates about ten
commands per second, so three bridges in parallel are over budget before a single
light has been polled. The coordinator owns rate limiting (task 14) and this
predates it, so it takes the conservative option rather than inventing a second
throttle that would later have to be reconciled with the real one.

Three outcomes need distinguishing, and one of them is easy to get wrong:

| Outcome           | Meaning                                      | UI                   |
| ----------------- | -------------------------------------------- | -------------------- |
| `Ok(connected)`   | restored                                     | show the devices     |
| **`Ok(pending)`** | **did not restore** — the credential is gone | re-pair              |
| `Err(auth)`       | wrong device, or key revoked                 | re-pair              |
| `Err(transport)`  | unplugged                                    | offline, retry later |

`pending` is the trap: it is `ok: true` and still means the connection is not
usable. `needsReRegistration` exists to name that rather than leave it as a
status check somebody forgets. Offering "re-pair" for an unplugged light would
send the user to do something that cannot help, so `transport` is deliberately
excluded — and tested.

A connection whose plugin is **not loaded** is reported and **kept**. A plugin can
be refused at load for a bad manifest or removed between runs; deleting the
user's connection because of it would be the wrong repair.

---

## 7. Secrets at registration

`ConfigForm` produces secrets; they go to the keychain, via the host's
`SecretsBackend` — the same one that builds `ctx.secrets`, addressed by plugin id.

**A secret field's `key` is the keychain key, in the plugin's own namespace.** A
field declared `{ kind: "secret", key: "token" }` is readable by that plugin as
`ctx.secrets.get("token")` and by nobody else. That convention is the only thing
joining the two halves, so it is written down rather than left to be inferred.

Ordering is deliberate: **secrets first, record second.** A credential written
with no record is recoverable — the next registration overwrites it — while a
record whose credential failed to save is a connection that looks fine and is
not. Supplying secrets with no backend configured is a loud `contract` error
rather than a silent drop, for the same reason.

No shipped plugin declares a secret field. Hue's application key is _issued_ by
pairing rather than typed; Elgato has no credential. So this path is exercised
only by its tests and remains the most speculative surface here.

---

## 8. What was verified

### The gates

```
pnpm test          1008 passed | 9 skipped (1017)     33 files
pnpm typecheck     clean
pnpm lint          clean
pnpm format:check  clean
pnpm scan:secrets  exit 0
cargo test -p monkideck-core   6 suites, all ok (25 store, 63 lib)
cargo clippy --workspace --all-targets   0 warnings
```

### Mutation testing

26 mutations — 21 TypeScript, 5 Rust — **all caught**, after two rounds.

| Survivor                        | What it was                                                                                                                                                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S7 accept a record with no `id` | **Real gap.** An id is what `remove` and `rename` address; a record without one is unaddressable, and two of them would collide on the _duplicate_ check and be reported as duplicates — hiding the real cause. Now tested for both a missing and an empty id. |
| R1 restore in parallel          | **My mutation was invalid**, not the test: it still awaited inside the loop, so it was sequential and proved nothing. Rewritten to start every connect before awaiting any, and then caught.                                                                   |

The Rust pass covered the two security-critical claims directly: making
`check_host` always pass, and moving `host.json` inside `plugins/`. Both caught.
So was reading a corrupt file as empty — the mutation that would silently delete
every connection a user had.

### Three failures worth recording

**A `str.replace` that silently did nothing — twice.** Python's `str.replace`
returns the input unchanged when the target is absent, so a patch that missed
reported success. The first miss put the host-token mint nowhere; the second
targeted `ConfigForm.tsx` for a line living in `ConfigFieldControl.tsx`. Both
were caught downstream, but only by luck of what failed next. Every later patch
in this task asserts the target is present first.

**The contract test earned its keep.** Adding five Rust commands with no
TypeScript caller failed `command-contract.test.ts` immediately, naming all five
— which is exactly the failure it was written for in task 8, arriving as
designed rather than as a runtime argument-deserialisation error nobody sees
until a user drags a slider.

**Twenty-one transport tests broke, and they were right to.** `grantCapabilities`
now makes an extra `acl_grant_host` call, so every recording double returned
`undefined` for it and every ordering assertion shifted by one. The doubles
needed teaching, not the code. This is the same single-assumption breakage that
task 10 caused when a second bundled plugin appeared, and it is a good sign: the
tests assert the exact IPC sequence rather than a loose subset.

### What is not verified

**The real `invoke` still has not run.** Every path is tested against an injected
double; nothing has called `acl_grant_host` over live IPC. That is the same open
item `docs/manual-smoke.md` already records for task 8, now with five more
commands riding on it — and it stays blocked until task 13 wires the host into
`apps/desktop`.

---

## 9. Architectural decisions

**AD-1 — host state is a sibling file, not a reserved plugin id.**
`{root}/host.json` beside `{root}/plugins/`. Collision is impossible because the
plugin path joins `plugins` first, not because a name is on a list.
_Alternative:_ a reserved id such as `host`, or a sentinel outside the plugin
alphabet. Rejected: both need a check that must stay correct forever, and this
needs none. _Revisit if_ host state grows beyond a handful of keys, at which
point a `host/` directory with the same one-file-per-namespace rule is the shape.

**AD-2 — the host has its own capability token, in its own field.**
Not an entry in the `token → plugin id` map.
_Alternative:_ token-less host commands. Rejected: a plugin could call them after
seal. _Alternative:_ a sentinel id in the map. Rejected: it would make a host
token resolvable as an identity, protected only by `validate_plugin_id`
incidentally rejecting the sentinel. _Revisit_ when plugins move to Workers,
where the realm boundary becomes real and this becomes a genuine control rather
than defence in depth.

**AD-3 — the record's id is host-minted; the driver's `connectionId` is runtime-only.**
_Alternative:_ persist `connectionId` as the identity. Rejected: Elgato's is an
address and moves with DHCP, so a relocated light would read as a new device.
_Revisit if_ a driver ever needs to find a connection by its own id — the fix is
a lookup, not a change of identity.

**AD-4 — config is validated as JSON, never as a schema.**
`findSerialisationProblem` rather than a zod shape or a cast.
_Alternative:_ a recursive zod JSON schema. Rejected: it says the same thing more
slowly and without a path to the offending value. _Alternative:_ `as` cast.
Rejected: it asserts a property nothing checked. _Revisit:_ never — the host
learning a plugin's config shape is the thing this design exists to prevent.

**AD-5 — restore is sequential.**
_Alternative:_ `Promise.all`, or a throttle here. Rejected: the first is over the
Hue budget at three connections; the second would be a second rate limiter to
reconcile with task 14's. _Revisit_ when the coordinator lands — this should hand
it the work rather than loop.

**AD-6 — a newer file version is refused, not read leniently.**
_Alternative:_ read what parses and write back. Rejected: that silently deletes
whatever the newer version added, which is the one outcome a user cannot undo.
_Revisit:_ never; add migrations forward instead.

**AD-7 — secrets are written before the record.**
_Alternative:_ record first. Rejected: a record whose credential failed to save is
a connection that looks fine and is not, while an orphaned credential is
overwritten by the next registration. _Revisit if_ the keychain ever becomes
slower than the store, making the window worth narrowing differently.

---

## 10. References

- **Atomic file replacement** — `fs::rename` over a temporary in the same
  directory, atomic on NTFS and POSIX. The property that makes a crash mid-write
  lose nothing; already used for plugin state and inherited here unchanged.
- **zod 4** — <https://zod.dev> — used exactly as `manifest-schema.ts` uses it:
  strict on the host's own fields, silent on a plugin's. Note the same
  `exactOptionalPropertyTypes` friction recorded in CLAUDE.md.
- **Tauri command argument case** — `ArgumentCase::Camel`, read out of the
  installed `tauri-macros` source and asserted by `command-contract.test.ts`. The
  five new commands inherit it.
- Earlier entries, particularly [the IPC adapter](./2026-08-28-ipc-adapter-and-tokens.md)
  (why no command takes a plugin id, and what a token does and does not buy),
  [the Rust core transport](./2026-08-28-core-transport.md) (keys never becoming
  path components), and [host-rendered config forms](./2026-08-29-host-rendered-config-forms.md)
  (where `values` and `secrets` are split apart).
- `docs/plans/2026-08-29-monkideck-v1-plan.md` — the reason a record carries no
  transport-specific field.
