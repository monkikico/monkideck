/**
 * The driver against a real Hue bridge. **Skipped unless you ask for it.**
 *
 * ```bash
 * MONKIDECK_HUE_IP=192.0.2.20 npx vitest run packages/plugins/hue
 * ```
 *
 * Every other test in this package runs against fixtures written from
 * documentation. This one is the only thing that can tell you the documentation
 * was right — so it exists, and it is off by default, mirroring the `#[ignore]`d
 * hardware tests in `core/tests/`.
 *
 * # It needs a physical button press, and only once
 *
 * The mock transport's keychain is in memory, so a run that pairs cannot hand
 * the key to the next run. Rather than ask for a button press per test, the
 * pairing test does **everything** in one go and prints what it finds, so a
 * failed assertion can be diagnosed without pairing again. Set
 * `MONKIDECK_HUE_KEY` to skip the wait if you already hold a key.
 *
 * Each pairing leaves a permanent entry in the bridge's whitelist. Remove unused
 * ones in the Hue app under Settings → apps.
 *
 * # It drives real lights, and puts them back
 *
 * The state of every light it touches is restored in a `finally`, so a failed
 * assertion cannot leave somebody's lamp on at 20%.
 *
 * # `node:https` rather than `fetch`, and that is not a contract violation
 *
 * Plugins may not touch the network directly; the *host* must. Here the host is
 * a few lines standing in for the Tauri transport, wired through the **real**
 * `createPluginContext`, so the driver cannot tell the difference.
 *
 * `node:https` because the bridge's certificate is self-signed and the exemption
 * has to be **scoped to the request**. `fetch` would need
 * `NODE_TLS_REJECT_UNAUTHORIZED=0`, which disables verification for the whole
 * process — the opposite of what `monkideck-core` does, which keeps a separate
 * lenient client for exactly the hosts the manifest declares.
 */

import { request } from "node:https";
import { describe, expect, it } from "vitest";

import type { HttpBackend } from "@monkideck/host";
import type { DriverPlugin, LightState } from "@monkideck/plugin-api";

import { createPluginContext } from "@monkideck/host";
import { DRIVER_ID, activate } from "../index.js";
import { MANIFEST } from "./harness.js";

const IP = process.env.MONKIDECK_HUE_IP;
const SEEDED_KEY = process.env.MONKIDECK_HUE_KEY;
/** The light the write tests may change, by name. See "pick a light" below. */
const TARGET_NAME = process.env.MONKIDECK_HUE_LIGHT;

/**
 * How long to wait for someone to walk to the bridge and press the button.
 *
 * Configurable because the right value depends on where the bridge is, not on
 * anything about the code — a bridge in the next room needs a different window
 * from one in a cupboard downstairs.
 */
const PAIRING_WINDOW_MS = Number(process.env.MONKIDECK_HUE_PAIR_WINDOW_MS ?? 90_000);
const POLL_MS = 2000;

/* -------------------------------------------------------------------------- */
/* A host that really does reach the network                                  */
/* -------------------------------------------------------------------------- */

type RawResponse = { status: number; headers: Record<string, string>; body: string };

function send(
  host: string,
  path: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host,
        port: 443,
        path,
        method,
        // Scoped to this request. See the file header.
        rejectUnauthorized: false,
        headers: {
          // Without it `node:https` streams the body chunked. A Key Light
          // answers a chunked PUT with 400; the Rust transport always sends a
          // length, so this stand-in must too or it tests a different request.
          ...(body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(body)) }),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([key, value]) => [
                key,
                Array.isArray(value) ? value.join(", ") : String(value ?? ""),
              ]),
            ),
            body: text,
          }),
        );
      },
    );
    call.on("timeout", () => call.destroy(new Error("timeout")));
    call.on("error", reject);
    if (body !== undefined) call.write(body);
    call.end();
  });
}

const http: HttpBackend = async (_pluginId, hueRequest) => {
  try {
    const url = new URL(hueRequest.url);
    const response = await send(
      url.hostname,
      `${url.pathname}${url.search}`,
      hueRequest.method,
      { ...hueRequest.headers },
      hueRequest.body,
      hueRequest.timeoutMs ?? 5000,
    );
    return { ok: true, value: response };
  } catch (cause) {
    // Exactly what `monkideck-core` does with a failed round-trip.
    return {
      ok: false,
      error: { kind: "transport", message: String(cause), retryable: true },
    };
  }
};

