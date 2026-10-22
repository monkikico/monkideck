/**
 * Capture fixtures from real hardware, scrub them, and write them where the
 * driver tests can serve them. Plan task 15.
 *
 * Usage:
 *   node scripts/record-fixtures.ts elgato <ip> [--out <dir>]
 *   node scripts/record-fixtures.ts hue    <ip> [--out <dir>]
 *
 * Default output is `packages/plugins/<plugin>/src/__tests__/fixtures/captured/`.
 * Pass `--out` to stage somewhere else and read the result before it goes near
 * the repo — which is how it should be run the first time on new hardware.
 *
 * # What this is not
 *
 * The curated fixtures beside `captured/` are hand-shaped on purpose: Hue's
 * `lights.json` holds a colour bulb, a short-range white bulb and an on/off plug
 * because a driver that hardcodes one range passes a one-light fixture. A
 * capture is whatever hardware happens to be on this desk. So captures do not
 * replace the curated set; they sit beside it and answer a different question —
 * "does the driver read what a real device actually sends" — in
 * `captured.test.ts`.
 *
 * # Hue needs the link button
 *
 * Without `MONKIDECK_HUE_KEY` this pairs, polling `POST /api` until someone
 * presses the button. **One press authorises one application** — on a BSB003
 * (swversion 2071524040) two processes polling through the same press got one
 * key between them, twice, whichever asked first. So run this on its own, not
 * alongside the Hue hardware test. The key is held in one variable, never printed, never
 * written. Each pairing leaves a whitelist entry named `monkideck#fixtures`;
 * remove it in the Hue app under Settings → apps.
 *
 * # What it writes to devices
 *
 * One PUT per plugin, writing back the state just read — a no-op — so the
 * response shape can be recorded. Nothing else changes.
 *
 * # Scrubbing, and why it fails closed
 *
 * Scrubbing happens in two passes. Known fields are replaced first (the tables
 * in each fixtures README). Then every identifier this run *observed* — the IP,
 * both MAC spellings, the bridge ID, the serial, the SSID, the key, every
 * user-chosen name — is replaced wherever it appears as a substring, because a
 * field nobody documented is exactly where the Key Light's SSID turned up.
 * Finally the output is searched for each of those literals and for anything
 * shaped like a private address or a MAC; **one hit and nothing is written.**
 *
 * Deliberately plain Node with no workspace imports, like the probe scripts:
 * it records what the hardware says, which must not depend on whether the
 * driver reads it correctly.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Raw = { status: number; contentType: string; body: string };
type Captured = {
  file: string;
  method: string;
  path: string;
  status: number;
  body: string;
};

const TIMEOUT_MS = 6000;
const PAIR_POLL_MS = 2000;
const PAIR_WINDOW_MS = Number(process.env.MONKIDECK_HUE_PAIR_WINDOW_MS ?? 120_000);
const DEVICE_TYPE = "monkideck#fixtures";

/* -------------------------------------------------------------------------- */
/* Transport                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One round-trip. The certificate exemption is per request and only for Hue —
 * see `probe-hue.mjs` for why that is not done process-wide.
 */
function send(
  secure: boolean,
  host: string,
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Raw> {
  const request = secure ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host,
        port,
        path,
        method,
        headers: {
          accept: "application/json",
          // Without it `node:http` streams the body chunked, and a Key Light's
          // HTTP server answers a chunked PUT with 400 "Fail to parse JSON
          // data" — found by this script, on firmware 1.0.3. `fetch` and
          // reqwest both send a length for a string body, so the driver never
          // meets it; a hand-rolled client does.
          ...(body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(body)) }),
          ...headers,
        },
        timeout: TIMEOUT_MS,
        ...(secure ? { rejectUnauthorized: false } : {}),
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers["content-type"] ?? ""),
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

