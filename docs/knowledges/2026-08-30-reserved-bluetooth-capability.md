# Reserving a capability: a name with no shape, refused on purpose

**Date:** 2026-08-30
**Scope:** v0 plan task 12b — `bluetooth` joins `mdns` as a manifest slot the
host **refuses**. Touches `packages/plugin-api/src/manifest.ts`,
`packages/host/src/manifest-schema.ts`, and their tests.

---

## 1. What a reserved slot is actually for

v0 reaches devices over the network. v1 adds local transports — Bluetooth and
USB HID, with the Logitech Litra family as the motivating device — and that work
is planned in `docs/plans/2026-08-29-monkideck-v1-plan.md`.

The obvious reading of "reserve the slot" is _so the change is additive later_.
That is true and it is the smaller half. `capabilities` is a `z.strictObject`,
so an unknown key is a hard error, and without a reserved entry a manifest
saying `"bluetooth": {...}` is refused with:

```
invalid manifest — (root): Unrecognized key: "bluetooth"
```

which tells a plugin author they made a typo, for a capability the project fully
intends to support. The slot converts that into a reason and a version. The
message it produces instead:

> declares the `bluetooth` capability, which is reserved and unimplemented in
> v0. v0 reaches devices over the network only, and a Bluetooth device pairs to
> this computer rather than serving an address — so it needs a transport in
> monkideck-core, not just a manifest slot. That is v1. There is no v0
> substitute for a device with no network API.

The last sentence is deliberate. The `mdns` refusal ends by naming an
alternative ("use manual address entry via configSchema instead") because one
exists. For a device with no network API there is none, and saying so is more
useful than inventing one.

Because both messages share a generic opening and differ only in the
explanation, the two live in one table:

```ts
const RESERVED_CAPABILITIES: readonly (readonly [name: string, explanation: string])[];
```

---

## 2. The name is reserved. The shape is not.

`mdns` reserves a shape as well as a name: `{ serviceTypes: string[] }`. It can,
because mDNS discovery has one obvious shape and nobody disputes it.

Bluetooth does not have that luxury, and the reason is written into the v1 plan
as its own first task: it is **not yet known** whether the Litra is controlled
over Bluetooth Classic HID, BLE GATT, or USB HID with Bluetooth doing something
else entirely. Those answers want different grants — a HID grant names a vendor
and product id, a GATT grant names service UUIDs, and those are different number
spaces.

So this slot reserves the name and leaves the shape open:

```ts
readonly bluetooth?: JsonValue;
```

The argument for guessing a shape anyway is that a typed field is more useful
than an untyped one. It is not, here, and the reason is worth stating: **a slot
that is always refused can be given any shape later.** No manifest declaring it
can load, so there is no plugin for a shape change to break. Guessing therefore
buys nothing, and it costs something real — a typed, documented field in a
contract reads as a decision, and a reader would be right to treat it as
settled.

What _is_ already settled is not a field name but a constraint, and it is
recorded in the doc comment because it outlives whichever transport wins:

> whatever shape lands must make **"every device on this machine"
> inexpressible**. A keyboard is a HID device, so a plugin that can open
> arbitrary ones can read keystrokes.

---

## 3. `JsonValue`, not `unknown` — found by the compiler

The field was first written `readonly bluetooth?: unknown`, which is the natural
way to say "shape undecided". `pnpm typecheck` refused it in one line:

```
packages/plugin-api/src/__tests__/contract.test.ts(77,25):
  error TS2344: Type 'false' does not satisfy the constraint 'true'.
```

Line 77 is `type _Manifest = Expect<IsSerialisable<PluginManifest>>;`. A manifest
crosses the IPC boundary, so the contract asserts at the type level that the
whole of it survives JSON — and `unknown` admits a `Map`, a function, a
`bigint`. `JsonValue` says the same "shape undecided" without abandoning the
boundary rule.

This is the type-level test from task 3 doing exactly the job it was written
for, on the first compile after the field existed. Worth recording because the
failure message names neither the field nor the rule: `Type 'false' does not
satisfy the constraint 'true'` is what a type-level assertion looks like when it
fires, and knowing that is the difference between a two-minute fix and a
confusing afternoon.

The zod schema stays deliberately wider than the contract:

```ts
bluetooth: z.unknown().optional(),
```

Not an inconsistency. The contract describes a _well-formed_ manifest, which has
to survive JSON. The schema has to be able to **see whatever was actually
written** in order to refuse it, and its input is `unknown`.

