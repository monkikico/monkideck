/**
 * The driver against fixtures captured from real hardware.
 *
 * `driver.test.ts` runs against hand-shaped fixtures, chosen to cover variants
 * this desk does not have. This file asks the other question: does the driver
 * read what a real Key Light actually sent? The files under `captured/` come
 * from `scripts/record-fixtures.ts`, scrubbed, with the firmware they came from
 * recorded in `captured/capture.json` — so when a future firmware breaks this
 * test, the diff says which version the driver was last known to read.
 *
 * Assertions are about self-consistency rather than particular values, so a
 * re-capture from a different light replaces the files without editing this.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createMockTransport, parseManifest } from "@monkideck/host";
import type { DriverPlugin, PluginManifest } from "@monkideck/plugin-api";

import { DRIVER_ID, activate } from "../index.js";

const IP = "192.0.2.10";
const INFO_URL = `http://${IP}:9123/elgato/accessory-info`;
const LIGHTS_URL = `http://${IP}:9123/elgato/lights`;

const CAPTURED = join(import.meta.dirname, "fixtures", "captured");
const captured = (file: string): string => readFileSync(join(CAPTURED, file), "utf8");

type Capture = {
  capturedOn: string;
  device: { productName: string; firmwareVersion: string };
  files: Record<string, { method: string; path: string; status: number }>;
};
const CAPTURE = JSON.parse(captured("capture.json")) as Capture;

const MANIFEST: PluginManifest = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "manifest.json"), "utf8"),
  );
  const parsed = parseManifest(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.manifest;
})();

function driver(): { driver: DriverPlugin; unmatched: () => readonly unknown[] } {
  const mock = createMockTransport({
    http: [
      { method: "GET", url: INFO_URL, body: captured("accessory-info.json") },
      { method: "GET", url: LIGHTS_URL, body: captured("lights.json") },
      { method: "PUT", url: LIGHTS_URL, body: captured("put-lights.json") },
    ],
  });
  const exports = activate(mock.context(MANIFEST));
  if (exports instanceof Promise) throw new Error("activate must be synchronous here");
  const built = exports.drivers?.[DRIVER_ID];
  if (!built) throw new Error("no driver");
  return { driver: built, unmatched: () => mock.unmatched };
}

describe(`captured from a ${CAPTURE.device.productName}, firmware ${CAPTURE.device.firmwareVersion}`, () => {
  it("was captured with every request succeeding", () => {
    // A capture of an error page would make every test below vacuous.
    for (const [file, meta] of Object.entries(CAPTURE.files)) {
      expect(meta.status, file).toBe(200);
    }
  });

  it("connects and reports a device the UI could render", async () => {
    const { driver: real, unmatched } = driver();
    const outcome = await real.connect({ ip: IP });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.status !== "connected") return;
    expect(outcome.value.devices.length).toBeGreaterThan(0);
    for (const device of outcome.value.devices) {
      expect(device.name).toBeTruthy();
      expect(device.supports.brightness).toBe(true);
      expect(device.supports.ct !== undefined || device.supports.color).toBe(true);
    }
    expect(unmatched()).toEqual([]);
  });

  it("reads a state within the contract's ranges", async () => {
    const { driver: real } = driver();
    await real.connect({ ip: IP });
    const state = await real.readState({ connectionId: IP, key: "0" });

    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.value.brightness).toBeGreaterThanOrEqual(0);
    expect(state.value.brightness).toBeLessThanOrEqual(1);
  });

  it("reads the device's own answer to a PUT", async () => {
    // The response body of a real PUT is the full light array, which is what
    // `applyState` returns to the host for reconciliation.
    const { driver: real } = driver();
    await real.connect({ ip: IP });
    const applied = await real.applyState({ connectionId: IP, key: "0" }, { on: true });

    expect(applied.ok).toBe(true);
  });
});
