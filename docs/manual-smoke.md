# Manual smoke checks

Things that cannot be verified from a terminal and must be looked at by a human.
Every entry says **why** it cannot be automated, so nobody spends an afternoon
trying.

Plan task 15 owns this file and will fill in the hardware checks. It is started
early because task 7 introduced a change that genuinely cannot be verified here,
and an unverified change with no record of that fact is the thing to avoid.

---

## Verified

### The window renders with a CSP set — **task 7, verified 2026-08-29**

`src-tauri/tauri.conf.json` previously had `app.security.csp: null`. It now sets a
real policy. Confirmed by running `pnpm tauri dev`: the scaffold panel rendered as
before, and the console carried no `Refused to … because it violates the Content
Security Policy` messages.

**What this buys.** CLAUDE.md invariant 2 says plugins must never call `fetch`.
Until now that was an ESLint rule — advice to anyone writing a plugin in this
repo, and nothing at all to a plugin loaded at runtime.
`connect-src 'self' ipc: http://ipc.localhost` makes it a platform guarantee.

**How much of the shipping policy this covers.** `csp` and `devCsp` are separate
strings and only the first ships, so in principle a dev run proves nothing about
production. In practice it proves almost everything, because the two differ by
exactly one token:

```
connect-src 'self' ipc: http://ipc.localhost ws://localhost:1421
                                             ^^^^^^^^^^^^^^^^^^^ devCsp only
```

The shipping `csp` is a strict subset — it _removes_ the Vite HMR websocket,
which a bundle has no use for. Every other directive is byte-identical and has
now been exercised. What remains is listed below, and it is small.

### The narrowed Tauri ACL does not break the window — **task 7, verified 2026-08-29**

`src-tauri/capabilities/default.json` dropped `core:image`, `core:resources`,
`core:menu` and `core:tray`, leaving five sets — confirmed live in the generated
`src-tauri/gen/schemas/capabilities.json`. The same `pnpm tauri dev` run showed no
Tauri permission errors, so nothing in the running app needed one of the four.

> Phase 1 adds a tray icon and global hotkeys. `core:tray:default` and
> `core:menu:default` must be granted again then, deliberately.

---

## Open

### 1. The production bundle loads under the shipping CSP — **task 7, low risk**

**What is left.** Only one thing the dev run could not cover: in dev the page is
served by the Vite dev server, and in a bundle it comes from Tauri's custom
protocol. `'self'` resolves against a different origin in each, so `script-src
'self'` and `default-src 'self'` are the directives that could in principle
behave differently. Nothing else can — see the subset argument above.

**The check**, worth folding into the first packaging run rather than doing on its
own:

```bash
pnpm tauri build
```

then launch the executable from `src-tauri/target/release/` and confirm the panel
renders with no CSP messages in the console.

**If it fails:** set `app.security.csp` back to `null` and note which directive
was the problem here. `style-src 'unsafe-inline'` is already present because React
and Radix inject inline styles; the next most likely culprit is `script-src`,
since Tauri injects its IPC bootstrap.

### 2. The real `invoke` reaches core — **task 8; 2.1 and 2.2 verified 2026-10-24, 2.3 open**

> **Status, 2026-10-24.** Steps 1 and 2 below were covered by the task 15 in-app
> pass (see "Verified in the app"). **Step 3 — a request outside the allowlist
> returning `capability-denied` over real IPC — was not part of that pass and is
> still open.** It is the only check that exercises the full `CoreError` →
> `PluginError` path over IPC rather than over the fixture.

**What changed:** `packages/host/src/transport/tauri-transport.ts` calls thirteen
IPC commands. Every path through it is tested against an **injected** `invoke`,
which is what makes grant/seal/rollback/token-routing testable without a desktop
app at all. The default parameter that reaches for the real
`@tauri-apps/api/core` `invoke` is the one line that injection cannot cover.