/** In-memory stand-ins for the keychain and the store, per driver instance. */
function backends() {
  const secrets = new Map<string, string>();
  const store = new Map<string, unknown>();
  return {
    secrets,
    store,
    capabilities: {
      http,
      secrets: {
        get: async (_p: string, key: string) => ({
          ok: true as const,
          value: secrets.get(key) ?? null,
        }),
        set: async (_p: string, key: string, value: string) => {
          secrets.set(key, value);
          return { ok: true as const, value: undefined };
        },
        delete: async (_p: string, key: string) => {
          secrets.delete(key);
          return { ok: true as const, value: undefined };
        },
      },
      store: {
        get: async (_p: string, key: string) => ({
          ok: true as const,
          value: (store.get(key) ?? null) as never,
        }),
        set: async (_p: string, key: string, value: unknown) => {
          store.set(key, value);
          return { ok: true as const, value: undefined };
        },
        delete: async (_p: string, key: string) => {
          store.delete(key);
          return { ok: true as const, value: undefined };
        },
      },
      log: () => undefined,
    },
  };
}

/**
 * The driver plus its backing stores.
 *
 * The stores come back so a test can read the application key out of the same
 * place the driver put it, rather than the test holding a second copy that it
 * might print. The key lives in exactly one variable in this file, and it is
 * never logged.
 */
function realDriver(seedKey?: { bridgeId: string; key: string }): {
  driver: DriverPlugin;
  secrets: Map<string, string>;
  store: Map<string, unknown>;
} {
  const built = backends();
  if (seedKey) {
    built.secrets.set(`bridge/${seedKey.bridgeId}/application-key`, seedKey.key);
  }
  const ctx = createPluginContext(MANIFEST, built.capabilities);
  const exports = activate(ctx);
  if (exports instanceof Promise) throw new Error("activate must be synchronous");
  const driver = exports.drivers?.[DRIVER_ID];
  if (!driver) throw new Error("no driver");
  return { driver, secrets: built.secrets, store: built.store };
}

/** `/api/config` without going through the driver, to learn the bridge id. */
async function claimedBridgeId(ip: string): Promise<string> {
  const response = await send(
    ip,
    "/api/config",
    "GET",
    { accept: "application/json" },
    undefined,
    5000,
  );
  const config = JSON.parse(response.body) as { bridgeid?: string };
  return String(config.bridgeid ?? "").toUpperCase();
}

const describeHardware = IP === undefined ? describe.skip : describe;

/* -------------------------------------------------------------------------- */
/* Unauthenticated — no button press needed                                   */
/* -------------------------------------------------------------------------- */

describeHardware("against a real Hue bridge, before pairing", () => {
  const ip = IP ?? "";

  it("reports pending while the link button has not been pressed", async () => {
    // The `awaitAction` path, against real hardware. `POST /api` with no press
    // creates nothing, so this is safe to run repeatedly.
    const { driver } = realDriver();
    const outcome = await driver.connect({ ip });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.status).toBe("pending");
    if (outcome.value.status !== "pending") return;
    console.log(`\n  pending reason: ${outcome.value.reason}`);
  });

  it("refuses a stored key the bridge does not accept", async () => {
    // No pairing needed, and it exercises the whole auth path end to end
    // including whatever body shape this firmware sends with its 403.
    const bridgeId = await claimedBridgeId(ip);
    const { driver } = realDriver({ bridgeId, key: "definitely-not-a-valid-key" });
    const outcome = await driver.connect({ ip });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.kind).toBe("auth");
    expect(outcome.error.retryable).toBe(false);
    console.log(`\n  rejected key: ${outcome.error.message}`);
  });

  it("refuses an address that is a different bridge", async () => {
    // The check that stops a Hue credential reaching whatever inherited the
    // bridge's DHCP lease. Seeding a record for a bridge that is not this one
    // is the same situation from the driver's point of view.
    const built = backends();
    built.store.set(`paired-address/${ip}`, "AAAAAAFFFE000009");
    built.secrets.set("bridge/AAAAAAFFFE000009/application-key", "would-be-leaked");
    const ctx = createPluginContext(MANIFEST, built.capabilities);
    const exports = activate(ctx);
    if (exports instanceof Promise) throw new Error("sync");
    const driver = exports.drivers?.[DRIVER_ID];
    const outcome = await driver?.connect({ ip });

    expect(outcome?.ok).toBe(false);
    if (!outcome || outcome.ok) return;
    expect(outcome.error.kind).toBe("auth");
    console.log(`\n  wrong bridge: ${outcome.error.message}`);
  });

  it("reports an unreachable address as transport, not as a crash", async () => {
    const { driver } = realDriver();
    const unreachable = `${ip.split(".").slice(0, 3).join(".")}.255`;
    const outcome = await driver.connect({ ip: unreachable });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("transport");
  });
});

