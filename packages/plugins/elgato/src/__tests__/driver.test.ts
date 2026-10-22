/**
 * The Elgato driver, end to end, against recorded fixtures.
 *
 * No network and no hardware. The transport is `createMockTransport` from the
 * host, so the driver runs against the **real** `createPluginContext` — the same
 * key validation, capability scoping and boundary walk it will get in production
 * — with only the IPC hop faked.
 *
 * The manifest is parsed with the host's own `parseManifest` rather than
 * hand-written here, so these tests also prove the shipped manifest is valid and
 * that its declared capabilities are the ones the driver actually uses.
 *
 * Addresses are `192.0.2.x` (RFC 5737 TEST-NET-1). Private LAN addresses are
 * blocked by the secret scanner inside a `fixtures/` path, correctly — see the
 * README there.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import {
  createMockTransport,
  parseManifest,
  type MockHttpFixture,
  type MockTransport,
} from "@monkideck/host";
import type { DriverPlugin, PluginManifest } from "@monkideck/plugin-api";

import { DRIVER_ID, activate } from "../index.js";

const IP = "192.0.2.10";
const INFO_URL = `http://${IP}:9123/elgato/accessory-info`;
const LIGHTS_URL = `http://${IP}:9123/elgato/lights`;

const FIXTURES = join(import.meta.dirname, "fixtures");
const fixture = (name: string): string =>
  readFileSync(join(FIXTURES, `${name}.json`), "utf8");

/* -------------------------------------------------------------------------- */
/* Manifest                                                                   */
/* -------------------------------------------------------------------------- */

const MANIFEST: PluginManifest = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "manifest.json"), "utf8"),
  );
  const parsed = parseManifest(raw);
  if (!parsed.ok) throw new Error(`elgato/manifest.json is invalid: ${parsed.reason}`);
  return parsed.manifest;
})();

