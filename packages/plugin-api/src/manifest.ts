/**
 * The plugin manifest: what a plugin *is*, and what it is allowed to do.
 *
 * The manifest is data, not code. That is the point — the host can read it,
 * validate it, and decide what to grant before any plugin code runs. Once
 * plugins load at runtime, this is the only thing available to make that
 * decision with.
 *
 * # Validation lives in the host
 *
 * These types describe the shape; they cannot enforce it. A manifest read from
 * disk is untrusted input, and `as PluginManifest` is a lie the compiler will
 * happily accept. `packages/host` validates with a real schema validator
 * (zod) before trusting anything. That validator belongs there and not here
 * precisely because this package must stay dependency-free.
 */

import type { JsonValue } from "./json.js";

/** Reverse-DNS-ish plugin identity, e.g. `"hue"`, `"elgato"`. Stable forever. */
export type PluginId = string;

/** Identity of one driver contributed by a plugin. Unique within the plugin. */
export type DriverId = string;

/**
 * TLS policy for a host pattern.
 *
 * `accept-invalid-cert` exists for exactly one reason: the Philips Hue bridge
 * serves its local API over HTTPS with a self-signed certificate, so strict
 * verification cannot succeed. It is declared **per host pattern**, never
 * globally, so relaxing it for the bridge does not relax it for anything else.
 *
 * Accepting an invalid certificate is only safe because the Hue driver also
 * records the bridge ID at pairing and verifies it on every reconnect. Without
 * that check this setting reduces to "trust any server on the LAN". The two
 * must always ship together.
 */
export type TlsPolicy = "strict" | "accept-invalid-cert";

/**
 * One entry in a plugin's HTTP allowlist.
 *
 * The pattern is matched by the Rust transport, which is the only component in
 * a position to enforce it — a check performed in the webview would be advice,
 * not a control. Pattern syntax is owned by `monkideck-core` (plan task 6) so
 * that the matcher and its tests live together; glob-style `*` segments are
 * the intent.
 */
export type HttpHostRule = {
  /** Host or host:port pattern, e.g. `"192.168.*.*:9123"`. */
  readonly pattern: string;
  /** Defaults to `"strict"` when omitted. */
  readonly tls?: TlsPolicy;
};

/**
 * What a plugin is permitted to do. Absent means denied — there is no implicit
 * grant, and a capability the manifest does not mention is unavailable even if
 * the host happens to implement it.
 */
export type PluginCapabilities = {
  /** Outbound HTTP, restricted to these host patterns. */
  readonly http?: { readonly hosts: readonly HttpHostRule[] };
  /** Read/write secrets in the OS keychain, namespaced to this plugin. */
  readonly secrets?: boolean;
  /** Read/write namespaced JSON persistence. */
  readonly store?: boolean;
  /**
   * RESERVED AND UNIMPLEMENTED IN v0.
   *
   * mDNS discovery is deliberately deferred: manual IP entry covers both launch
   * devices, and a half-working discovery path is worse than none. The slot
   * exists so that adding it later is additive rather than a manifest schema
   * change. The host rejects a manifest that declares it, rather than silently
   * granting nothing — a capability that appears to work but does not is the
   * failure mode this exists to avoid.
   */
  readonly mdns?: { readonly serviceTypes: readonly string[] };
  /**
   * RESERVED AND UNIMPLEMENTED IN v0 — the **name** is reserved, the shape is
   * deliberately not.
   *
   * v0 supports network APIs only. A Bluetooth device — the Logitech Litra
   * family is the motivating case — pairs to *this computer* rather than
   * serving an address, so it needs a transport in `monkideck-core`, not just a
   * slot here. That work is `docs/plans/2026-08-29-monkideck-v1-plan.md`.
   *
   * `JsonValue` rather than a shape, because the shape depends on an answer
   * nobody has yet: whether these devices speak Bluetooth Classic HID, BLE
   * GATT, or USB HID with Bluetooth doing something else. A HID grant names a
   * vendor and product id; a GATT grant names service UUIDs. Guessing between
   * them writes a decision into the contract that has not been made — where a
   * reader would fairly take it as settled — and it buys nothing, because a
   * slot that is *always refused* can be given any shape later. No manifest
   * declaring it can load, so there is no plugin for a shape change to break.
   *
   * What the reservation does buy is the refusal message. Without it,
   * `bluetooth` is an unrecognised key and the author is told they made a typo.
   *
   * One constraint is already settled and outlives the choice of transport:
   * whatever shape lands must make **"every device on this machine"
   * inexpressible**. A keyboard is a HID device, so a plugin that can open
   * arbitrary ones can read keystrokes.
   *
   * `JsonValue` and not `unknown`: a manifest is data that crosses the IPC
   * boundary, and `contract.test.ts` asserts the whole type survives JSON.
   * `unknown` admits a `Map`, so it fails that assertion — which it did, on the
   * first compile after this field was added. Deferring a shape is allowed;
   * leaving the boundary rule is not.
   */
  readonly bluetooth?: JsonValue;
};

/**
 * What a plugin contributes to the host.
 *
 * A **map keyed by contribution kind**, not an array of drivers. This is the
 * single most important shape decision in the manifest: plan phase 2 adds
 * automation rules, which need a second kind of plugin (event sources — mic
 * state, foreground window, time of day). With a map, that is
 * `contributes.eventSources`, an additive change no existing plugin notices.
 * With an array of drivers it would be a breaking schema change.
 */
export type PluginContributions = {
  readonly drivers?: readonly DriverId[];
};

export type PluginManifest = {
  readonly id: PluginId;
  /** `MAJOR.MINOR` of the contract this plugin was written against. */
  readonly apiVersion: string;
  /** Shown in the UI. */
  readonly displayName: string;
  readonly description?: string;
  readonly contributes: PluginContributions;
  readonly capabilities: PluginCapabilities;
};