`.optional()` is load-bearing, and this is a zod v4 behaviour change worth
knowing: `z.unknown()` inside an object is a **required** key that happens to
accept `undefined`, so omitting `.optional()` refuses every manifest that does
not mention bluetooth. In zod v3, `unknown` keys were implicitly optional.

---

## 4. Presence, not truthiness

The refusal for `mdns` was a truthiness test:

```ts
if (manifest.capabilities.mdns) {
  ...;
}
```

That was adequate while the slot had a shape — a non-object `mdns` is rejected
by the schema before policy sees it. It is **not** adequate for a slot the
schema accepts as `unknown`, because every one of these is writable JSON and
every one is falsy:

```json
{ "capabilities": { "bluetooth": false } }
{ "capabilities": { "bluetooth": null } }
{ "capabilities": { "bluetooth": 0 } }
{ "capabilities": { "bluetooth": "" } }
```

Under a truthiness test each parses, each reads as "not declared", and the
plugin loads with the capability silently absent. That is the same failure the
reservation exists to prevent, arrived at from the other side: `manifest.ts`
names it as _"a capability that appears to work but does not."_

So the check is presence:

```ts
if (name in manifest.capabilities) {
  ...;
}
```

This depends on a library behaviour rather than a language one, so it was probed
before being relied on rather than assumed. In zod v4 a `strictObject` output
**omits** an optional key absent from the input and **keeps** it when present
with any value, `undefined` included:

| input                      | output keys     | `"bluetooth" in output` |
| -------------------------- | --------------- | ----------------------- |
| `{}`                       | `[]`            | `false`                 |
| `{ bluetooth: false }`     | `["bluetooth"]` | `true`                  |
| `{ bluetooth: undefined }` | `["bluetooth"]` | `true`                  |

Both halves are pinned by tests, and the second matters as much as the first: a
presence test that always matched would look correct against the refusal cases
and refuse every plugin in the project.

The change closes one narrow pre-existing hole as a side effect.
`{ mdns: undefined }` used to parse and load; it is now refused. Unreachable
from a JSON file, which has no `undefined` — but `parseManifest` takes
`unknown`, so a TypeScript caller can construct it, and declared is declared.

---

## 5. The path a manifest takes

```mermaid
flowchart TD
    A["manifest.json (untrusted)"] --> B{"zod strictObject"}
    B -- "unknown key" --> R1["refused: Unrecognized key"]
    B -- "wrong shape" --> R2["refused: shape error"]
    B -- "ok" --> C{"reserved name present?"}
    C -- "mdns / bluetooth" --> R3["refused: reserved and unimplemented in v0<br/>+ what to do instead"]
    C -- "no" --> D{"other policy: drivers, duplicates"}
    D -- "fails" --> R4["refused with a reason"]
    D -- "ok" --> E["toManifest: field whitelist"]
    E --> F["PluginManifest (trusted)"]

    style R3 fill:#fde68a,stroke:#b45309,color:#000
    style F fill:#bbf7d0,stroke:#15803d,color:#000
```

`toManifest` never copies a reserved field onward, which is defence in depth
that is **unreachable for these two names** — the policy check refuses first, so
nothing declaring them ever gets there. It earns its keep for a field that is
one day added to the schema and not yet wired through.

---

## 6. No `apiVersion` bump

`PLUGIN_API_VERSION` stays `0.1`.

A MINOR bump signals "there is something new a plugin may rely on". A capability
that cannot be granted is nothing to rely on — no manifest declaring it loads.
The bump belongs to v1 task 4, which turns the slot into a real capability and
takes the contract to `0.2`; bumping now would either steal that or force it to
`0.3` and contradict its own acceptance criterion.

Every capability field stays optional, so `elgato`, `hue` and `fake` are
unchanged.

---

## 7. What was verified

### The gates

| Gate                | Result                            |
| ------------------- | --------------------------------- |
| `pnpm test`         | 1018 passed, 9 skipped (33 files) |
| `pnpm typecheck`    | clean                             |
| `pnpm lint`         | clean                             |
| `pnpm format:check` | clean                             |
| `pnpm scan:secrets` | exit 0                            |

No Rust changed, so the `cargo` gates are untouched from task 12a.

Ten tests were added: the refusal and its message; six spellings of a bluetooth
declaration (`false`, `true`, `null`, `0`, `""`, `{}`); an explicitly-undefined
reserved key; the absent-key case; a loader-level refusal proving it fires where
a real plugin meets it; and a `plugin-fake` conformance assertion that the slot
is absent from a plugin that does not want it.

