/**
 * Find Hue bridges on the LAN and dump what they actually say.
 *
 * The Hue fixtures in `packages/plugins/hue/src/__tests__/fixtures/` were
 * written from documentation, not captured from hardware — see the README
 * there. This is the tool for replacing them, and for answering the prior
 * question of whether the documented shapes are right at all.
 *
 * Usage:
 *   node scripts/probe-hue.mjs                  scan every local /24
 *   node scripts/probe-hue.mjs 192.0.2.20       probe one address
 *   node scripts/probe-hue.mjs <ip> <appkey>    also read the CLIP v2 resources
 *
 * What the scan does: one `GET /api/config` per address on port 443. That
 * endpoint is unauthenticated and read-only by design — it is how every Hue
 * client identifies a bridge — and nothing here writes to a device or pairs
 * with one. Discovery proper is mDNS (`_hue._tcp`) or Signify's cloud endpoint
 * at discovery.meethue.com; mDNS is a reserved and unimplemented capability in
 * v0, and the cloud endpoint tells Signify you are looking, so a LAN sweep is
 * what is left.
 *
 * # The certificate cannot verify, and that is expected
 *
 * A bridge serves its local API with a self-signed certificate, so
 * `rejectUnauthorized` is off — **per request**, not process-wide, so this
 * script cannot silently disable verification for anything else it might grow
 * later. That mirrors what `monkideck-core` does with a scoped lenient client.
 *
 * # ⚠ The output identifies hardware. Do not put it in a file.
 *
 * `/api/config` returns `bridgeid` and `mac` **with no credential**. A Hue
 * bridge ID is the MAC with `FFFE` spliced into the middle, so both are
 * permanent hardware identifiers. Read them on the terminal; if any of this
 * becomes a fixture, scrub it first — the field list is in the fixtures README.
 *
 * Deliberately plain Node with no workspace imports: this answers "what does the
 * hardware say", which has to be established before asking "does our driver read
 * it correctly". The second question is a hardware test alongside the driver.
 */

import { request } from "node:https";
import { networkInterfaces } from "node:os";

const PORT = 443;
const SCAN_TIMEOUT_MS = 1200;
const PROBE_TIMEOUT_MS = 5000;
const BATCH = 24;

/** Every local IPv4 /24 this machine is on, as a `192.168.0.` style prefix. */
function localPrefixes() {
  const prefixes = new Set();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== "IPv4" || address.internal) continue;
      // /24 only. A wider mask would mean thousands of probes, and a LAN bridge
      // lives on the machine's own subnet in every case worth handling here.
      if (address.netmask !== "255.255.255.0") continue;
      prefixes.add(address.address.split(".").slice(0, 3).join(".") + ".");
    }
  }
  return [...prefixes];
}

/**
 * One HTTPS GET, accepting the bridge's self-signed certificate.
 *
 * `node:https` rather than `fetch` because the exemption has to be scoped to
 * this request. `fetch` would need `NODE_TLS_REJECT_UNAUTHORIZED=0`, which
 * turns verification off for the whole process.
 */
function getJson(host, path, timeoutMs, headers = {}) {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host,
        port: PORT,
        path,
        method: "GET",
        rejectUnauthorized: false,
        headers: { accept: "application/json", ...headers },
        timeout: timeoutMs,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
            reject(new Error(`${String(response.statusCode)}: ${body.slice(0, 160)}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (cause) {
            reject(new Error(`unparseable body: ${String(cause)}`));
          }
        });
      },
    );
    call.on("timeout", () => call.destroy(new Error("timeout")));
    call.on("error", reject);
    call.end();
  });
}

async function looksLikeHue(ip) {
  try {
    const config = await getJson(ip, "/api/config", SCAN_TIMEOUT_MS);
    return typeof config === "object" && config !== null && "bridgeid" in config
      ? { ip, config }
      : null;
  } catch {
    return null;
  }
}

async function scan(prefix) {
  const found = [];
  const hosts = Array.from(
    { length: 254 },
    (_unused, index) => `${prefix}${String(index + 1)}`,
  );
  for (let start = 0; start < hosts.length; start += BATCH) {
    const results = await Promise.all(hosts.slice(start, start + BATCH).map(looksLikeHue));
    found.push(...results.filter(Boolean));
    process.stdout.write(".");
  }
  process.stdout.write("\n");
  return found;
}

/** Everything the driver reads, printed raw so it can be diffed against a fixture. */
async function probe(ip, applicationKey) {
  console.log(`\n${"=".repeat(70)}\n${ip}\n${"=".repeat(70)}`);

  const paths = [["/api/config", {}]];
  if (applicationKey) {
    const auth = { "hue-application-key": applicationKey };
    paths.push(
      ["/clip/v2/resource/bridge", auth],
      ["/clip/v2/resource/light", auth],
      ["/clip/v2/resource/device", auth],
    );
  }

  for (const [path, headers] of paths) {
    try {
      const body = await getJson(ip, path, PROBE_TIMEOUT_MS, headers);
      console.log(`\n--- GET ${path}\n${JSON.stringify(body, null, 2)}`);
    } catch (cause) {
      console.log(`\n--- GET ${path}\n!! ${String(cause)}`);
    }
  }

  if (!applicationKey) {
    console.log(
      "\nPass an application key as the second argument to read the CLIP v2 resources.",
    );
  }
}

const [, , explicit, applicationKey] = process.argv;

if (explicit) {
  await probe(explicit, applicationKey);
} else {
  const prefixes = localPrefixes();
  if (prefixes.length === 0) {
    console.log("no local /24 interface found — pass an address explicitly");
    process.exit(1);
  }
  console.log(
    `scanning ${prefixes.map((p) => `${p}0/24`).join(", ")} for a Hue bridge on port ${String(PORT)}`,
  );
  const found = [];
  for (const prefix of prefixes) found.push(...(await scan(prefix)));

  if (found.length === 0) {
    console.log("\nno Hue bridge answered on port 443.");
    console.log("If one is powered on, check it is on this subnet and not on a guest VLAN.");
    console.log("Signify's cloud endpoint https://discovery.meethue.com is the fallback.");
    process.exit(2);
  }

  console.log(`\nfound ${String(found.length)}:`);
  for (const { ip, config } of found) {
    console.log(
      `  ${ip}  ${String(config.modelid ?? "?")}  "${String(config.name ?? "?")}"  swversion ${String(config.swversion ?? "?")}  apiversion ${String(config.apiversion ?? "?")}`,
    );
  }
  for (const { ip } of found) await probe(ip, applicationKey);
}