function parse(raw: Raw, what: string): Json {
  try {
    return JSON.parse(raw.body) as Json;
  } catch {
    throw new Error(
      `${what}: expected JSON, got ${String(raw.status)} ${raw.contentType}`,
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------------------------------- */
/* Scrubbing                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Everything identifying this run has seen, and what each becomes.
 *
 * Literals are matched case-insensitively, because the bridge ID is upper-case
 * in `/api/config` and lower-case in CLIP v2.
 */
class Scrubber {
  readonly #literals = new Map<string, string>();
  readonly #names = new Map<string, string>();
  readonly #uuids = new Map<string, string>();

  /** An identifier that must not survive, and its stand-in. */
  secret(value: unknown, replacement: string): void {
    if (typeof value !== "string" || value.length < 4) return;
    this.#literals.set(value, replacement);
    // A MAC appears with colons in one payload and without in another.
    if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value)) {
      this.#literals.set(value.replaceAll(":", ""), replacement);
    }
  }

  /** A user-chosen name. The same real name maps to the same stand-in everywhere. */
  name(value: unknown): string {
    if (typeof value !== "string") return "REDACTED";
    let stand = this.#names.get(value);
    if (stand === undefined) {
      stand = `Name ${String(this.#names.size + 1)}`;
      this.#names.set(value, stand);
      this.#literals.set(value, stand);
    }
    return stand;
  }

  /**
   * Hue resource ids are random per bridge, so they tie a capture to one
   * installation. Remapped consistently so `owner.rid` still joins.
   */
  uuid(value: string): string {
    let stand = this.#uuids.get(value);
    if (stand === undefined) {
      const counter = (this.#uuids.size + 1).toString(16).padStart(12, "0");
      stand = `00000000-0000-4000-8000-${counter}`;
      this.#uuids.set(value, stand);
    }
    return stand;
  }

  /** Second pass: every observed literal, wherever it appears. */
  text(input: string): string {
    let output = input.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      (match) => this.uuid(match.toLowerCase()),
    );
    // An EUI-64 is a MAC in disguise, whatever key carries it. The first real
    // CLIP v2 capture had one under `import.origin` — the bridge this one was
    // migrated from — which no README listed and no observed literal covered.
    output = output.replace(new RegExp(EUI64.source, "gi"), "0000000000000002");
    // Longest first, so a name containing another name is replaced whole.
    const ordered = [...this.#literals].sort(([a], [b]) => b.length - a.length);
    for (const [literal, replacement] of ordered) {
      output = output.replace(new RegExp(escape(literal), "gi"), replacement);
    }
    return output;
  }

  /** Every reason this text must not be written. Empty means clean. */
  leaks(text: string): string[] {
    const found: string[] = [];
    for (const literal of this.#literals.keys()) {
      if (text.toLowerCase().includes(literal.toLowerCase())) {
        // Say which kind, never the value: this message goes to a terminal.
        found.push(`an observed identifier (${String(literal.length)} chars) survived`);
      }
    }
    if (/\b(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}/.test(text)) {
      found.push("a private IPv4 address");
    }
    if (/\b([0-9a-f]{2}:){5}[0-9a-f]{2}\b/i.test(text)) found.push("a MAC address");
    if (/"bridge_?id"\s*:\s*"(?!0{10})/i.test(text))
      found.push("a real-looking bridge id");
    if (EUI64.test(text)) found.push("an EUI-64 (a MAC with FFFE spliced in)");
    return found;
  }
}

/** OUI, `FFFE`, NIC: how a 48-bit MAC becomes a 64-bit identifier. */
const EUI64 = /[0-9a-f]{6}fffe[0-9a-f]{6}/i;

function escape(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace the value at each key, wherever in the tree that key occurs. */
function replaceKeys(
  value: Json,
  rules: Record<string, (current: Json) => Json>,
): Json {
  if (Array.isArray(value)) return value.map((item) => replaceKeys(item, rules));
  if (value === null || typeof value !== "object") return value;
  const out: { [key: string]: Json } = {};
  for (const [key, child] of Object.entries(value)) {
    const rule = rules[key];
    out[key] = rule === undefined ? replaceKeys(child, rules) : rule(child);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Elgato                                                                     */
/* -------------------------------------------------------------------------- */

async function recordElgato(
  ip: string,
  scrub: Scrubber,
): Promise<{
  captures: Captured[];
  device: Record<string, Json>;
}> {
  const get = (path: string) => send(false, ip, 9123, "GET", path);
  scrub.secret(ip, "192.0.2.10");

  const infoRaw = await get("/elgato/accessory-info");
  const info = parse(infoRaw, "accessory-info") as Record<string, Json>;
  const wifi = info["wifi-info"] as Record<string, Json> | undefined;
  scrub.secret(info.serialNumber, "REDACTED");
  scrub.secret(info.macAddress, "REDACTED");
  scrub.secret(wifi?.ssid, "REDACTED");

  const rules = {
    serialNumber: () => "REDACTED",
    macAddress: () => "REDACTED",
    ssid: () => "REDACTED",
    displayName: (current: Json) => scrub.name(current),
  };

  const lightsRaw = await get("/elgato/lights");
  const lights = parse(lightsRaw, "lights");

  // The no-op write: the state just read, sent back whole, exactly as the
  // driver's read–modify–write does.
  const putRaw = await send(
    false,
    ip,
    9123,
    "PUT",
    "/elgato/lights",
    { "content-type": "application/json" },
    JSON.stringify(lights),
  );

  return {
    captures: [
      {
        file: "accessory-info.json",
        method: "GET",
        path: "/elgato/accessory-info",
        status: infoRaw.status,
        body: json(replaceKeys(info, rules)),
      },
      {
        file: "lights.json",
        method: "GET",
        path: "/elgato/lights",
        status: lightsRaw.status,
        body: json(lights),
      },
      {
        file: "put-lights.json",
        method: "PUT",
        path: "/elgato/lights",
        status: putRaw.status,
        body: json(parse(putRaw, "PUT lights")),
      },
    ],
    device: {
      productName: info.productName ?? null,
      firmwareVersion: info.firmwareVersion ?? null,
      firmwareBuildNumber: info.firmwareBuildNumber ?? null,
      hardwareBoardType: info.hardwareBoardType ?? null,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Hue                                                                        */
/* -------------------------------------------------------------------------- */

async function recordHue(
  ip: string,
  scrub: Scrubber,
): Promise<{
  captures: Captured[];
  device: Record<string, Json>;
}> {
  const v2 = (method: string, path: string, key: string, body?: string) =>
    send(
      true,
      ip,
      443,
      method,
      path,
      {
        "hue-application-key": key,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body,
    );
  scrub.secret(ip, "192.0.2.20");

  const configRaw = await send(true, ip, 443, "GET", "/api/config");
  const config = parse(configRaw, "/api/config") as Record<string, Json>;
  scrub.secret(config.bridgeid, "0000000000000001");
  scrub.secret(config.mac, "REDACTED");

  const rules = {
    bridgeid: () => "0000000000000001",
    bridge_id: () => "0000000000000001",
    mac: () => "REDACTED",
    username: () => "REDACTED-not-a-real-key",
    clientkey: () => "REDACTED",
    // Another bridge's ID: what this one was migrated from, or replaces.
    origin: () => "0000000000000002",
    replacesbridgeid: (current: Json) => (current === null ? null : "0000000000000002"),
    time_zone: () => ({ time_zone: "Etc/UTC" }),
    name: (current: Json) => scrub.name(current),
  };

  const captures: Captured[] = [
    {
      file: "bridge-config.json",
      method: "GET",
      path: "/api/config",
      status: configRaw.status,
      body: json(replaceKeys(config, rules)),
    },
  ];

  /* --- pairing ----------------------------------------------------------- */

  let key = process.env.MONKIDECK_HUE_KEY;
  if (key === undefined) {
    console.log(
      `\n  >>> PRESS THE LINK BUTTON on the bridge — waiting up to ${String(PAIR_WINDOW_MS / 1000)}s <<<\n`,
    );
    const deadline = Date.now() + PAIR_WINDOW_MS;
    let sawUnpressed = false;
    while (key === undefined) {
      const raw = await send(
        true,
        ip,
        443,
        "POST",
        "/api",
        { "content-type": "application/json" },
        JSON.stringify({ devicetype: DEVICE_TYPE }),
      );
      const reply = parse(raw, "POST /api") as Array<
        Record<string, Record<string, Json>>
      >;
      const success = reply[0]?.success;
      const error = reply[0]?.error;
      if (success !== undefined && typeof success.username === "string") {
        key = success.username;
        scrub.secret(key, "REDACTED-not-a-real-key");
        captures.push({
          file: "pairing-success.json",
          method: "POST",
          path: "/api",
          status: raw.status,
          body: json(replaceKeys(reply as unknown as Json, rules)),
        });
      } else if (error?.type === 101) {
        if (!sawUnpressed) {
          sawUnpressed = true;
          captures.push({
            file: "pairing-link-button.json",
            method: "POST",
            path: "/api",
            status: raw.status,
            body: json(reply as unknown as Json),
          });
        }
        if (Date.now() > deadline)
          throw new Error("gave up waiting for the link button");
        await sleep(PAIR_POLL_MS);
      } else {
        throw new Error(
          `pairing refused: ${JSON.stringify(error ?? reply).slice(0, 200)}`,
        );
      }
    }
    console.log("  paired (key held in memory only)");
  } else {
    scrub.secret(key, "REDACTED-not-a-real-key");
  }

  /* --- the CLIP v2 resources the driver reads ------------------------------ */

  const unscrubbed = new Map<string, Json>();
  for (const [file, path] of [
    ["bridge.json", "/clip/v2/resource/bridge"],
    ["lights.json", "/clip/v2/resource/light"],
    ["devices.json", "/clip/v2/resource/device"],
  ] as const) {
    const raw = await v2("GET", path, key);
    if (raw.status !== 200) throw new Error(`${path} answered ${String(raw.status)}`);
    unscrubbed.set(file, parse(raw, path));
  }

  const trimmed = trimHome(
    unscrubbed.get("bridge.json") as Resources,
    unscrubbed.get("lights.json") as Resources,
    unscrubbed.get("devices.json") as Resources,
  );
  for (const [file, path, body] of [
    ["bridge.json", "/clip/v2/resource/bridge", unscrubbed.get("bridge.json")],
    ["lights.json", "/clip/v2/resource/light", trimmed.lights],
    ["devices.json", "/clip/v2/resource/device", trimmed.devices],
  ] as const) {
    captures.push({
      file,
      method: "GET",
      path,
      status: 200,
      body: json(replaceKeys(body as Json, rules)),
    });
  }

  // One light, read singly — the shape `readState` gets. The real id is needed
  // for the URL, so it comes from the unscrubbed body, which is never written.
  const first = (
    unscrubbed.get("lights.json") as {
      data?: Array<{ id: string; on?: { on: boolean } }>;
    }
  ).data?.[0];
  if (first !== undefined) {
    const one = await v2("GET", `/clip/v2/resource/light/${first.id}`, key);
    captures.push({
      file: "light.json",
      method: "GET",
      path: "/clip/v2/resource/light/<id>",
      status: one.status,
      body: json(replaceKeys(parse(one, "light/<id>"), rules)),
    });

    // The no-op write: its own current on/off, sent back.
    const put = await v2(
      "PUT",
      `/clip/v2/resource/light/${first.id}`,
      key,
      JSON.stringify({ on: { on: first.on?.on ?? true } }),
    );
    captures.push({
      file: "put-accepted.json",
      method: "PUT",
      path: "/clip/v2/resource/light/<id>",
      status: put.status,
      body: json(replaceKeys(parse(put, "PUT light"), rules)),
    });
  }

  // What a bad key gets. Verbatim — it is the bridge's own page, not ours.
  const denied = await v2("GET", "/clip/v2/resource/light", "not-a-valid-key");
  captures.push({
    file: denied.contentType.includes("html") ? "auth-denied.html" : "auth-denied.json",
    method: "GET",
    path: "/clip/v2/resource/light (bad key)",
    status: denied.status,
    body: denied.body,
  });

  return {
    captures,
    device: {
      modelid: config.modelid ?? null,
      swversion: config.swversion ?? null,
      apiversion: config.apiversion ?? null,
      trimmed: trimmed.summary,
    },
  };
}

type Resource = { [key: string]: Json } & { id: string };
type Resources = { errors?: Json; data: Resource[] };

/**
 * One light per distinct shape, and the devices that own them.
 *
 * A whole home's resource list is a map of the home — how many lights, which
 * rooms have spots, where the strips are — and on the bridge this was written
 * against it was 170 KB. What the driver needs to be tested against is every
 * *shape* the bridge sends, not every bulb. A shape is the set of top-level
 * keys plus the capability-bearing details: dimming, the mirek range and the
 * colour gamut. The bodies stay real responses; only `data` is shorter.
 */
function trimHome(
  bridge: Resources,
  lights: Resources,
  devices: Resources,
): { lights: Resources; devices: Resources; summary: string } {
  const shapes = new Set<string>();
  const kept: Resource[] = [];
  for (const light of lights.data) {
    const ct = light.color_temperature as
      { mirek_schema?: Json; mirek_valid?: Json } | undefined;
    const color = light.color as { gamut_type?: Json } | undefined;
    const shape = JSON.stringify([
      Object.keys(light).sort(),
      "dimming" in light,
      ct?.mirek_schema ?? null,
      // Colour mode is a distinct shape: `mirek_valid: false` and `mirek: null`.
      ct?.mirek_valid ?? null,
      color?.gamut_type ?? null,
    ]);
    if (shapes.has(shape)) continue;
    shapes.add(shape);
    kept.push(light);
  }

  const owners = new Set(
    [...kept, ...bridge.data].map(
      (resource) => (resource.owner as { rid: string }).rid,
    ),
  );
  const keptDevices = devices.data.filter((device) => owners.has(device.id));
  return {
    lights: { ...lights, data: kept },
    devices: { ...devices, data: keptDevices },
    summary: `lights ${String(kept.length)} of ${String(lights.data.length)}, devices ${String(
      keptDevices.length,
    )} of ${String(devices.data.length)} — one light per distinct shape`,
  };
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

function json(value: Json): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const [, , plugin, ip, ...rest] = process.argv;
const outFlag = rest.indexOf("--out");

if ((plugin !== "elgato" && plugin !== "hue") || ip === undefined) {
  console.log("usage: node scripts/record-fixtures.ts <elgato|hue> <ip> [--out <dir>]");
  process.exit(1);
}

const out =
  (outFlag >= 0 ? rest[outFlag + 1] : undefined) ??
  join("packages", "plugins", plugin, "src", "__tests__", "fixtures", "captured");

const scrub = new Scrubber();
const recorded =
  plugin === "elgato" ? await recordElgato(ip, scrub) : await recordHue(ip, scrub);

// Second pass over everything, then the check. Nothing touches disk until every
// file has passed.
const files = recorded.captures.map((capture) => ({
  ...capture,
  body: scrub.text(capture.body),
}));
const manifest = json({
  capturedOn: new Date().toISOString().slice(0, 10),
  device: recorded.device,
  files: Object.fromEntries(
    files.map((f) => [f.file, { method: f.method, path: f.path, status: f.status }]),
  ),
  note: "Scrubbed by scripts/record-fixtures.ts. Names are stand-ins, ids are remapped consistently, identifiers are REDACTED or all-zero placeholders.",
} as unknown as Json);

const problems = [
  ...files.map((f) => ({ name: f.file, body: f.body })),
  { name: "capture.json", body: manifest },
].flatMap(({ name, body }) => scrub.leaks(body).map((leak) => `${name}: ${leak}`));

if (problems.length > 0) {
  console.error("\nrefusing to write — scrubbing missed something:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(2);
}

mkdirSync(out, { recursive: true });
for (const file of files) writeFileSync(join(out, file.file), file.body);
writeFileSync(join(out, "capture.json"), manifest);

console.log(`\nwrote ${String(files.length + 1)} files to ${out}`);
for (const file of files)
  console.log(
    `  ${file.file.padEnd(26)} ${file.method} ${file.path} -> ${String(file.status)}`,
  );
