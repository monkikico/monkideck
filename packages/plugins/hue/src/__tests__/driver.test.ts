/**
 * The Hue driver, end to end, against recorded fixtures.
 *
 * No network and no bridge. See `harness.ts` for what is and is not faked — in
 * short, only the IPC hop into Rust.
 *
 * The fixtures describe a bridge with three deliberately different lights: a
 * colour bulb, a white-ambiance bulb with a narrower colour-temperature range,
 * and an on/off plug. One connection, three devices — the structural difference
 * from Elgato that the thin device model was designed around.
 */

import { describe, expect, it } from "vitest";

import type { MockHttpFixture } from "@monkideck/host";

import { DRIVER_ID } from "../index.js";
import {
  APPLICATION_KEY,
  BRIDGE_ID,
  BRIDGE_IP,
  BRIDGE_URL,
  CONFIG_URL,
  DEVICE_URL,
  LIGHT_URL,
  MANIFEST,
  PAIRING_URL,
  connectedFixtures,
  fixture,
  harness,
} from "./harness.js";

const COLOUR_LIGHT = "11111111-2222-3333-4444-555555555551";
const AMBIANCE_LIGHT = "11111111-2222-3333-4444-555555555552";
const PLUG = "11111111-2222-3333-4444-555555555553";

/* -------------------------------------------------------------------------- */
/* Manifest                                                                   */
/* -------------------------------------------------------------------------- */