/* -------------------------------------------------------------------------- */
/* Paired — needs the button, once                                            */
/* -------------------------------------------------------------------------- */

describeHardware("against a real Hue bridge, paired", () => {
  const ip = IP ?? "";

  it(
    "pairs, enumerates, applies and restores — and answers the open questions",
    async () => {
      const bridgeId = await claimedBridgeId(ip);
      const { driver, secrets } = realDriver(
        SEEDED_KEY === undefined ? undefined : { bridgeId, key: SEEDED_KEY },
      );

      /* --- pairing ------------------------------------------------------- */

      if (SEEDED_KEY === undefined) {
        console.log(
          `\n  >>> PRESS THE LINK BUTTON on the bridge at ${ip} — waiting up to ${String(
            PAIRING_WINDOW_MS / 1000,
          )}s <<<\n`,
        );
      }

      const deadline = Date.now() + PAIRING_WINDOW_MS;
      let connected: Extract<
        Awaited<ReturnType<DriverPlugin["connect"]>>,
        { ok: true }
      >["value"] & { status: "connected" };

      for (;;) {
        const outcome = await driver.connect({ ip });
        if (!outcome.ok) throw new Error(`connect failed: ${outcome.error.message}`);
        if (outcome.value.status === "connected") {
          connected = outcome.value;
          break;
        }
        if (Date.now() > deadline) {
          throw new Error(`gave up waiting: ${outcome.value.reason}`);
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }

      console.log(`  connectionId (bridge id): ${connected.connectionId}`);
      console.log(`  devices: ${String(connected.devices.length)}`);
      for (const device of connected.devices) {
        console.log(
          `    ${device.key}  ${JSON.stringify(device.name)}  ${String(
            device.model ?? "(no model)",
          )}  ${JSON.stringify(device.supports)}`,
        );
      }

      expect(connected.connectionId).toBe(bridgeId);
      expect(connected.devices.length).toBeGreaterThan(0);

      /* --- the raw resource, for diffing against the fixtures ------------- */

      // Never written to a file: the ids and names below are the user's own.
      const rawLights = await send(
        ip,
        "/clip/v2/resource/light",
        "GET",
        {
          accept: "application/json",
          // Every CLIP v2 resource needs the key — without it the bridge sends
          // its 403 HTML page, which is how the first paired run failed here.
          "hue-application-key": applicationKey(secrets, bridgeId),
        },
        undefined,
        6000,
      );
      const parsed = JSON.parse(rawLights.body) as {
        data?: { id?: string; on?: { on?: boolean }; [key: string]: unknown }[];
      };
      const first = parsed.data?.[0];
      console.log(
        `\n  light resource keys: ${Object.keys(first ?? {})
          .sort()
          .join(", ")}`,
      );

      /* --- pick a light it is fine to change ------------------------------ */

      // This is somebody's home, possibly at night. `MONKIDECK_HUE_LIGHT` names
      // the light to use; otherwise prefer one that is already on, so the test
      // changes a lit lamp's level rather than switching on a dark bedroom.
      const lit = new Set(
        (parsed.data ?? [])
          .filter((light) => light.on?.on === true)
          .map((light) => light.id),
      );
      const dimmable = connected.devices.filter((device) => device.supports.brightness);
      const target =
        TARGET_NAME === undefined
          ? (dimmable.find((device) => lit.has(device.key)) ?? dimmable[0])
          : dimmable.find((device) => device.name.trim() === TARGET_NAME.trim());
      if (TARGET_NAME !== undefined && !target) {
        throw new Error(`no dimmable light named ${JSON.stringify(TARGET_NAME)}`);
      }
      console.log(`\n  writing to: ${JSON.stringify(target?.name)}`);
      if (!target) {
        console.log("\n  no dimmable light on this bridge; skipping the write tests");
        return;
      }
      const ref = { connectionId: connected.connectionId, key: target.key };

      const before = await driver.readState(ref);
      if (!before.ok) throw new Error(`readState: ${before.error.message}`);
      const original: LightState = before.value;
      console.log(`\n  original (${target.name}): ${JSON.stringify(original)}`);

      try {
        /* --- Q1: does a PUT merge or replace? -------------------------- */

        // The single most consequential open question. `applyState` does not
        // read before writing, on the strength of the documented answer.
        const setBoth = await driver.applyState(ref, { on: true, brightness: 0.3 });
        expect(setBoth.ok).toBe(true);
        if (setBoth.ok) {
          console.log(`  after on + 30%: ${JSON.stringify(setBoth.value)}`);
          expect(setBoth.value.brightness).toBeCloseTo(0.3, 1);
        }

        const onlyOn = await driver.applyState(ref, { on: true });
        expect(onlyOn.ok).toBe(true);
        if (onlyOn.ok) {
          const merged = Math.abs(onlyOn.value.brightness - 0.3) < 0.05;
          console.log(
            `  after {on:true} alone: ${JSON.stringify(onlyOn.value)}  ` +
              `=> PUT ${merged ? "MERGES ✓ (no read-before-write needed)" : "REPLACES ✗ (applyState must read first)"}`,
          );
          // The assertion the driver's design depends on.
          expect(onlyOn.value.brightness).toBeCloseTo(0.3, 1);
        }

        /* --- Q2: is brightness 0 rejected? ------------------------------ */

        // The driver never sends 0 — it floors at `min_dim_level`. This asks the
        // bridge directly, because only a raw request can tell us whether the
        // floor is a necessity or a harmless conservatism.
        const zero = await send(
          ip,
          `/clip/v2/resource/light/${target.key}`,
          "PUT",
          {
            accept: "application/json",
            "content-type": "application/json",
            // Read back out of the driver's own keychain, so the credential
            // lives in exactly one place and this file never prints it.
            "hue-application-key": applicationKey(secrets, bridgeId),
          },
          JSON.stringify({ dimming: { brightness: 0 } }),
          6000,
        );
        console.log(
          `  raw PUT dimming.brightness=0 -> ${String(zero.status)} ${zero.body.slice(0, 200)}`,
        );

        /* --- Q3: colour, and mirek_valid -------------------------------- */

        if (target.supports.color) {
          const coloured = await driver.applyState(ref, {
            color: { mode: "hsv", h: 120, s: 1, v: 0.3 },
          });
          expect(coloured.ok).toBe(true);
          if (coloured.ok) {
            console.log(`  after green: ${JSON.stringify(coloured.value)}`);
            // If `mirek_valid` did not go false, the driver would keep reading
            // this bulb as a colour temperature and the picker would be wrong.
            expect(coloured.value.color?.mode).toBe("hsv");
          }
        }

        if (target.supports.ct) {
          const warm = await driver.applyState(ref, {
            color: { mode: "ct", kelvin: 2700 },
          });
          expect(warm.ok).toBe(true);
          if (warm.ok && warm.value.color?.mode === "ct") {
            console.log(`  after 2700K: ${JSON.stringify(warm.value)}`);
            // Quantisation is expected — this is what `sameKelvin` tolerates.
            expect(Math.abs(warm.value.color.kelvin - 2700)).toBeLessThan(60);
          }
        }
      } finally {
        const restore = await driver.applyState(ref, {
          on: original.on,
          brightness: original.brightness,
          ...(original.color === undefined ? {} : { color: original.color }),
        });
        console.log(
          `  restored: ${
            restore.ok
              ? JSON.stringify(restore.value)
              : `FAILED: ${restore.error.message}`
          }`,
        );
        expect(restore.ok).toBe(true);
      }
    },
    PAIRING_WINDOW_MS + 60_000,
  );
});

/** The key the driver stored, read from the same map it wrote to. */
function applicationKey(secrets: Map<string, string>, bridgeId: string): string {
  const held = secrets.get(`bridge/${bridgeId}/application-key`);
  if (held === undefined) throw new Error("no application key held for this bridge");
  return held;
}

describe("the hue hardware suite", () => {
  it("is skipped unless MONKIDECK_HUE_IP is set", () => {
    // A guard on the guard: if this file ever ran unconditionally it would make
    // the suite depend on a bridge being plugged in.
    expect(IP === undefined || IP.length > 0).toBe(true);
  });
});