describe("the shipped manifest", () => {
  it("is valid according to the host's own schema", () => {
    expect(MANIFEST.id).toBe("elgato");
    expect(MANIFEST.contributes.drivers).toEqual([DRIVER_ID]);
  });

  it("declares http and nothing else", () => {
    // The asymmetry with Hue — which needs a keychain entry — is the whole point
    // of declaring capabilities per plugin. A Key Light needs no credential, so
    // asking for `secrets` would be asking for something to misuse.
    expect(Object.keys(MANIFEST.capabilities).sort()).toEqual(["http"]);
    expect(MANIFEST.capabilities.http?.hosts).toEqual([{ pattern: "*.*.*.*:9123" }]);
  });

  it("pins the allowlist to the light's own port", () => {
    // `monkideck-core` treats a pattern without a port as the scheme's default
    // port only, so `:9123` here means this plugin's grant cannot reach SSH or a
    // router admin page on the same host.
    const [rule] = MANIFEST.capabilities.http?.hosts ?? [];
    expect(rule?.pattern.endsWith(":9123")).toBe(true);
    expect(rule?.tls).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

function driverWith(http: readonly MockHttpFixture[]): {
  driver: DriverPlugin;
  mock: MockTransport;
} {
  const mock = createMockTransport({ http });
  const exports = activate(mock.context(MANIFEST));
  if (exports instanceof Promise) throw new Error("activate must be synchronous here");
  const driver = exports.drivers?.[DRIVER_ID];
  if (!driver) throw new Error(`activate did not contribute ${DRIVER_ID}`);
  return { driver, mock };
}

/** The common case: a Key Light Air answering both endpoints. */
const KEY_LIGHT_FIXTURES: readonly MockHttpFixture[] = [
  { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
  { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
];

async function connectedKeyLight() {
  const { driver, mock } = driverWith(KEY_LIGHT_FIXTURES);
  const outcome = await driver.connect({ ip: IP });
  if (!outcome.ok) throw new Error(`connect failed: ${outcome.error.message}`);
  return { driver, mock, outcome: outcome.value };
}

/* -------------------------------------------------------------------------- */
/* connect                                                                    */
/* -------------------------------------------------------------------------- */

describe("connect", () => {
  it("reads accessory-info and lights, and reports the device", async () => {
    const { mock, outcome } = await connectedKeyLight();

    expect(outcome.status).toBe("connected");
    if (outcome.status !== "connected") return;
    expect(outcome.connectionId).toBe(IP);
    expect(outcome.devices).toHaveLength(1);
    expect(outcome.devices[0]?.key).toBe("0");
    // The accessory's own display name, not the product name.
    expect(outcome.devices[0]?.name).toBe("Desk Key Light");
    expect(outcome.devices[0]?.model).toBe("Key Light Air");
    expect(mock.unmatched).toEqual([]);
  });

  it("ignores the accessory-info fields it does not use", async () => {
    // The fixture carries `hardwareRevision`, `macAddress` and `wifi-info`
    // because a real Key Light Air sends them and documentation did not mention
    // them. Keeping them here means "the driver reads four fields and ignores
    // the rest" stays a tested property rather than an assumption — which is how
    // it survives the next firmware that adds a fifth.
    const raw: unknown = JSON.parse(fixture("key-light-air.accessory-info"));
    expect(Object.keys(raw as object)).toEqual(
      expect.arrayContaining(["hardwareRevision", "macAddress", "wifi-info"]),
    );

    const { outcome } = await connectedKeyLight();
    if (outcome.status !== "connected") throw new Error("expected connected");
    expect(outcome.devices[0]?.name).toBe("Desk Key Light");
  });

  it("derives supports from the variant: no colour on a Key Light", async () => {
    const { outcome } = await connectedKeyLight();
    if (outcome.status !== "connected") throw new Error("expected connected");

    expect(outcome.devices[0]?.supports).toEqual({
      brightness: true,
      color: false,
      ct: { minK: 2907, maxK: 6993 },
    });
  });

  it("reports colour for a Light Strip", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("light-strip.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("light-strip.lights") },
    ]);
    const outcome = await driver.connect({ ip: IP });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.status !== "connected") return;
    expect(outcome.value.devices[0]?.supports.color).toBe(true);
    expect(outcome.value.devices[0]?.model).toBe("Light Strip");
  });

  it("falls back to brightness and colour temperature for an unknown product", async () => {
    // The plan's instruction for a product this driver has never heard of. The
    // light payload still reports `temperature`, so that much is known.
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("unknown-product.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
    ]);
    const outcome = await driver.connect({ ip: IP });

    if (!outcome.ok || outcome.value.status !== "connected") {
      throw new Error("expected connected");
    }
    expect(outcome.value.devices[0]?.supports).toEqual({
      brightness: true,
      color: false,
      ct: { minK: 2907, maxK: 6993 },
    });
    // Falls back to the product name it does not recognise, rather than to a
    // wrong guess.
    expect(outcome.value.devices[0]?.model).toBe("Elgato Studio Panel 2");
  });

  it("numbers the lights when a device reports more than one", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("two-light.lights") },
    ]);
    const outcome = await driver.connect({ ip: IP });

    if (!outcome.ok || outcome.value.status !== "connected") {
      throw new Error("expected connected");
    }
    expect(outcome.value.devices.map((device) => device.key)).toEqual(["0", "1"]);
    expect(outcome.value.devices.map((device) => device.name)).toEqual([
      "Desk Key Light 1",
      "Desk Key Light 2",
    ]);
  });

  it("is safe to call twice with the same config", async () => {
    // Required by the contract, because the host calls `connect` repeatedly
    // during an `awaitAction` step. It must replace, not accumulate.
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
    ]);
    const first = await driver.connect({ ip: IP });
    const second = await driver.connect({ ip: IP });

    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
  });

  it("refuses a config that is not an IPv4 address", async () => {
    const { driver, mock } = driverWith([]);

    for (const ip of ["keylight.local", "", "999.1.1.1", "192.0.2", undefined, 42]) {
      const outcome = await driver.connect({ ip: ip as never });
      expect(outcome.ok, `${JSON.stringify(ip)} should be refused`).toBe(false);
      // `contract`: the host renders the schema and applies its pattern, so a
      // value that fails it never should have reached the driver.
      if (!outcome.ok) expect(outcome.error.kind).toBe("contract");
    }
    // Nothing was even attempted.
    expect(mock.requests).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Failures                                                                   */
/* -------------------------------------------------------------------------- */

describe("a device that is not there", () => {
  it("surfaces the transport error rather than throwing", async () => {
    const { driver } = driverWith([
      {
        method: "GET",
        url: INFO_URL,
        error: { kind: "transport", message: "connection refused", retryable: true },
      },
    ]);

    const outcome = await driver.connect({ ip: IP });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      // Passed straight through: the host already said what happened, and
      // re-wrapping would lose the kind the coordinator backs off on.
      expect(outcome.error.kind).toBe("transport");
      expect(outcome.error.retryable).toBe(true);
    }
  });

  it("never rejects — every path returns a Result", async () => {
    const { driver } = driverWith([]);
    // No fixtures at all, so every request is an unrecorded-request error. The
    // contract says a driver returns `Result`; a rejected promise here would be
    // reported as the driver's own contract violation.
    await expect(driver.connect({ ip: IP })).resolves.toMatchObject({ ok: false });
    await expect(driver.listDevices(IP)).resolves.toMatchObject({ ok: false });
    await expect(
      driver.readState({ connectionId: IP, key: "0" }),
    ).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      driver.applyState({ connectionId: IP, key: "0" }, { on: true }),
    ).resolves.toMatchObject({ ok: false });
    await expect(driver.disconnect(IP)).resolves.toMatchObject({ ok: true });
  });
});

