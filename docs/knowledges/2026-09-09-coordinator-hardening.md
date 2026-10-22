# Coordinator hardening (v0 task 14)

All polling, debouncing, rate limiting and backoff now live in
`packages/host/src/coordinator/`. Nothing below the host schedules anything, and
`apps/desktop` no longer reads a device on its own.

## The criterion that contradicted the model

The plan asks for "N consecutive failures marks the device offline; a success
clears it". `model/device.ts` already had:

```ts
export function statusForError(error: PluginError): DeviceStatus {
  return error.kind === "transport" ? "offline" : "faulted";
}
```

One transport error, offline. So the criterion looked either already met or
flatly contradicted, and that had to be settled before any code was written.

It is neither. `statusForError` answers _which status a reported error implies_.
The criterion asks _how many failures before we report one_. Two questions, and
the second belongs to the coordinator:

- It is **policy**, and policy is per-vendor — a cloud API behind a flaky uplink
  wants a different N from a bulb on the LAN. It has to sit where `policies` can
  reach it.
- A `misses` field on `DeviceEntry` would put state only one file ever writes
  onto the type every reader of a device shares.

So a suppressed failure is simply not reported: the entry keeps its last reading
and `idle` status while the count builds. One dropped packet is not evidence a
light is unplugged.

An earlier draft of this work planned to add the counter to `DeviceEntry` and
flagged the file-list deviation. Reading `statusForError`'s own doc comment is
what changed it — the comment already said the coordinator was expected to back
off and retry transport errors, which is the whole design, stated in the model
and not yet built.

**Two consequences worth stating separately, because both are easy to get wrong:**

- **Only `transport` errors are counted.** An `auth` error means the bridge
  forgot us and the user must re-pair; hiding that for three cycles delays the
  one thing they can act on. Retrying it also burns budget on a request that
  cannot start succeeding.
- **Write failures are never suppressed.** The user pressed something. If it did
  not work they need to know now.

## "One poll loop per connection" cannot mean one request

The other open question was whether the Hue driver batches its reads. It does
not, and it cannot: the contract is `readState(ref)` — one device per call — and
`packages/plugins/hue/src/index.ts:398` issues
`GET /clip/v2/resource/light/{key}` per bulb. Eight bulbs are eight requests
however the host is arranged.

What the criterion protects against is eight _independent timers_, which is the
shape the obvious `useEffect` in a device card produces. Independent timers
drift into phase, cannot be spaced, and make the request rate a function of how
many bulbs are paired. So: one timer per connection, one cycle per tick, and the
per-device reads inside that cycle sequenced through the connection's limiter.
The rate becomes a property of the connection rather than of the bulb count.

## The limiter is a serial queue, not a token bucket

A bucket permits bursts by design — a full bucket sends ten requests in one
millisecond. For an API with a published _average_ budget that is fine. A Hue
bridge is not that: its limit is how fast the ZigBee radio can transmit, so
exceeding it produces `429`s and dropped commands rather than a slower average.

