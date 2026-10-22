/**
 * The driver against a real Key Light. **Skipped unless you ask for it.**
 *
 * ```bash
 * MONKIDECK_ELGATO_IP=192.0.2.10 npx vitest run packages/plugins/elgato
 * ```
 *
 * Every other test in this package runs against fixtures written from
 * documentation. This one is the only thing that can tell you the documentation
 * was right — so it exists, and it is off by default, mirroring the `#[ignore]`d
 * hardware tests in `core/tests/`.
 *
 * # It drives a real light, and puts it back
 *
 * This turns the light on, changes its brightness and colour temperature, and
 * then **restores whatever state it found**, in a `finally` so a failed
 * assertion cannot leave someone's light on at the wrong setting. Read that
 * block before adding a case.
 *
 * # It uses `fetch`, and that is not a contract violation
 *
 * Plugins may not touch the network directly; the *host* must. Here the host is
 * a few lines of `fetch` standing in for the Tauri transport, wired through the
 * **real** `createPluginContext`, so the driver cannot tell the difference. The
 * Rust transport and the IPC hop are the only things not exercised — those are
 * `core/tests/http_policy.rs` and the task-13 smoke check respectively.
 */

import { describe, expect, it } from "vitest";

import { createPluginContext, parseManifest } from "@monkideck/host";
import type { HttpBackend } from "@monkideck/host";
import type { DriverPlugin, LightState, PluginManifest } from "@monkideck/plugin-api";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DRIVER_ID, activate } from "../index.js";

const IP = process.env.MONKIDECK_ELGATO_IP;

/** A host that really does reach the network, standing in for the transport. */
const http: HttpBackend = async (_pluginId, request) => {
  try {
    const response = await fetch(request.url, {
      method: request.method,
      // Spread rather than assigned: `headers` is an exact optional, so passing
      // it through directly would offer `undefined` where `HeadersInit` is wanted.
      ...(request.headers === undefined ? {} : { headers: { ...request.headers } }),
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 5000),
    });
    return {
      ok: true,
      value: {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: await response.text(),
      },
    };
  } catch (cause) {
    // Exactly what `monkideck-core` does with a failed round-trip.
    return {
      ok: false,
      error: { kind: "transport", message: String(cause), retryable: true },
    };
  }
};

const MANIFEST: PluginManifest = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "manifest.json"), "utf8"),
  );
  const parsed = parseManifest(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.manifest;
})();

function realDriver(): DriverPlugin {
  const ctx = createPluginContext(MANIFEST, { http, log: () => undefined });
  const exports = activate(ctx);
  if (exports instanceof Promise) throw new Error("activate must be synchronous");
  const driver = exports.drivers?.[DRIVER_ID];
  if (!driver) throw new Error("no driver");
  return driver;
}

const describeHardware = IP === undefined ? describe.skip : describe;

