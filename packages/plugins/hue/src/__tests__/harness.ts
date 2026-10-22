/**
 * Shared setup for the Hue driver's tests.
 *
 * Not a `.test.ts` file, so vitest does not collect it, and outside the source
 * walk that `no-ambient-io.test.ts` performs.
 *
 * The transport is `createMockTransport` from the host, which means a driver
 * under test runs against the **real** `createPluginContext`: the same key
 * validation, the same capability scoping, the same boundary walk it gets in
 * production, with only the IPC hop into Rust faked.
 *
 * The manifest is parsed with the host's own `parseManifest` rather than
 * hand-written, so every suite that imports this also proves the shipped
 * manifest is valid.
 *
 * Addresses are `192.0.2.x` (RFC 5737 TEST-NET-1). Private LAN addresses are
 * blocked by the secret scanner inside a `fixtures/` path, correctly — see the
 * README there.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createMockTransport,
  parseManifest,
  type MockHttpFixture,
  type MockTransport,
} from "@monkideck/host";
import type {
  DriverPlugin,
  PluginContext,
  PluginManifest,
} from "@monkideck/plugin-api";

import { DRIVER_ID, activate } from "../index.js";

export const BRIDGE_IP = "192.0.2.20";
export const BASE = `https://${BRIDGE_IP}`;

export const CONFIG_URL = `${BASE}/api/config`;
export const PAIRING_URL = `${BASE}/api`;
export const BRIDGE_URL = `${BASE}/clip/v2/resource/bridge`;
export const LIGHT_URL = `${BASE}/clip/v2/resource/light`;
export const DEVICE_URL = `${BASE}/clip/v2/resource/device`;

/** The id every fixture uses. All-zero on purpose — see the fixtures README. */
export const BRIDGE_ID = "0000000000000001";

/** Obviously not a credential, and short enough that the scanner lets it be. */
export const APPLICATION_KEY = "REDACTED-not-a-real-key";

export const FIXTURES = join(import.meta.dirname, "fixtures");

export function fixture(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.json`), "utf8");
}

/** For the fixtures that are not JSON — the bridge's HTML 403 page. */
export function fixtureFile(filename: string): string {
  return readFileSync(join(FIXTURES, filename), "utf8");
}

export const MANIFEST: PluginManifest = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "manifest.json"), "utf8"),
  );
  const parsed = parseManifest(raw);
  if (!parsed.ok) throw new Error(`hue/manifest.json is invalid: ${parsed.reason}`);
  return parsed.manifest;
})();

export type Harness = {
  readonly driver: DriverPlugin;
  readonly ctx: PluginContext;
  readonly mock: MockTransport;
};

export type HarnessOptions = {
  readonly http?: readonly MockHttpFixture[];
  /** Seed the keychain, as a bridge that has already been paired would be. */
  readonly applicationKey?: string;
  /** Seed the address→bridge record, as a previous successful connect would. */
  readonly pairedBridgeId?: string;
};

export function harness(options: HarnessOptions = {}): Harness {
  const mock = createMockTransport({ http: options.http ?? [] });
  if (options.applicationKey !== undefined) {
    mock.seedSecret(
      MANIFEST.id,
      `bridge/${options.pairedBridgeId ?? BRIDGE_ID}/application-key`,
      options.applicationKey,
    );
  }
  if (options.pairedBridgeId !== undefined) {
    mock.seedStore(MANIFEST.id, `paired-address/${BRIDGE_IP}`, options.pairedBridgeId);
  }

  const ctx = mock.context(MANIFEST);
  const exports = activate(ctx);
  if (exports instanceof Promise) throw new Error("activate must be synchronous here");
  const driver = exports.drivers?.[DRIVER_ID];
  if (!driver) throw new Error(`activate did not contribute ${DRIVER_ID}`);
  return { driver, ctx, mock };
}

/** The fixtures a bridge that is already paired answers a full connect with. */
export function connectedFixtures(): readonly MockHttpFixture[] {
  return [
    { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
    { method: "GET", url: BRIDGE_URL, body: fixture("bridge") },
    { method: "GET", url: LIGHT_URL, body: fixture("lights") },
    { method: "GET", url: DEVICE_URL, body: fixture("devices") },
  ];
}