describe("a device that answers badly", () => {
  it("reports a non-2xx status as a device error, carrying the status", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, status: 503, body: "busy" },
    ]);
    const outcome = await driver.connect({ ip: IP });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe("device");
      expect(outcome.error.status).toBe(503);
    }
  });

  it("reports an unparseable body as a device error, not a contract one", async () => {
    // `contract` blames a plugin. The plugin is not at fault here.
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: "<html>not json</html>" },
    ]);
    const outcome = await driver.connect({ ip: IP });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe("device");
      expect(outcome.error.message).toContain("not JSON");
    }
  });

  it("reports a lights response with no lights array", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: '{"numberOfLights":1}' },
    ]);
    const outcome = await driver.connect({ ip: IP });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.message).toContain("no lights array");
  });
});

describe("using a connection that was never opened", () => {
  it("is a contract error, and reaches no network", async () => {
    const { driver, mock } = driverWith([]);

    const outcome = await driver.readState({ connectionId: IP, key: "0" });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe("contract");
      expect(outcome.error.message).toContain("connect() was not called");
    }
    expect(mock.requests).toEqual([]);
  });

  it("tolerates disconnecting one, as the contract requires", async () => {
    const { driver } = driverWith([]);
    await expect(driver.disconnect("never-opened")).resolves.toEqual({
      ok: true,
      value: undefined,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* readState                                                                  */
/* -------------------------------------------------------------------------- */

describe("readState", () => {
  it("normalises the device's units into the contract's", async () => {
    const { driver } = await connectedKeyLight();
    const state = await driver.readState({ connectionId: IP, key: "0" });

    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.value.on).toBe(true);
    // brightness 34 of 100
    expect(state.value.brightness).toBeCloseTo(0.34, 10);
    // mired 213 → 1e6/213 → 4695 K
    expect(state.value.color).toEqual({ mode: "ct", kelvin: 4695 });
  });

  it("reports a light index the device does not have", async () => {
    const { driver } = await connectedKeyLight();
    const state = await driver.readState({ connectionId: IP, key: "7" });

    expect(state.ok).toBe(false);
    if (!state.ok) {
      expect(state.error.kind).toBe("device");
      expect(state.error.message).toContain("out of range");
    }
  });

  it("reads hue and saturation from a Light Strip", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("light-strip.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("light-strip.lights") },
    ]);
    await driver.connect({ ip: IP });
    const state = await driver.readState({ connectionId: IP, key: "0" });

    expect(state.ok).toBe(true);
    if (!state.ok) return;
    // V mirrors brightness: the device has one brightness channel, and HSV's V
    // is that channel.
    expect(state.value.color).toEqual({ mode: "hsv", h: 120, s: 1, v: 0.5 });
    expect(state.value.brightness).toBe(0.5);
  });
});

/* -------------------------------------------------------------------------- */
/* applyState                                                                 */
/* -------------------------------------------------------------------------- */

describe("applyState", () => {
  /** Fixtures for a connect, a read-before-write, and the PUT. */
  function applyFixtures(putBody: string): readonly MockHttpFixture[] {
    return [
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
      { method: "PUT", url: LIGHTS_URL, body: putBody },
    ];
  }

  it("sends the whole light, with the patch merged onto what the device reported", async () => {
    const { driver, mock } = driverWith(
      applyFixtures(
        '{"numberOfLights":1,"lights":[{"on":1,"brightness":80,"temperature":213}]}',
      ),
    );
    await driver.connect({ ip: IP });

    const applied = await driver.applyState(
      { connectionId: IP, key: "0" },
      { brightness: 0.8 },
    );

    expect(applied.ok).toBe(true);
    const put = mock.requests.find((entry) => entry.request.method === "PUT");
    // Read–modify–write: `temperature` and `on` survive even though the patch
    // named neither. A partial PUT might have reset them, and no hardware was
    // available to establish that it would not.
    expect(JSON.parse(put?.request.body ?? "null")).toEqual({
      numberOfLights: 1,
      lights: [{ on: 1, brightness: 80, temperature: 213 }],
    });
  });

  it("returns the device's own answer, not an echo of the patch", async () => {
    // The device clamped 100% down to 90. The host reconciles against what
    // actually happened, which is why applyState returns state rather than void.
    const { driver } = driverWith(
      applyFixtures(
        '{"numberOfLights":1,"lights":[{"on":1,"brightness":90,"temperature":213}]}',
      ),
    );
    await driver.connect({ ip: IP });

    const applied = await driver.applyState(
      { connectionId: IP, key: "0" },
      { brightness: 1 },
    );

    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.value.brightness).toBe(0.9);
  });

  it("converts Kelvin to mired, clamped to what the hardware accepts", async () => {
    const { driver, mock } = driverWith(
      applyFixtures(
        '{"numberOfLights":1,"lights":[{"on":1,"brightness":34,"temperature":143}]}',
      ),
    );
    await driver.connect({ ip: IP });

    await driver.applyState(
      { connectionId: IP, key: "0" },
      { color: { mode: "ct", kelvin: 9000 } },
    );

    const put = mock.requests.find((entry) => entry.request.method === "PUT");
    const sent = JSON.parse(put?.request.body ?? "null") as {
      lights: [{ temperature: number }];
    };
    // 9000 K is 111 mired, below the hardware's 143 floor.
    expect(sent.lights[0].temperature).toBe(143);
  });

  it("turns a light off", async () => {
    const { driver, mock } = driverWith(
      applyFixtures(
        '{"numberOfLights":1,"lights":[{"on":0,"brightness":34,"temperature":213}]}',
      ),
    );
    await driver.connect({ ip: IP });

    const applied = await driver.applyState(
      { connectionId: IP, key: "0" },
      { on: false },
    );

    const put = mock.requests.find((entry) => entry.request.method === "PUT");
    const sent = JSON.parse(put?.request.body ?? "null") as {
      lights: [{ on: number }];
    };
    // `0`, not `false`: the device speaks JSON numbers here.
    expect(sent.lights[0].on).toBe(0);
    expect(applied.ok && applied.value.on).toBe(false);
  });

  it("leaves the other lights untouched on a multi-light device", async () => {
    const { driver, mock } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("two-light.lights") },
      { method: "PUT", url: LIGHTS_URL, body: fixture("two-light.lights") },
    ]);
    await driver.connect({ ip: IP });

    await driver.applyState({ connectionId: IP, key: "1" }, { on: true });

    const put = mock.requests.find((entry) => entry.request.method === "PUT");
    const sent = JSON.parse(put?.request.body ?? "null") as {
      lights: readonly { on: number }[];
    };
    expect(sent.lights).toHaveLength(2);
    expect(sent.lights[0]?.on).toBe(1); // untouched
    expect(sent.lights[1]?.on).toBe(1); // the one that was patched
  });

  it("reports a PUT the device refused", async () => {
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
      { method: "PUT", url: LIGHTS_URL, status: 400, body: "nope" },
    ]);
    await driver.connect({ ip: IP });

    const applied = await driver.applyState(
      { connectionId: IP, key: "0" },
      { on: true },
    );

    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.error.kind).toBe("device");
      expect(applied.error.status).toBe(400);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* listDevices                                                                */