describeHardware("against a real Elgato light", () => {
  const ip = IP ?? "";

  it("connects, and reports a device the UI could render", async () => {
    const driver = realDriver();
    const outcome = await driver.connect({ ip });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.status !== "connected") {
      throw new Error("expected connected");
    }
    expect(outcome.value.connectionId).toBe(ip);
    expect(outcome.value.devices.length).toBeGreaterThan(0);

    const device = outcome.value.devices[0];
    expect(device?.name).toBeTruthy();
    expect(device?.supports.brightness).toBe(true);
    // Whatever the real product is, `supports` must be self-consistent: a
    // colour-temperature range or a colour channel, not neither.
    expect(device?.supports.ct !== undefined || device?.supports.color).toBe(true);

    console.log("\n  connected:", JSON.stringify(outcome.value.devices, null, 2));
  });

  it("reads a state that satisfies the contract", async () => {
    const driver = realDriver();
    await driver.connect({ ip });
    const state = await driver.readState({ connectionId: ip, key: "0" });

    expect(state.ok).toBe(true);
    if (!state.ok) return;

    expect(typeof state.value.on).toBe("boolean");
    expect(state.value.brightness).toBeGreaterThanOrEqual(0);
    expect(state.value.brightness).toBeLessThanOrEqual(1);
    if (state.value.color?.mode === "ct") {
      // The claim the fixtures could not check: that the documented mired range
      // is the one this hardware actually reports within.
      expect(state.value.color.kelvin).toBeGreaterThanOrEqual(2907);
      expect(state.value.color.kelvin).toBeLessThanOrEqual(6993);
    }

    console.log("\n  readState:", JSON.stringify(state.value));
  });

  it("applies on, brightness and colour temperature, then restores", async () => {
    const driver = realDriver();
    const connected = await driver.connect({ ip });
    expect(connected.ok).toBe(true);

    const ref = { connectionId: ip, key: "0" };
    const before = await driver.readState(ref);
    if (!before.ok)
      throw new Error(`could not read the light: ${before.error.message}`);
    const original: LightState = before.value;
    console.log("\n  original:", JSON.stringify(original));

    try {
      // Modest on purpose: this is somebody's desk lamp, not a test rig.
      const on = await driver.applyState(ref, { on: true, brightness: 0.2 });
      expect(on.ok).toBe(true);
      if (on.ok) {
        expect(on.value.on).toBe(true);
        // The device quantises to whole percent; the host compares with a
        // tolerance for exactly this reason.
        expect(on.value.brightness).toBeCloseTo(0.2, 2);
        console.log("  after on+20%:", JSON.stringify(on.value));
      }

      if (original.color?.mode === "ct") {
        const warm = await driver.applyState(ref, {
          color: { mode: "ct", kelvin: 3000 },
        });
        expect(warm.ok).toBe(true);
        if (warm.ok && warm.value.color?.mode === "ct") {
          // Within one mired step of what was asked for — the quantisation the
          // host's `sameKelvin` exists to tolerate.
          expect(Math.abs(warm.value.color.kelvin - 3000)).toBeLessThan(20);
          console.log("  after 3000K:", JSON.stringify(warm.value));
        }
      }

      // A read after a write must agree with what the write reported.
      const confirmed = await driver.readState(ref);
      expect(confirmed.ok).toBe(true);
      if (confirmed.ok) expect(confirmed.value.on).toBe(true);
    } finally {
      // Put it back however the assertions went. A failed test must not leave
      // someone's light on.
      const restore = await driver.applyState(ref, {
        on: original.on,
        brightness: original.brightness,
        ...(original.color === undefined ? {} : { color: original.color }),
      });
      console.log(
        "  restored:",
        restore.ok ? JSON.stringify(restore.value) : `FAILED: ${restore.error.message}`,
      );
      expect(restore.ok).toBe(true);
    }
  });

  it("answers whether a partial PUT merges or replaces", async () => {
    // The open question `applyState`'s read–modify–write exists to sidestep.
    // Asked with raw requests, because the driver never sends a partial body.
    // Brightness is set to a known value, then a body carrying only `on` is
    // sent: if brightness survives, the device merges.
    const url = `http://${ip}:9123/elgato/lights`;
    const put = (body: unknown) =>
      fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    type Wire = { lights: { on: number; brightness: number; temperature: number }[] };
    const read = async (): Promise<Wire> =>
      (await (await fetch(url, { signal: AbortSignal.timeout(5000) })).json()) as Wire;

    const original = await read();
    try {
      const known = { ...original.lights[0], on: 1, brightness: 23 };
      expect((await put({ numberOfLights: 1, lights: [known] })).status).toBe(200);

      const partial = await put({ numberOfLights: 1, lights: [{ on: 1 }] });
      const after = await read();
      const merged = after.lights[0]?.brightness === 23;
      console.log(
        `\n  partial PUT -> ${String(partial.status)}, brightness after: ${String(
          after.lights[0]?.brightness,
        )}  => ${merged ? "MERGES" : "REPLACES or REJECTS"}`,
      );
      // Recorded, not asserted either way: the driver is correct under both
      // answers, and the answer decides only whether it can drop a GET.
      expect(partial.status).toBeLessThan(500);
    } finally {
      const restored = await put({
        numberOfLights: original.lights.length,
        lights: original.lights,
      });
      expect(restored.status).toBe(200);
    }
  });

  it("reports an unreachable address as transport, not as a crash", async () => {
    const driver = realDriver();
    // .255 is the broadcast address for a /24 and answers nothing on 9123.
    const unreachable = `${ip.split(".").slice(0, 3).join(".")}.255`;
    const outcome = await driver.connect({ ip: unreachable });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("transport");
  });
});

describe("the hardware suite", () => {
  it("is skipped unless MONKIDECK_ELGATO_IP is set", () => {
    // A guard on the guard: if this file ever ran unconditionally it would make
    // the suite depend on a device being plugged in.
    expect(IP === undefined || IP.length > 0).toBe(true);
  });
});