Hence: never two requests in flight, and a floor on start-to-start spacing
(125ms, 8/sec, under Hue's ~10/sec). Measured start-to-start rather than
end-to-start, or the observed rate would depend on latency.

**Two lanes, `command` before `poll`.** With a strictly serial queue and eight
bulbs mid-poll, a slider release would wait up to eight round trips — about a
second and a half — which is exactly the latency the optimistic-update machinery
was built to hide, undone one layer down. There is no ageing between lanes, so a
continuous stream of commands starves polling, which is correct: while the user
is dragging, the device's state is whatever they just asked for.

## The debounce only governs the first write

`waitMs` (100ms) applies to the _first_ send. After that, when a write completes
and a newer intent is waiting, it goes out immediately.

The natural reading — wait another 100ms of quiet after each round trip — makes
the control worse: every send is delayed by a round trip _plus_ deliberate
stalling, and a continuous drag never reaches a quiet moment, so nothing is sent
until the hand stops. Following the device instead bounds the rate by the two
things that are real constraints (device latency, the connection's limiter).

Coalescing is field-by-field with the newer value winning, because
`{brightness: 0.4}` then `{on: true}` must send both — two controls, two
intents, both meant — while `{brightness: 0.4}` then `{brightness: 0.9}` must
send only 0.9. "Keep the last patch" gets the second right and the first wrong.

## Two failure counters, deliberately

| Counter | Scope      | Driven by                                    | Effect                                |
| ------- | ---------- | -------------------------------------------- | ------------------------------------- |
| Backoff | Connection | Cycles where _every_ device failed           | Poll interval grows, capped, jittered |
| Offline | Device     | That device's consecutive transport failures | Status flips at N                     |

Collapsing them is wrong in both directions. A bridge that answered seven times
out of eight is up, so one unplugged bulb must not slow polling for every light
in the house. And a cycle with **no devices** counts as neither: an empty
connection says nothing about whether the bridge is reachable, so counting it
either way invents evidence.

Jitter is _full_ jitter (`random(0, delay)`), not a plus-or-minus 10% band.
Eight bulbs behind one switch fail together; full jitter spreads them across the
whole interval on the first retry, where a narrow band keeps them clustered for
many rounds. The cap is applied **before** jitter, so `maxMs` is a bound rather
than a suggestion.

`random` is injected because `vi.useFakeTimers()` controls when a callback fires
but never what a PRNG returns — without injection the jitter would be the one
part of the retry path that could not be asserted.

## What the app lost

`session.ts` used to export `readDevice` and `applyToDevice`: unthrottled
one-shot calls the panel drove directly, written before there was a coordinator.
Both are gone, and their tests with them.

Keeping them would have left a second write path skipping the debounce and the
limiter — the "two throttles that disagree" the file's own header warns about —
and the coordinator had reimplemented both anyway, so they were also duplicates.
What their tests asserted (the normalised patch reaching the driver, faulting on
a failed write, not stranding a device whose driver is gone) is now asserted in
`coordinator/__tests__/coordinator.test.ts` against the same real store and
model.

`DeviceList`'s read-on-first-sight effect is also gone. A read per mounted card
is a request rate set by what the user has scrolled into view, and it cannot be
spaced, because each card only knows about itself.

`publishConnected` and the add flow now both go through one `adopt(session,
origin, found, devices)`, which syncs _and_ watches. A connection that is synced
but never watched shows every card as `unknown` for ever; one function makes that
unreachable rather than merely unlikely.

## Things found by probing rather than by reasoning

- **A NUL byte in a template literal.** `connectionKey` was written as
  `` `${pluginId}\0${connectionId}` `` with a literal control character in the
  source. Found because `Grep` reported "binary file matches". Replaced with
  `JSON.stringify([pluginId, connectionId])` — and that turned out to matter for
  a second reason: the driver chooses its own connection id, so with any
  separator `("hue", "a b")` and `("hue a", "b")` collide, and a driver could
  reach another plugin's limiter. No separator is provably absent from an
  arbitrary string; escaping is what `JSON.stringify` already does.
- **`await coordinator.refresh(...)` deadlocks under fake timers.** The cycle's
  second read waits on a spacing `setTimeout` that only
  `advanceTimersByTimeAsync` fires, and the await never yields to it. Tests must
  start the promise, advance the clock, _then_ await. Three tests timed out at
  5s before this was understood.
- **A test that asserted the wrong thing about `confirmed`.** With no prior
  state, `beginApply` merges onto the neutral base `{on: false, brightness: 1}`,
  so an optimistic value carries `brightness: 1` and a device reporting `0.5`
  reads as a disagreement — `reconciled-different`, correctly. "Confirmed" is
  only meaningful about a device whose state was already known. The model was
  right and the test was wrong.
- **A duplicate boundary test, written and deleted.** A new scanner for "no
  timers under `packages/plugins/`" turned out to duplicate
  `packages/plugins/__tests__/no-ambient-io.test.ts`, which is better: it has
  rule-liveness tests, shares `stripComments` from `@monkideck/test-utils`, and
  excludes `__tests__`. Its own header warns against exactly the second copy
  that was about to be added. Criterion 8 was already met; grep confirms zero
  hits in shipped plugin source.

## A stranded write, found by chasing an intermittent test error

The suite passed 1212 tests and reported "Errors 1 error" on roughly one run in
three. It was an unhandled rejection, and it was a real bug rather than test
noise:

```
Error: coordinator stopped
 -> Object.stop packages/host/src/coordinator/index.ts:408
```

`limiter.clear()` rejects every queued task. Those promises are awaited inside
the coordinator, so an `unwatch` or `stop` with work still queued threw out of
`runCycle` — which `scheduler.ts` documents as never rejecting — and escaped.

Chasing it turned up something worse on the **write** path. `beginApply` has
already moved the device to `pending` before the limiter is reached, so a
rejected write left the card spinning for ever with nothing in flight to answer
it. That is precisely the stranding `abandonPending` exists for, reached from the
queue instead of from a driver. Sequence: two devices, write to both, the second
still queued, user deletes the connection.

The fix is asymmetric on purpose, and the asymmetry is the interesting part:

- **The write path catches** and calls `devices.abandon(...)`. It has to, because
  there is a `pending` device to settle.
- **The read path does not.** A rejected read has nothing to settle — the entry
  keeps whatever it had — so it is left to abort the cycle and be absorbed by the
  scheduler's own catch, which turns it into "this cycle told us nothing".

The first draft caught in _both_ places. Mutation is what showed that was one
guard too many: removing the read-path catch while keeping the scheduler's
survived the suite, because the scheduler's catch already held the line. Deleting
it also let a four-arm `readOne` union collapse to three — `"abandoned"` existed
only to carry that catch's result, and its `break` was already covered by the
`watched.has` check at the top of the cycle loop.

Two mutants that survived at that point were **my comments overclaiming**, not
test gaps: one said counting an abandoned read as a failure would poison the
backoff (it cannot — the loop is already removed, so the outcome is discarded),
the other that continuing the loop would issue requests to a deleted connection
(the `watched` check stops it). Both claims are gone. The lesson is the cheap one
to state and the easy one to skip: a comment asserting that a line is
load-bearing is itself a claim, and mutation is how you check it.

## Mutation results

27 mutants killed. Three were real test gaps and are worth naming, because each
one was a test that looked sufficient:

1. **The concurrency guard.** "Never two in flight" enqueued five tasks up
   front, so the queue was never _pumped_ mid-flight — the spacing timer alone
   held the order and the guard could be deleted. Fixed with a task arriving
   _after_ the spacing has elapsed, which is the only moment the guard is what
   stops a second request.
2. **Per-field merge.** One test asserted newer-wins for `brightness`. Reversing
   the `on` line survived. Now `it.each` over the fields.
3. **Backoff reset.** With the doubling policy the grown delay landed on 4s
   against a 5s interval, and one 5s advance fired a cycle under either — so
   "success resets the count" was not actually tested. Fixed with a flat backoff
   so the two delays are distinguishable.

A second round, after the unhandled-rejection fix, killed five more — including
"a cleared write leaves the device pending" and "`settlePoll` instead of
`abandon`" — and found the redundant read-path catch described above. Nothing
inert is left in the module: every guard that survived deletion has either been
removed or documented as belt-and-braces with the evidence.

Two mutants survive and should: the debounce's `if (slot.inFlight) return;` in
`push` and the scheduler's `!loops.has(connectionId)` in `cycle` are both
guarded again one level down, so removing either changes no observable
behaviour. Both now say so in-code, with the mutation result as the evidence,
rather than carrying a comment that claims more than it holds.

## Carried forward

- **Live-follow dragging is now possible.** `onValueCommit` still sends and
  `onValueChange` only moves a local draft, because that is what task 13 built
  against no rate limiter. There is one now, and it is the coordinator's, so the
  card can safely call `onApply` on every frame.
- **`refresh(connectionId)` is the out-of-band read.** Nothing in the app calls
  it yet; a manual refresh button would.
- **`policies` is keyed by `pluginId` and merged over `DEFAULT_POLICY`.** It is
  the seam the per-vendor work needs. The manifest-declared, host-clamped
  version is designed in the system-integration doc and is not v0.
- **Nothing pokes after a write.** `applyState` returns the device's own state,
  which `settleApply` records, so a poll on top would ask a question just
  answered.