describe("the shipped manifest", () => {
  it("is valid according to the host's own schema", () => {
    expect(MANIFEST.id).toBe("hue");
    expect(MANIFEST.contributes.drivers).toEqual([DRIVER_ID]);
  });

  it("declares http, secrets and store — and nothing else", () => {
    // The asymmetry with Elgato, which declares `http` alone, is the whole point
    // of per-plugin capabilities: a Key Light needs no credential, a bridge does.
    expect(Object.keys(MANIFEST.capabilities).sort()).toEqual([
      "http",
      "secrets",
      "store",
    ]);
  });

  it("declares the relaxed TLS policy explicitly, scoped to one port", () => {
    // `accept-invalid-cert` is the single most consequential line in this
    // manifest. It must be visible to anyone reading the file, attached to a
    // pattern that cannot reach anything but HTTPS on a LAN address.
    const hosts = MANIFEST.capabilities.http?.hosts ?? [];
    expect(hosts).toEqual([{ pattern: "*.*.*.*:443", tls: "accept-invalid-cert" }]);
  });

  it("asks for an address using the same rule the driver enforces", () => {
    // The schema's `pattern` is what the host compiles and applies in the UI;
    // `isIpv4` is what the driver checks. If they disagree, the user is told
    // their address is fine and then the connection refuses it — or worse, the
    // reverse. `clip-v2.test.ts` proves they cannot diverge; this proves the
    // schema is the thing carrying the rule.
    const { driver } = harness();
    const [step] = driver.configSchema.steps;
    if (step?.kind !== "form") throw new Error("expected a form step first");
    const field = step.fields.find((one) => one.key === "ip");
    expect(field?.kind).toBe("text");
    if (field?.kind !== "text") return;
    expect(field.required).toBe(true);
    expect(field.pattern).toBeDefined();
    expect(field.patternMessage).toBeDefined();

    const compiled = new RegExp(field.pattern ?? "");
    expect(compiled.test("192.0.2.20")).toBe(true);
    expect(compiled.test("bridge.local")).toBe(false);
  });

  it("waits for the link button, on an interval the host can drive", () => {
    // The step that replaces a timer capability. Without it the host has no
    // instruction to poll, and pairing can never complete.
    const step = harness().driver.configSchema.steps[1];
    expect(step?.kind).toBe("awaitAction");
    if (step?.kind !== "awaitAction") return;
    expect(step.instruction).toMatch(/button/i);
    expect(step.pollIntervalMs).toBeGreaterThanOrEqual(1000);
    // Longer than the bridge's own ~30 s link window, so someone has time to
    // walk to it — and bounded, because a pairing flow may not hang.
    expect(step.timeoutMs).toBeGreaterThan(30_000);
    expect(step.timeoutMs).toBeLessThanOrEqual(120_000);
  });

  it("pins the port, so the grant cannot reach anything else on the host", () => {
    // `monkideck-core` treats a pattern with no port as the scheme's default
    // only. Writing `:443` out means this plugin's relaxed TLS grant cannot be
    // pointed at a router admin page on 8443 or anything else.
    const [rule] = MANIFEST.capabilities.http?.hosts ?? [];
    expect(rule?.pattern.endsWith(":443")).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* connect — a bridge that is already paired                                  */
/* -------------------------------------------------------------------------- */

describe("connect, already paired", () => {
  const paired = () =>
    harness({
      http: connectedFixtures(),
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });

  it("returns the bridge id as the connection id", async () => {
    const { driver } = paired();
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.status !== "connected") {
      throw new Error("expected connected");
    }
    // Not the address. A bridge has an identity that survives DHCP, and using it
    // is what makes the identity check load-bearing rather than advisory.
    expect(outcome.value.connectionId).toBe(BRIDGE_ID);
    expect(outcome.value.connectionId).not.toBe(BRIDGE_IP);
  });

  it("yields one device per light behind the bridge", async () => {
    const { driver } = paired();
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    if (!outcome.ok || outcome.value.status !== "connected") throw new Error("no");

    expect(outcome.value.devices.map((device) => device.key)).toEqual([
      COLOUR_LIGHT,
      AMBIANCE_LIGHT,
      PLUG,
    ]);
    expect(outcome.value.devices.map((device) => device.name)).toEqual([
      "Desk lamp",
      "Hallway",
      "Fairy lights",
    ]);
    // Joined in from the separate device resource.
    expect(outcome.value.devices.map((device) => device.model)).toEqual([
      "Hue color lamp",
      "Hue ambiance lamp",
      "Hue smart plug",
    ]);
  });

  it("reports each light's own capabilities", async () => {
    const { driver } = paired();
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    if (!outcome.ok || outcome.value.status !== "connected") throw new Error("no");

    expect(outcome.value.devices[0]?.supports).toEqual({
      brightness: true,
      color: true,
      ct: { minK: 2000, maxK: 6536 },
    });
    expect(outcome.value.devices[1]?.supports).toEqual({
      brightness: true,
      color: false,
      ct: { minK: 2203, maxK: 6536 },
    });
    expect(outcome.value.devices[2]?.supports).toEqual({
      brightness: false,
      color: false,
    });
  });

  it("asks who is there before sending the application key", async () => {
    // The ordering that matters: if DHCP has handed this address to a printer,
    // the connection stops before a Hue credential goes out to it.
    const { driver, mock } = paired();
    await driver.connect({ ip: BRIDGE_IP });

    const first = mock.requests[0];
    expect(first?.request.url).toBe(CONFIG_URL);
    expect(first?.request.headers?.["hue-application-key"]).toBeUndefined();
    // And every later request does carry it.
    for (const recorded of mock.requests.slice(1)) {
      expect(recorded.request.headers?.["hue-application-key"]).toBe(APPLICATION_KEY);
    }
  });

  it("re-pairs nothing and presses no buttons", async () => {
    const { driver, mock } = paired();
    await driver.connect({ ip: BRIDGE_IP });
    expect(mock.requests.some((one) => one.request.method === "POST")).toBe(false);
    expect(mock.unmatched).toEqual([]);
  });

  it("still connects when the device resource is unavailable", async () => {
    // Cosmetic data is best-effort; the lights are not. A bridge that fails this
    // one request must still produce a working connection.
    const { driver } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        { method: "GET", url: BRIDGE_URL, body: fixture("bridge") },
        { method: "GET", url: LIGHT_URL, body: fixture("lights") },
        { method: "GET", url: DEVICE_URL, status: 500, body: "{}" },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    if (!outcome.ok || outcome.value.status !== "connected") throw new Error("no");
    expect(outcome.value.devices).toHaveLength(3);
    expect(outcome.value.devices[0]?.model).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* connect — pairing                                                          */
/* -------------------------------------------------------------------------- */

describe("connect, pairing", () => {
  const waiting = (): readonly MockHttpFixture[] => [
    { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
    { method: "POST", url: PAIRING_URL, body: fixture("pairing-link-button") },
  ];

  it("answers pending while the button has not been pressed", async () => {
    const { driver } = harness({ http: waiting() });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.status).toBe("pending");
    if (outcome.value.status !== "pending") return;
    expect(outcome.value.reason).toMatch(/link button/i);
  });

  it("writes nothing at all while pending", async () => {
    // The contract requires a `pending` result to accumulate no state, because
    // the host is about to call this again in two seconds.
    const { driver, mock } = harness({ http: waiting() });
    await driver.connect({ ip: BRIDGE_IP });
    expect([...mock.secretsData.keys()]).toEqual([]);
    expect([...mock.storeData.keys()]).toEqual([]);
  });

  it("is safe to call repeatedly, as the awaitAction step requires", async () => {
    const { driver, mock } = harness({ http: waiting() });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const outcome = await driver.connect({ ip: BRIDGE_IP });
      expect(outcome.ok && outcome.value.status).toBe("pending");
    }
    expect(mock.secretsData.size).toBe(0);
    expect(mock.unmatched).toEqual([]);
  });

  it("stores the key in the keychain once the button is pressed", async () => {
    const { driver, mock } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        { method: "POST", url: PAIRING_URL, body: fixture("pairing-success") },
        { method: "GET", url: BRIDGE_URL, body: fixture("bridge") },
        { method: "GET", url: LIGHT_URL, body: fixture("lights") },
        { method: "GET", url: DEVICE_URL, body: fixture("devices") },
      ],
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok && outcome.value.status).toBe("connected");

    // The keychain, keyed by bridge id. Never the store.
    expect(mock.secretsData.get(`hue::bridge/${BRIDGE_ID}/application-key`)).toBe(
      APPLICATION_KEY,
    );
    expect(JSON.stringify([...mock.storeData])).not.toContain(APPLICATION_KEY);
    // And the address→bridge binding, recorded only after full verification.
    expect(mock.storeData.get(`hue::paired-address/${BRIDGE_IP}`)).toBe(BRIDGE_ID);
  });

  it("reports a bridge that refuses to pair, rather than polling forever", async () => {
    const { driver } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        { method: "POST", url: PAIRING_URL, body: fixture("pairing-refused") },
      ],
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("device");
  });

  it("fails loudly when the key cannot be kept", async () => {
    // A key the bridge issued and we cannot store means an unusable whitelist
    // entry and another button press after the next restart. Reporting success
    // would leave the user with no idea why.
    const oversized = "a".repeat(2000);
    const { driver, mock } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        {
          method: "POST",
          url: PAIRING_URL,
          body: JSON.stringify([{ success: { username: oversized } }]),
        },
      ],
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    expect(mock.logs.some((line) => line.level === "warn")).toBe(true);
    // Nothing half-written.
    expect([...mock.storeData.keys()]).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* connect — identity                                                         */
/* -------------------------------------------------------------------------- */

describe("connect, bridge identity", () => {
  it("refuses a different bridge at a remembered address", async () => {
    const { driver } = harness({
      http: [{ method: "GET", url: CONFIG_URL, body: fixture("bridge-config") }],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: "AAAAAAFFFE000009",
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // `auth`, not a silent connect and not a device fault.
    expect(outcome.error.kind).toBe("auth");
    expect(outcome.error.message).toContain(BRIDGE_ID);
    expect(outcome.error.message).toContain("AAAAAAFFFE000009");
  });

  it("sends no credential to the device that is not our bridge", async () => {
    // The reason the unauthenticated check runs first. Without it, a printer
    // that inherited the bridge's address would be handed a Hue application key.
    const { driver, mock } = harness({
      http: [{ method: "GET", url: CONFIG_URL, body: fixture("bridge-config") }],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: "AAAAAAFFFE000009",
    });
    await driver.connect({ ip: BRIDGE_IP });

    expect(mock.requests).toHaveLength(1);
    for (const recorded of mock.requests) {
      expect(JSON.stringify(recorded.request)).not.toContain(APPLICATION_KEY);
    }
  });

  it("records nothing when the authenticated check fails", async () => {
    // The address record must mean "this address was verified end to end", not
    // "something claimed this here". Writing it before verification would demote
    // it to the second, and the gate that reads it back would be checking a
    // claim against itself.
    const { driver, mock } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        {
          method: "GET",
          url: BRIDGE_URL,
          body: JSON.stringify({
            errors: [],
            data: [{ bridge_id: "AAAAAAFFFE000009", type: "bridge" }],
          }),
        },
      ],
      applicationKey: APPLICATION_KEY,
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    expect([...mock.storeData.keys()]).toEqual([]);
  });

  it("refuses a bridge whose two endpoints name different ids", async () => {
    const { driver } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        {
          method: "GET",
          url: BRIDGE_URL,
          body: JSON.stringify({
            errors: [],
            data: [{ bridge_id: "AAAAAAFFFE000009", type: "bridge" }],
          }),
        },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("auth");
  });

  it("connects to a bridge it has never seen at this address", async () => {
    // No record is not a mismatch: a first connect legitimately finds nothing.
    const { driver } = harness({
      http: connectedFixtures(),
      applicationKey: APPLICATION_KEY,
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok && outcome.value.status).toBe("connected");
  });

  it.each([["not-an-ip"], [""], ["192.0.2"], ["bridge.local"], [42], [null]])(
    "refuses config.ip %o before making any request",
    async (ip) => {
      const { driver, mock } = harness();
      const outcome = await driver.connect({ ip } as never);
      expect(outcome.ok).toBe(false);
      // `contract`: the host renders the schema and applies its pattern, so a
      // value that fails it never should have arrived.
      if (!outcome.ok) expect(outcome.error.kind).toBe("contract");
      expect(mock.requests).toEqual([]);
    },
  );
});

/* -------------------------------------------------------------------------- */
/* The rest of the lifecycle                                                  */
/* -------------------------------------------------------------------------- */

async function connected() {
  const context = harness({
    http: [
      ...connectedFixtures(),
      {
        method: "GET",
        url: `${LIGHT_URL}/${COLOUR_LIGHT}`,
        body: fixture("light-colour-mode"),
      },
      {
        method: "PUT",
        url: `${LIGHT_URL}/${COLOUR_LIGHT}`,
        body: fixture("put-accepted"),
      },
    ],
    applicationKey: APPLICATION_KEY,
    pairedBridgeId: BRIDGE_ID,
  });
  const outcome = await context.driver.connect({ ip: BRIDGE_IP });
  if (!outcome.ok || outcome.value.status !== "connected") {
    throw new Error("expected connected");
  }
  return context;
}

describe("listDevices", () => {
  it("re-reads the bridge rather than replaying the cache", async () => {
    // A bridge gains and loses bulbs while the connection stays valid, which is
    // exactly why the contract keeps this separate from `connect`.
    const { driver, mock } = await connected();
    const before = mock.requests.length;
    const devices = await driver.listDevices(BRIDGE_ID);
    expect(devices.ok).toBe(true);
    expect(mock.requests.length).toBeGreaterThan(before);
    if (devices.ok) expect(devices.value).toHaveLength(3);
  });

  it("forgets a light that has been removed from the bridge", async () => {
    // The reason the profile cache is replaced wholesale rather than merged: a
    // bulb unpaired in the Hue app must disappear here too, and a merge would
    // keep it forever — offering the user a control that silently does nothing.
    const remaining = JSON.parse(fixture("lights")) as { data: unknown[] };
    remaining.data = remaining.data.slice(0, 2);

    const { driver } = harness({
      http: [
        ...connectedFixtures(),
        { method: "GET", url: LIGHT_URL, body: JSON.stringify(remaining) },
        { method: "GET", url: DEVICE_URL, body: fixture("devices") },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    await driver.connect({ ip: BRIDGE_IP });

    const devices = await driver.listDevices(BRIDGE_ID);
    expect(devices.ok && devices.value).toHaveLength(2);

    // And it is gone from the cache, not merely absent from the list.
    const applied = await driver.applyState(
      { connectionId: BRIDGE_ID, key: PLUG },
      { on: true },
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error.kind).toBe("device");
  });

  it("refuses an unknown connection", async () => {
    const { driver } = await connected();
    const devices = await driver.listDevices("nope");
    expect(devices.ok).toBe(false);
    if (!devices.ok) expect(devices.error.kind).toBe("contract");
  });
});

describe("readState", () => {
  it("reads one light, with the application key", async () => {
    const { driver, mock } = await connected();
    const state = await driver.readState({
      connectionId: BRIDGE_ID,
      key: COLOUR_LIGHT,
    });
    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.value.on).toBe(true);
    expect(state.value.brightness).toBeCloseTo(0.4, 9);
    expect(state.value.color?.mode).toBe("hsv");

    const last = mock.requests.at(-1);
    expect(last?.request.url).toBe(`${LIGHT_URL}/${COLOUR_LIGHT}`);
    expect(last?.request.headers?.["hue-application-key"]).toBe(APPLICATION_KEY);
  });

  it("refreshes the cached capability while it is there", async () => {
    // Polling is the only thing that touches a light regularly, so it is the
    // cheapest place to notice that a bulb has been swapped for a different
    // model at the same id. Without this, `applyState` would keep using the old
    // profile — offering a brightness slider for a light that no longer dims,
    // and sending a `dimming` field the bridge would reject.
    const swapped = {
      errors: [],
      data: [{ id: COLOUR_LIGHT, metadata: { name: "Desk lamp" }, on: { on: true } }],
    };
    const { driver } = harness({
      http: [
        ...connectedFixtures(),
        {
          method: "GET",
          url: `${LIGHT_URL}/${COLOUR_LIGHT}`,
          body: JSON.stringify(swapped),
        },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    await driver.connect({ ip: BRIDGE_IP });

    // Before the read, the driver still believes this light dims.
    const state = await driver.readState({
      connectionId: BRIDGE_ID,
      key: COLOUR_LIGHT,
    });
    expect(state.ok).toBe(true);

    const applied = await driver.applyState(
      { connectionId: BRIDGE_ID, key: COLOUR_LIGHT },
      { brightness: 0.5 },
    );
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error.message).toMatch(/no dimmer/);
  });

  it("reports a light the bridge no longer has", async () => {
    const { driver } = harness({
      http: [
        ...connectedFixtures(),
        {
          method: "GET",
          url: `${LIGHT_URL}/${COLOUR_LIGHT}`,
          body: JSON.stringify({ errors: [], data: [] }),
        },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    await driver.connect({ ip: BRIDGE_IP });
    const state = await driver.readState({
      connectionId: BRIDGE_ID,
      key: COLOUR_LIGHT,
    });
    expect(state.ok).toBe(false);
    // The request completed and the answer was "no such light" — `device`, not
    // `transport`.
    if (!state.ok) expect(state.error.kind).toBe("device");
  });
});

describe("applyState", () => {
  it("puts the translated patch, then reads the result back", async () => {
    const { driver, mock } = await connected();
    const state = await driver.applyState(
      { connectionId: BRIDGE_ID, key: COLOUR_LIGHT },
      { on: true, brightness: 0.4 },
    );
    expect(state.ok).toBe(true);

    const put = mock.requests.find((one) => one.request.method === "PUT");
    expect(JSON.parse(put?.request.body ?? "{}")).toEqual({
      on: { on: true },
      dimming: { brightness: 40 },
    });
    // A CLIP v2 PUT answers with a reference, not with state, so the state has
    // to be read back. Returning an echo of the patch would hide every clamp.
    expect(mock.requests.at(-1)?.request.method).toBe("GET");
    if (state.ok) expect(state.value.brightness).toBeCloseTo(0.4, 9);
  });

  it("does not read before writing", async () => {
    // The contrast with Elgato, whose PUT semantics are undocumented. CLIP v2
    // merges, so the patch goes straight out.
    const { driver, mock } = await connected();
    const before = mock.requests.length;
    await driver.applyState(
      { connectionId: BRIDGE_ID, key: COLOUR_LIGHT },
      { on: false },
    );
    const made = mock.requests.slice(before);
    expect(made.map((one) => one.request.method)).toEqual(["PUT", "GET"]);
  });

  it("sends a colour as xy", async () => {
    const { driver, mock } = await connected();
    await driver.applyState(
      { connectionId: BRIDGE_ID, key: COLOUR_LIGHT },
      { color: { mode: "hsv", h: 120, s: 1, v: 0.5 } },
    );
    const put = mock.requests.find((one) => one.request.method === "PUT");
    const body = JSON.parse(put?.request.body ?? "{}") as {
      color?: { xy?: { x?: number } };
    };
    expect(typeof body.color?.xy?.x).toBe("number");
    expect(put?.request.body).not.toContain("hsv");
  });

  it("refuses a patch the light cannot honour", async () => {
    const { driver } = await connected();
    const state = await driver.applyState(
      { connectionId: BRIDGE_ID, key: PLUG },
      { brightness: 0.5 },
    );
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.error.kind).toBe("device");
  });

  it("refuses a light it never saw", async () => {
    const { driver } = await connected();
    const state = await driver.applyState(
      { connectionId: BRIDGE_ID, key: "not-a-light" },
      { on: true },
    );
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.error.kind).toBe("device");
  });
});

describe("disconnect", () => {
  it("tolerates an id it never had", async () => {
    const { driver } = await connected();
    expect((await driver.disconnect("never-seen")).ok).toBe(true);
  });

  it("forgets the connection without unpairing", async () => {
    // Disconnecting is not unpairing. Deleting the key would mean walking to the
    // bridge and pressing the button again every time a connection closed.
    const { driver, mock } = await connected();
    await driver.disconnect(BRIDGE_ID);

    expect(mock.secretsData.size).toBe(1);
    expect(mock.storeData.size).toBe(1);
    const after = await driver.readState({
      connectionId: BRIDGE_ID,
      key: COLOUR_LIGHT,
    });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error.kind).toBe("contract");
  });
});

/* -------------------------------------------------------------------------- */
/* What must never appear                                                     */
/* -------------------------------------------------------------------------- */

describe("the application key", () => {
  it("never reaches a log line", async () => {
    const { driver, mock } = await connected();
    await driver.readState({ connectionId: BRIDGE_ID, key: COLOUR_LIGHT });
    await driver.applyState(
      { connectionId: BRIDGE_ID, key: COLOUR_LIGHT },
      { on: true },
    );
    await driver.listDevices(BRIDGE_ID);

    expect(mock.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(mock.logs)).not.toContain(APPLICATION_KEY);
  });

  it("never reaches an error message", async () => {
    const { driver } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        { method: "GET", url: BRIDGE_URL, status: 403, body: fixture("auth-denied") },
      ],
      applicationKey: APPLICATION_KEY,
      pairedBridgeId: BRIDGE_ID,
    });
    const outcome = await driver.connect({ ip: BRIDGE_IP });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.message).not.toContain(APPLICATION_KEY);
  });

  it("is not logged alongside a response body either", async () => {
    // No body is logged anywhere in this plugin, so there is no "except the
    // pairing one" to remember. The pairing response is a body that contains it.
    const { driver, mock } = harness({
      http: [
        { method: "GET", url: CONFIG_URL, body: fixture("bridge-config") },
        { method: "POST", url: PAIRING_URL, body: fixture("pairing-success") },
        { method: "GET", url: BRIDGE_URL, body: fixture("bridge") },
        { method: "GET", url: LIGHT_URL, body: fixture("lights") },
        { method: "GET", url: DEVICE_URL, body: fixture("devices") },
      ],
    });
    await driver.connect({ ip: BRIDGE_IP });
    expect(JSON.stringify(mock.logs)).not.toContain(APPLICATION_KEY);
    expect(JSON.stringify(mock.logs)).not.toContain("Desk lamp");
  });
});
