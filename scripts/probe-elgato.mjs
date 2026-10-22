/**
 * Find Elgato lights on the LAN and dump what they actually say.
 *
 * The Elgato fixtures in `packages/plugins/elgato/src/__tests__/fixtures/` were
 * written from documentation, not captured from hardware — see the README there.
 * This is the tool for replacing them, and for answering the prior question of
 * whether the documented shapes are right at all.
 *
 * Usage:
 *   node scripts/probe-elgato.mjs                 scan every local /24
 *   node scripts/probe-elgato.mjs 192.168.0.42    probe one address
 *
 * What the scan does: one `GET /elgato/accessory-info` per address on port 9123,
 * with a short timeout. That endpoint is unauthenticated and read-only by design
 * — it is how Elgato's own software identifies a light — and nothing here writes
 * to a device. Discovery proper is mDNS (`_elg._tcp`), which is a reserved and
 * unimplemented capability in v0, so a sweep is what is left.
 *
 * Deliberately plain Node with no workspace imports: this answers "what does the
 * hardware say", which has to be established before asking "does our driver read
 * it correctly". The second question is `hardware.test.ts`.
 */

import { networkInterfaces } from "node:os";

const PORT = 9123;
const SCAN_TIMEOUT_MS = 600;
const PROBE_TIMEOUT_MS = 4000;
const BATCH = 32;

/** Every local IPv4 /24 this machine is on, as a `192.168.0.` style prefix. */
function localPrefixes() {
  const prefixes = new Set();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== "IPv4" || address.internal) continue;
      // /24 only. A wider mask would mean thousands of probes, and a LAN light
      // lives on the machine's own subnet in every case worth handling here.
      if (address.netmask !== "255.255.255.0") continue;
      prefixes.add(address.address.split(".").slice(0, 3).join(".") + ".");
    }
  }
  return [...prefixes];
}

async function getJson(url, timeoutMs) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/json" },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${String(response.status)}: ${text.slice(0, 120)}`);
  return JSON.parse(text);
}

async function looksLikeElgato(ip) {
  try {
    const info = await getJson(`http://${ip}:${String(PORT)}/elgato/accessory-info`, SCAN_TIMEOUT_MS);
    return typeof info === "object" && info !== null ? { ip, info } : null;
  } catch {
    return null;
  }
}

async function scan(prefix) {
  const found = [];
  const hosts = Array.from({ length: 254 }, (_unused, index) => `${prefix}${String(index + 1)}`);
  for (let start = 0; start < hosts.length; start += BATCH) {
    const results = await Promise.all(hosts.slice(start, start + BATCH).map(looksLikeElgato));
    found.push(...results.filter(Boolean));
    process.stdout.write(".");
  }
  process.stdout.write("\n");
  return found;
}

/** Everything the driver reads, printed raw so it can be diffed against a fixture. */
async function probe(ip) {
  console.log(`\n${"=".repeat(70)}\n${ip}\n${"=".repeat(70)}`);
  for (const path of ["/elgato/accessory-info", "/elgato/lights"]) {
    try {
      const body = await getJson(`http://${ip}:${String(PORT)}${path}`, PROBE_TIMEOUT_MS);
      console.log(`\n--- GET ${path}\n${JSON.stringify(body, null, 2)}`);
    } catch (cause) {
      console.log(`\n--- GET ${path}\n!! ${String(cause)}`);
    }
  }
}

const [, , explicit] = process.argv;

if (explicit) {
  await probe(explicit);
} else {
  const prefixes = localPrefixes();
  if (prefixes.length === 0) {
    console.log("no local /24 interface found — pass an address explicitly");
    process.exit(1);
  }
  console.log(`scanning ${prefixes.map((p) => `${p}0/24`).join(", ")} for port ${String(PORT)}`);
  const found = [];
  for (const prefix of prefixes) found.push(...(await scan(prefix)));

  if (found.length === 0) {
    console.log("\nno Elgato lights answered on port 9123.");
    console.log("If one is powered on, check it is on this subnet and not on a guest VLAN.");
    process.exit(2);
  }

  console.log(`\nfound ${String(found.length)}:`);
  for (const { ip, info } of found) {
    console.log(`  ${ip}  ${String(info.productName ?? "?")}  "${String(info.displayName ?? "?")}"`);
  }
  for (const { ip } of found) await probe(ip);
}
