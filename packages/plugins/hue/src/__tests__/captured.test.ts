/**
 * The driver against fixtures captured from a real bridge.
 *
 * The fixtures beside `captured/` were written from documentation and shaped
 * to cover variants — a colour bulb, a short-range white, a plug. This file
 * asks the question they cannot: does the driver read what a real bridge
 * actually sent? The files come from `scripts/record-fixtures.ts`, scrubbed and
 * trimmed to one light per distinct shape, with the firmware recorded in
 * `captured/capture.json`.
 *
 * Assertions compare the driver's output with the **resource it was given**
 * rather than with constants, so a re-capture from a different home replaces
 * the files without editing this. The one synthesised thing is the
 * single-light body served per light for `readState`: it is that light's entry
 * from the captured list, wrapped the way `light.json` shows a bridge wraps it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { MockHttpFixture } from "@monkideck/host";

import {
  APPLICATION_KEY,
  BRIDGE_ID,
  BRIDGE_IP,
  BRIDGE_URL,
  CONFIG_URL,
  DEVICE_URL,
  LIGHT_URL,
  PAIRING_URL,
  harness,
} from "./harness.js";

const CAPTURED = join(import.meta.dirname, "fixtures", "captured");
const captured = (file: string): string => readFileSync(join(CAPTURED, file), "utf8");

type Capture = {
  device: { modelid: string; swversion: string };
  files: Record<string, { status: number }>;
};
type Light = {
  id: string;
  dimming?: unknown;
  color?: unknown;
  color_temperature?: {
    mirek: number | null;
    mirek_valid: boolean;
    mirek_schema: { mirek_minimum: number; mirek_maximum: number };
  };
};

const CAPTURE = JSON.parse(captured("capture.json")) as Capture;
const LIGHTS = (JSON.parse(captured("lights.json")) as { data: Light[] }).data;
const SINGLE = JSON.parse(captured("light.json")) as {
  errors: unknown[];
  data: Light[];
};

/** The four reads a paired connect makes, plus one single-light read per light. */
function pairedFixtures(): MockHttpFixture[] {
  return [
    { method: "GET", url: CONFIG_URL, body: captured("bridge-config.json") },
    { method: "GET", url: BRIDGE_URL, body: captured("bridge.json") },
    { method: "GET", url: LIGHT_URL, body: captured("lights.json") },
    { method: "GET", url: DEVICE_URL, body: captured("devices.json") },
    ...LIGHTS.map((light) => ({
      method: "GET" as const,
      url: `${LIGHT_URL}/${light.id}`,
      body: JSON.stringify({ errors: [], data: [light] }),
    })),
  ];
}

async function paired(extra: readonly MockHttpFixture[] = []) {
  const context = harness({
    http: [...extra, ...pairedFixtures()],
    applicationKey: APPLICATION_KEY,
    pairedBridgeId: BRIDGE_ID,
  });
  const outcome = await context.driver.connect({ ip: BRIDGE_IP });
  if (!outcome.ok) throw new Error(`connect failed: ${outcome.error.message}`);
  if (outcome.value.status !== "connected") throw new Error("expected connected");
  return { ...context, devices: outcome.value.devices };
}

