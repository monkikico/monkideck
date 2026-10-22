# Implementation Plan: MonkiDeck v1 — local-transport devices

**Date:** 2026-08-29
**Design doc:** `docs/plans/2026-08-28-monkideck-architecture-design.md`
**Depends on:** v0 complete (`docs/plans/2026-08-28-monkideck-v0-plan.md`), in
particular task 12b, which reserves the capability slot this plan fills.

---

## Overview

v0 controls lights that speak **HTTP over the LAN** — an Elgato Key Light and a
Philips Hue bridge. v1 adds devices that speak to _this computer_ rather than to
the network: **Bluetooth first, USB HID alongside it**, with the Logitech Litra
Beam LX as the motivating hardware.

The plugin architecture does not change. A Litra driver is a plugin exactly like
`elgato` and `hue` — a manifest, `activate(ctx)`, a `configSchema`, and the same
`DriverPlugin` methods. What changes is that `PluginContext` gains a way to reach
a local device, and `monkideck-core` gains a transport that can enforce it. Every
architectural property v0 established holds: the host owns polling and rate
limiting, the plugin gets no ambient I/O, capabilities are declared in the
manifest and enforced in Rust, and the UI never branches on `pluginId`.

### This pulls work forward from phase 3, deliberately

The approved design doc puts a HID capability in **phase 3** ("Physical surface",
§9) and tray/hotkeys in **phase 1**. This plan moves the local-transport work
into v1 because the device it unlocks is one the user owns now, and because the
phase-3 framing bundled it with Stream Deck-class button hardware and image-push
rendering — a much larger scope that is not needed to turn on a lamp.

**What is deliberately _not_ pulled forward:** the button-binding model and
image-push rendering stay in phase 3. This plan takes the transport only.

**Open sequencing question, for the reader to settle:** the design doc's phase 1
is tray, global hotkeys, autostart and an _actions_ concept. That work is
independent of everything here. It can ship as v1 alongside this, or as v1.1.
This plan does not assume either — it is scoped to device connectivity, and
§"Not in this plan" says so.

---

## The thing that gates everything

**Nobody has looked at a Litra on the wire.** Everything below about report
formats, product IDs and even _which stack it uses_ is community knowledge and
inference, not observation. Task 1 exists to replace that with facts, and the
tasks after it are shaped by its answer:

- **If it is Bluetooth Classic HID**, it arrives through the same HID stack as
  USB, one capability covers both links, and tasks 2–4 are one transport.
- **If it is BLE GATT**, it is a second transport with its own connection model,
  characteristic discovery and pairing lifecycle — materially more work than USB,
  and the plan below roughly doubles in tasks 2–3.

Evidence so far, from enumerating the dev machine on 2026-08-29: Bluetooth HID
devices _do_ appear under `HIDClass` on Windows (a `BTHENUM\{00001124-…}` entry
was present), so the first case is at least possible. No Logitech device was
attached, so nothing was confirmed.

**Do not start task 2 before task 1 answers this.**

---

## Tasks

### 1. Identify the transport, against real hardware

**Goal:** Replace inference with a captured report descriptor and a working
round-trip from a throwaway script.

**Files affected:**

- `scripts/probe-local-device.mjs`
- `docs/manual-smoke.md`

**Acceptance criteria:**

- [ ] The Litra's vendor and product IDs are read off the attached device, not looked up
- [ ] It is established whether control is BT Classic HID, BLE GATT, or USB-only with Bluetooth serving some other function
- [ ] A HID report descriptor (or GATT service/characteristic map) is captured and recorded
- [ ] One command — on/off is enough — is proven to work from a plain script with no MonkiDeck code involved
- [ ] The front white channel and the rear RGB bar are established as one device or two, which decides whether the driver reports one `DriverDevice` or two
- [ ] Whether Logitech G HUB / Litra Desktop holds an exclusive handle is established, because a device another app has opened is a support burden either way

**Risk:** The protocol is **reverse-engineered, not published**. Unlike Elgato
(semi-documented) and Hue (fully documented, versioned), a firmware update can
change it with no changelog and no deprecation. Design for loud failure: verify
the device answers as expected at connect and refuse rather than writing blind.