/* -------------------------------------------------------------------------- */

describe("listDevices", () => {
  it("re-enumerates without needing a reconnect", async () => {
    const { driver } = await connectedKeyLight();
    const devices = await driver.listDevices(IP);

    expect(devices.ok).toBe(true);
    if (devices.ok) {
      expect(devices.value).toHaveLength(1);
      expect(devices.value[0]?.name).toBe("Desk Key Light");
    }
  });

  it("picks up a device that changed mode since connect", async () => {
    // A Light Strip switched from colour to colour-temperature reports different
    // fields, and `supports` is what the UI draws its controls from. Two
    // fixtures under one key script the change: the first answers `connect`, the
    // second answers `listDevices`.
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("light-strip.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("light-strip.lights") },
      {
        method: "GET",
        url: LIGHTS_URL,
        body: '{"numberOfLights":1,"lights":[{"on":1,"brightness":50,"temperature":250}]}',
      },
    ]);
    const connected = await driver.connect({ ip: IP });
    if (!connected.ok || connected.value.status !== "connected") {
      throw new Error("expected connected");
    }
    expect(connected.value.devices[0]?.supports).toEqual({
      brightness: true,
      color: true,
    });

    const devices = await driver.listDevices(IP);

    expect(devices.ok).toBe(true);
    if (devices.ok) {
      expect(devices.value[0]?.supports).toEqual({
        brightness: true,
        color: false,
        ct: { minK: 2907, maxK: 6993 },
      });
    }
  });

  it("uses the refreshed supports for the next read", async () => {
    // The cached copy must not go stale behind readState, which consults
    // `supports` to decide how to interpret a light.
    const { driver } = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("light-strip.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("light-strip.lights") },
      {
        method: "GET",
        url: LIGHTS_URL,
        body: '{"numberOfLights":1,"lights":[{"on":1,"brightness":50,"temperature":250}]}',
      },
    ]);
    await driver.connect({ ip: IP });
    await driver.listDevices(IP);

    const state = await driver.readState({ connectionId: IP, key: "0" });

    expect(state.ok).toBe(true);
    if (state.ok) expect(state.value.color).toEqual({ mode: "ct", kelvin: 4000 });
  });
});