**Unblocked 2026-08-30 by task 13.** `apps/desktop/src/session.ts` now calls
`createTauriTransport()` whenever `isTauriAvailable()`, so the code path exists.
It has still never been run: task 13 was built and verified in browser mode,
where the mock transport stands in and no IPC happens at all. So this moved from
"nothing to point at" to "runnable and not yet run", which is a different and
more urgent state — the count is now **eighteen** commands riding on conventions
read out of `tauri-macros` rather than observed.

**Previously:** nothing called `createTauriTransport`, so there was no code path
to run and this was not a check being skipped.

**Why it is recorded now anyway:** two conventions in that file were read out of
the installed `tauri-macros` source rather than observed at runtime — command
names stay snake_case (`RenamePolicy::Keep`) and arguments are camelCase
(`ArgumentCase::Camel`). `command-contract.test.ts` asserts both sides agree
_given_ those conventions. If the conventions themselves are wrong, every command
fails identically and only a live call reveals it.

**The check, once task 13 lands:**

1. `pnpm tauri dev`, then in devtools confirm `acl_grant` returned a 64-character
   hex token and `acl_is_sealed` returns `true` **before** any driver activates.
2. Confirm one `http_request` completes, proving argument deserialisation works
   for the nested `request` object — the most likely casualty of a wrong
   argument-case assumption.
3. Confirm a request to a host outside the manifest's allowlist comes back as
   `capability-denied` with the kind intact, which exercises the full
   `CoreError` → `PluginError` path over real IPC rather than over the fixture.

**If argument case turns out to be wrong:** the fix is
`#[tauri::command(rename_all = "snake_case")]` on every command in
`src-tauri/src/commands.rs`, plus flipping the conversion in
`command-contract.test.ts`. The test will fail until both are done, which is the
intent.

### 3. The panel behaves under the real shell — **task 13, verified 2026-10-24**

> Covered in full by the task 15 in-app pass: both themes (step 6), a slider
> under a real pointer (step 2), and the panel under Tauri (steps 1–5).

**What is covered without a window.** The whole panel renders in jsdom against
`plugin-fake`: registration including the pending/poll loop, device cards gated
on `supports`, every status, the re-registration affordance. `pnpm build`
bundles it, and the three plugins come out as separate lazy chunks, which is
`discoverBundledPlugins` working through the real Vite glob rather than a stub.

**What a human still has to look at**, and why none of it can be automated here:

1. **Both themes.** `light-dark()` resolves against `color-scheme`, and jsdom
   implements neither — `getComputedStyle` hands back the literal
   `light-dark(...)` string. The stylesheet is checked structurally instead (no
   token can exist in one theme and not the other), which is the _invariant_ but
   not the _appearance_. Switch System / Light / Dark in the header and confirm
   text stays legible on every surface, particularly the status badges, where
   the wash and the foreground are separate tokens.
2. **A slider under a real pointer.** Every slider test drives the keyboard,
   because jsdom has no layout and Radix computes thumb positions from measured
   geometry — `ResizeObserver` is a no-op stub in `vitest.setup.ts`. Drag one and
   confirm the value follows the pointer and commits once on release.
3. **The panel under Tauri**, which is check 2 above by another name.

---

## Verified against hardware — **task 15, 2026-10-23**

Run against an Elgato Key Light Air (firmware 1.0.3, build 222) and a Hue bridge
BSB003 (swversion 2071524040, apiversion 1.78.0, 38 lights). Both hardware
suites pass; both captures are in `fixtures/captured/` beside the curated sets,
with the firmware recorded in each `capture.json`.

```bash
MONKIDECK_ELGATO_IP=<ip> npx vitest run packages/plugins/elgato/src/__tests__/hardware.test.ts
MONKIDECK_HUE_IP=<ip> MONKIDECK_HUE_LIGHT="<a light it is fine to change>" \
  npx vitest run packages/plugins/hue/src/__tests__/hardware.test.ts
node scripts/record-fixtures.ts <elgato|hue> <ip> --out <staging dir>
```

### Elgato

- **A partial PUT merges.** Brightness set to 23, then `{"lights":[{"on":1}]}`
  alone: brightness still 23. `applyState` still does read–modify–write — one
  model and one firmware is thin evidence to drop it on — but the extra GET is
  now known to be removable for a Key Light Air on 1.0.3.