**Risk:** Capturing HID traffic may need a sniffer (Wireshark + USBPcap, or
`btmon`). Budget for that rather than assuming the descriptor is enough.

---

### 2. `LocalDeviceTransport` in `monkideck-core`

**Goal:** A Rust transport that enumerates, opens and exchanges reports with
local devices — the layer a plugin cannot reach around, as `http.rs` is for the
network.

**Files affected:**

- `core/src/transport/local_device.rs`, `core/src/transport/mod.rs`
- `core/Cargo.toml` (`hidapi`, or `btleplug` if task 1 says GATT)
- `core/tests/local_device.rs`

**Acceptance criteria:**

- [ ] Enumeration returns a stable descriptor per device: vendor id, product id, serial where available, and a transport tag (`usb` / `bluetooth`)
- [ ] Open, write-report and read-report are exposed; the plugin never holds a handle, only an opaque device id
- [ ] A device that disappears mid-operation produces `transport`, not a panic — unplugging is a normal event for this class of hardware
- [ ] Errors map onto the existing five-kind taxonomy with no new kinds; `capability-denied` for a device outside the manifest's grant
- [ ] `core` still has **no Tauri dependency** — verified by `cargo tree`, as in v0 task 2
- [ ] Tests run without hardware; hardware-dependent tests are `#[ignore]`d, as `http_policy.rs` already does

**Risk:** `hidapi` links a C library and adds a build dependency on every
platform. Check it against the existing `cmake`/`aws-lc-rs` constraint before
committing; `nusb` is pure Rust and is the fallback if the build cost is
unacceptable.

---

### 3. The ACL shape for local devices

**Goal:** Decide and enforce what a grant _means_ when the target is not a
host:port.

**Files affected:**

- `core/src/acl.rs`, `core/tests/acl.rs`

**Acceptance criteria:**

- [ ] A manifest grant names devices by vendor and product id, and a request for a device outside it is refused in Rust with `capability-denied`
- [ ] Patterns are validated at grant time, not match time — the same discipline as `HostPattern::parse`, and for the same reason
- [ ] A wildcard that would grant every HID device on the machine is **impossible to express**, mirroring the rule that no HTTP pattern grants everything
- [ ] The decision on serial pinning is recorded: pinning a specific unit is stronger but breaks when the user buys a second light

**Risk:** This is the file the v0 logbook calls "the single most security-sensitive
in the project". A HID grant is broader in kind than an HTTP one — a keyboard is
a HID device, and a plugin allowed to open arbitrary HID devices can read
keystrokes. **The grant must not be expressible as "any HID device."** Treat
this task as the security review of the whole plan.

---

### 4. The capability, in the contract

**Goal:** Turn v0 task 12b's reserved slot into a real capability, additively.

**Files affected:**

- `packages/plugin-api/src/{manifest,context}.ts`, `version.ts`
- `packages/host/src/{manifest-schema,context}.ts`
- `packages/host/src/transport/{tauri-transport,mock-transport}.ts`
- `src-tauri/src/commands.rs`

**Acceptance criteria:**

- [ ] `apiVersion` goes to `0.2`; every capability field stays optional, so `elgato`, `hue` and `fake` load unchanged with no edit
- [ ] `PluginContext` gains the capability, **absent** unless declared — the same rule as `http`/`secrets`/`store`, not a façade
- [ ] The mock transport gains a fake device backend, so a driver is testable with no hardware, exactly as the HTTP fixtures allow today
- [ ] `command-contract.test.ts` covers the new IPC commands
- [ ] The contract stays zero-runtime-dependency and the boundary tests still pass

---

### 5. Discovery, and what a config schema asks for

**Goal:** A registration flow for a device that is _found_, not _addressed_.

**Files affected:**

- `packages/plugin-api/src/config-schema.ts` (only if a new step kind is needed)
- `packages/ui/src/config-form/`
- `packages/host/src/connections/`

**Acceptance criteria:**

- [ ] Registering a local device requires no typing — enumeration replaces manual address entry
- [ ] The decision is recorded between the two viable shapes: **(a)** the driver enumerates inside `connect` and returns N devices, needing `configSchema: { steps: [] }` and **no contract change**; or **(b)** a new `select` step populated by the host, which is a contract change but lets the user choose among several lights
- [ ] Whichever is chosen, a persisted connection still stores **opaque driver config and no transport-specific field**, so v0 task 12a's records need no migration
- [ ] Two identical Litras are distinguishable in the UI