/* -------------------------------------------------------------------------- */
/* Requests actually made                                                     */
/* -------------------------------------------------------------------------- */

describe("what reaches the network", () => {
  let mock: MockTransport;
  let driver: DriverPlugin;

  beforeEach(async () => {
    const built = driverWith([
      { method: "GET", url: INFO_URL, body: fixture("key-light-air.accessory-info") },
      { method: "GET", url: LIGHTS_URL, body: fixture("key-light-air.lights") },
    ]);
    driver = built.driver;
    mock = built.mock;
    await driver.connect({ ip: IP });
  });

  it("talks only to the light's own address and port", () => {
    expect(mock.requests.length).toBeGreaterThan(0);
    for (const entry of mock.requests) {
      expect(entry.request.url.startsWith(`http://${IP}:9123/`)).toBe(true);
    }
  });

  it("sets a timeout short enough that an absent light does not stall a poll", () => {
    for (const entry of mock.requests) {
      expect(entry.request.timeoutMs).toBe(2000);
    }
  });

  it("makes exactly two requests to connect", () => {
    // accessory-info for the variant, lights for the evidence and the device
    // list. Anything more would be a round-trip nobody asked for.
    expect(mock.requests).toHaveLength(2);
    expect(mock.unmatched).toEqual([]);
  });

  it("uses every fixture it was given", () => {
    expect(mock.unusedFixtures).toEqual([]);
  });
});