### Mutation testing

Ten mutations — eight verified with `vitest`, two with `tsc`, because the
contract type is only observable to the compiler.

| #   | Mutation                                     | Result       |
| --- | -------------------------------------------- | ------------ |
| M1  | truthiness instead of presence               | caught       |
| M2  | reserved list drops `bluetooth`              | caught       |
| M3  | reserved list drops `mdns`                   | caught       |
| M4  | loop runs but never refuses                  | caught       |
| M5  | refusal drops the per-capability explanation | caught       |
| M6  | schema stops accepting a `bluetooth` key     | caught       |
| M7  | schema makes `bluetooth` a required key      | caught       |
| M8  | `toManifest` leaks the reserved slot onward  | **survived** |
| M9  | contract slot widened to `unknown` (`tsc`)   | caught       |
| M10 | contract slot removed (`tsc`)                | caught       |

**M8 survived by construction, and no test should be written to kill it.** The
whitelist runs only after the policy check passes, and nothing declaring a
reserved name gets that far — so the leak is unobservable precisely because the
refusal works. The mutations that would make it observable are M2 and M3, and
both are caught. Recorded rather than contrived around: a test that could only
pass by reaching dead code would be testing the harness.

### What is not verified

Nothing here has been exercised against a real Bluetooth device, and nothing
should be — that is the point. The first evidence that the reservation was the
right shape arrives in v1 task 1, when the transport question is answered.

---

## 8. Architectural decisions

### AD-1 — Reserve the name, leave the shape open

**Decided:** `bluetooth?: JsonValue`, with the shape deferred to v1 task 1.

**Alternatives:** (a) reserve `{ devices: [{ vendorId, productId }] }`, matching
the HID-shaped ACL the v1 plan sketches. (b) reserve nothing and let it be an
unknown key until v1.

**Why this won:** (a) writes an unmade decision into the contract — whether the
grant names USB-IF vendor ids or Bluetooth SIG service UUIDs is v1 task 1's
output, and a reader would fairly take a typed field as settled. It also buys
nothing, since a slot that is always refused can be reshaped freely. (b) gives
up the only thing the reservation is actually for: the refusal message.

**Revisit when:** v1 task 1 answers the transport question. The shape lands
then, in the same change that makes the capability real.

### AD-2 — Refuse on presence, not truthiness

**Decided:** `name in manifest.capabilities`, for both reserved names.

**Alternatives:** (a) keep the truthiness test and make the schema reject
non-object values. (b) truthiness, and accept that `"bluetooth": false` loads.

**Why this won:** (a) means the schema must know the shape — exactly what AD-1
declines to decide — and it would answer `{"bluetooth": false}` with "expected
object, received boolean" instead of the explanation. (b) is the silent-absence
failure the whole slot exists to prevent.

**Revisit when:** the slot becomes a real capability. Once it is granted rather
than refused, the schema owns its shape and presence stops being the question.

### AD-3 — No `apiVersion` bump for a refused slot

**Decided:** stay at `0.1`; v1 task 4 takes it to `0.2`.

**Alternatives:** bump to `0.2` now, since `PluginCapabilities` gained a field.

**Why this won:** the version exists so the host can decide whether a plugin's
expectations are met. A field no plugin can use creates no expectation. Bumping
now would also collide with the v1 plan's own acceptance criterion.

**Revisit when:** never, for this field. The rule generalises: version bumps
follow what a plugin can _rely on_, not what the type declares.

---

## 9. References

### Consulted

- [zod v4 — object types and optionality](https://zod.dev/api?id=objects) — the `z.unknown()` required-key change from v3, confirmed empirically before being relied on
- `docs/plans/2026-08-29-monkideck-v1-plan.md` — tasks 1, 3 and 4: the transport question, the ACL shape, and the change that makes this slot real
- `docs/knowledges/2026-08-28-plugin-api-contract.md` — §5 "Deliberately not built", where `mdns` set the precedent this follows

### In this repository

- `packages/plugin-api/src/manifest.ts` — the reserved field and its reasoning
- `packages/host/src/manifest-schema.ts` — `RESERVED_CAPABILITIES` and `checkManifestPolicy`
- `packages/host/src/__tests__/manifest-schema.test.ts` — the refusal cases
- `packages/plugin-api/src/__tests__/contract.test.ts` — the serialisability assertion that caught `unknown`