- **A chunked PUT is rejected.** `node:http` with no `Content-Length` streams
  the body chunked, and the light answers 400 `Fail to parse JSON data`. The
  shipping transport (reqwest, buffered body) always sends a length, so the
  driver never meets it; every hand-rolled client in `scripts/` and the hardware
  tests now sets one.
- Still unconfirmed: a **Light Strip**, a **Key Light Mini** and a plain **Key
  Light**. No hardware.

### Hue — the seven claims, answered

| #   | Claim                                        | Answer                                                                                                  |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | A CLIP v2 PUT merges                         | **Yes.** 30%, then `{on}` alone, read back 30.04%. No read-before-write needed                          |
| 2   | `bridgeid` / `bridge_id` differ in case only | **Yes.** The identity check passed on every connect                                                     |
| 3   | `dimming.brightness: 0` is rejected          | **No — accepted, 200.** The `min_dim_level` floor is a harmless conservatism                            |
| 4   | A removed key gets 401 or 403                | **Not tested by removal.** An invalid key gets 403 + the 432-byte HTML page; both map to `auth`         |
| 5   | A GET right after a PUT shows a fade         | **No.** Read back 0.3004 immediately after asking for 0.3                                               |
| 6   | `mirek_valid` goes false in colour mode      | **Yes, with `mirek: null`.** 4 of 20 colour lights were in colour mode; green read back as `hsv`        |
| 7   | Undocumented fields                          | **Many** — `powerup`, `effects_v2`, `timed_effects`, `signaling`, `geometry`, `service_id`… all ignored |

**#7 found an identifier.** `/clip/v2/resource/bridge` carries `import.origin`,
the bridge ID of the bridge this one was **migrated from** — a third EUI-64,
lower-case, under a key no README listed. The recorder's literal-matching pass
could not see it, because nothing this run observed matched it. The fix is a
key-independent `eui-64` rule in both the recorder and `scan-secrets.sh`.

**One press authorises one application.** Two processes polling `POST /api`
through the same link-button press got one key between them — twice, whichever
asked first. The documented "thirty seconds after a press" is a window for
_one_ pairing on this firmware, not for everyone who asks.

Also verified:

- `cargo test -p monkideck-core -- --ignored` — the real Windows Credential
  Manager round-trip, and strict-rejects / relaxed-accepts against
  `self-signed.badssl.com`. All three pass.

---

## Verified in the app — **task 15, 2026-10-24**

Everything above ran the drivers through a Node stand-in for the transport.
This pass ran the real app, and doubles as checks 2 and 3 in the Open section.

**All six steps below were run and reported working by the user on
2026-10-24.** Recorded as reported: the individual observations — how many
missed polls before `offline`, the token's length — were not written down at
the time. If a regression is ever suspected here, re-run the steps and record
the specifics.

The steps, in the order run:

1. `pnpm tauri dev`. In devtools, confirm `acl_grant` returned a 64-character
   token and `acl_is_sealed` is `true` before any driver activates (check 2.1).
2. **Add the Key Light** by IP. It appears with a colour-temperature slider and
   no colour picker; drag brightness under a real pointer and confirm one commit
   on release (check 3.2). That is a real `http_request` over IPC (check 2.2).
3. **Pair the bridge from the form.** Press the link button when the
   `awaitAction` step asks. Expect 38 devices, and colour pickers only on colour
   bulbs.
4. **Pull the Key Light's power.** It must go `offline` after the coordinator's
   miss threshold, not on the first missed poll, and come back on its own when
   power returns.
5. **Quit and relaunch.** Both connections come back with no prompt — the Hue key
   from the keychain, not from a file. The bridge must not ask to be paired again.
6. Switch System / Light / Dark and check the status badges stay legible
   (check 3.1).

Then remove the spare `monkideck#fixtures` and `monkideck#desktop` entries in
the Hue app under Settings → Apps — every pairing above left one.