**Risk:** Option (a) is much cheaper and is the recommended starting point.
Option (b) is the one users will ask for the moment they own two lights. Choosing
(a) now is fine; choosing (a) _and not writing down why_ is how it becomes
permanent by accident.

---

### 6. The Litra driver

**Goal:** A plugin, indistinguishable in shape from `elgato` and `hue`.

**Files affected:**

- `packages/plugins/litra/manifest.json`, `package.json`, `src/`
- `packages/plugins/litra/src/__tests__/` + `fixtures/`

**Acceptance criteria:**

- [ ] Brightness and colour temperature map onto the existing `LightState` with **no change to the device model**
- [ ] The Beam LX's white front and RGB rear are reported per task 1's answer — as one device or as two, with `supports` distinguishing them, and no `pluginId` branch anywhere in the UI
- [ ] The driver declares only the device capability; no `secrets`, because there is no credential
- [ ] Tested against recorded fixtures with no hardware, plus an env-gated hardware test in the shape of `elgato`'s and `hue`'s
- [ ] The existing `packages/plugins/__tests__/no-ambient-io.test.ts` covers it automatically, because it discovers plugin directories rather than listing them

**Risk:** The rear RGB bar is less well understood than the white channel in every
community implementation. It may need to ship in a later pass; the front light
alone is still a useful product.

---

### 7. Hot-plug and lifecycle

**Goal:** A device that is unplugged, powered off, or wanders out of Bluetooth
range behaves honestly.

**Files affected:**

- `packages/host/src/coordinator/`
- `core/src/transport/local_device.rs`

**Acceptance criteria:**

- [ ] Disappearance surfaces as `offline`, via the same path a Key Light on a dead network takes — no new device status
- [ ] Reappearance reconnects without user action, and without re-registering
- [ ] A Bluetooth device that is paired-but-out-of-range is distinguishable from one that was never paired
- [ ] The connection record from v0 task 12a survives all of the above unchanged

**Risk:** v0's model discovers devices at `connect`/`listDevices` and polls state.
There is no "a new device appeared" event. Enumeration-on-a-timer is the obvious
answer and belongs in the host coordinator, never in a plugin.

---

### 8. Cross-platform permissions

**Goal:** The thing that works on Windows also works where the design doc says
MonkiDeck is going.

**Files affected:**

- `docs/` (deployment notes), packaging scripts

**Acceptance criteria:**

- [ ] Linux udev rules are written and documented; a device that is present but unreadable produces a message naming the fix, not a bare permission error
- [ ] macOS entitlements are identified for whichever stack task 1 lands on, and the Bluetooth case is checked separately — it may need a usage-description string and a user prompt
- [ ] A permission failure is `capability-denied` or `transport`, deliberately, and is written down either way

---

## Not in this plan

- **Stream Deck-class button hardware, button bindings, image-push rendering.** Design doc phase 3. This plan takes the transport, not the surface.
- **Tray, global hotkeys, autostart, actions.** Design doc phase 1 — independent of everything here; see the sequencing question in the Overview.
- **Automation rules and event-source plugins.** Phase 2, unchanged.
- **Non-Logitech local devices.** The capability is general; a second driver is evidence for the abstraction, and the design doc's own trigger for revisiting the device model is device #3.

---

## What v0 must leave in place for this

Recorded so the two plans do not drift:

| v0 task | What v1 depends on                                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 12a     | Connection records store **opaque driver config**, no `host`/`ip` field — a Bluetooth connection must fit with no migration                                                                |
| 12b     | The `bluetooth` slot is **reserved and refused** (done 2026-08-30). The **name** is reserved; the shape is left to task 1 here, and the contract is still `0.1` — task 4 takes it to `0.2` |
| 3       | `contributes` is a map, so a new contribution kind stays additive                                                                                                                          |
| 6, 7    | The ACL and token model that task 3 above extends rather than replaces                                                                                                                     |
| 14      | The coordinator owns polling — enumeration-on-a-timer goes there, not in a plugin                                                                                                          |