describe(`captured from a ${CAPTURE.device.modelid}, swversion ${CAPTURE.device.swversion}`, () => {
  it("was captured with every authenticated request succeeding", () => {
    // A capture of an error page would make the tests below vacuous. The one
    // deliberate failure is the bad-key probe.
    for (const [file, meta] of Object.entries(CAPTURE.files)) {
      expect(meta.status, file).toBe(file.startsWith("auth-denied") ? 403 : 200);
    }
    expect(LIGHTS.length).toBeGreaterThan(0);
  });

  it("covers a light in colour mode, with mirek null", () => {
    // The shape `light-colour-mode.json` was written to describe, confirmed:
    // a colour bulb showing a colour reports `mirek_valid: false` and a null
    // `mirek`. If a re-capture loses this case, the readState test below stops
    // exercising the colour branch — so it is asserted, not hoped for.
    const colourMode = LIGHTS.filter(
      (light) =>
        light.color !== undefined && light.color_temperature?.mirek_valid === false,
    );
    expect(colourMode.length).toBeGreaterThan(0);
    for (const light of colourMode) expect(light.color_temperature?.mirek).toBeNull();
  });

  it("connects, with the bridge id verified at both endpoints", async () => {
    const { mock } = await paired();
    expect(mock.unmatched).toEqual([]);
  });

  it("derives supports from each resource, not from a product table", async () => {
    const { devices } = await paired();
    expect(devices.map((device) => device.key).sort()).toEqual(
      LIGHTS.map((light) => light.id).sort(),
    );

    for (const light of LIGHTS) {
      const device = devices.find((candidate) => candidate.key === light.id);
      expect(device?.supports.brightness, light.id).toBe(light.dimming !== undefined);
      expect(device?.supports.color, light.id).toBe(light.color !== undefined);

      const schema = light.color_temperature?.mirek_schema;
      if (schema === undefined) {
        expect(device?.supports.ct, light.id).toBeUndefined();
      } else {
        // Reciprocal: the smallest mirek is the largest Kelvin.
        expect(device?.supports.ct?.maxK).toBe(
          Math.round(1_000_000 / schema.mirek_minimum),
        );
        expect(device?.supports.ct?.minK).toBe(
          Math.round(1_000_000 / schema.mirek_maximum),
        );
      }
    }
  });

  it("reads every captured light into a state within the contract", async () => {
    const { driver } = await paired();

    for (const light of LIGHTS) {
      const state = await driver.readState({ connectionId: BRIDGE_ID, key: light.id });
      expect(state.ok, light.id).toBe(true);
      if (!state.ok) continue;
      expect(state.value.brightness).toBeGreaterThanOrEqual(0);
      expect(state.value.brightness).toBeLessThanOrEqual(1);

      // `mirek_valid` is the mode discriminator. A colour bulb in colour mode
      // must read as a colour, or the picker shows a temperature it is not at.
      if (light.color_temperature?.mirek_valid === true) {
        expect(state.value.color?.mode, light.id).toBe("ct");
      } else if (light.color !== undefined) {
        expect(state.value.color?.mode, light.id).toBe("hsv");
      }
    }
  });

  it("applies a state and reads back the bridge's own answer", async () => {
    const [target] = SINGLE.data;
    if (target === undefined) throw new Error("light.json holds no light");
    const { driver, mock } = await paired([
      {
        method: "PUT",
        url: `${LIGHT_URL}/${target.id}`,
        body: captured("put-accepted.json"),
      },
      { method: "GET", url: `${LIGHT_URL}/${target.id}`, body: captured("light.json") },
    ]);

    const applied = await driver.applyState(
      { connectionId: BRIDGE_ID, key: target.id },
      { on: true },
    );
    expect(applied.ok).toBe(true);
    expect(mock.unmatched).toEqual([]);
  });

  it("goes pending on the real unpressed reply, then connects on the real success", async () => {
    // Both replies captured from the same pairing: the first poll before the
    // press, the poll that won after it.
    const { driver } = harness({
      http: [
        {
          method: "POST",
          url: PAIRING_URL,
          body: captured("pairing-link-button.json"),
        },
        { method: "POST", url: PAIRING_URL, body: captured("pairing-success.json") },
        ...pairedFixtures(),
      ],
    });

    const first = await driver.connect({ ip: BRIDGE_IP });
    expect(first.ok && first.value.status).toBe("pending");

    const second = await driver.connect({ ip: BRIDGE_IP });
    expect(second.ok && second.value.status).toBe("connected");
  });

  it("reads the bridge's real 403 page as auth", async () => {
    const { driver } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: captured("bridge-config.json") },
        {
          method: "GET",
          url: BRIDGE_URL,
          status: 403,
          headers: { "content-type": "text/html" },
          body: captured("auth-denied.html"),
        },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });

    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("auth");
  });
});
