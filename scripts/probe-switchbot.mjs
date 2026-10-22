/**
 * Look for a SwitchBot hub on the LAN, and find out what it will admit to.
 *
 * Usage:
 *   node scripts/probe-switchbot.mjs              mDNS sweep + TCP probe of the /24
 *   node scripts/probe-switchbot.mjs --mdns-only  skip the TCP probe
 *
 * # Why this looks nothing like probe-hue.mjs
 *
 * A Hue bridge answers `GET /api/config` and tells you its bridge id. A
 * SwitchBot hub answers nothing: SwitchBot ships **no local API** — control is
 * the cloud REST API at `api.switch-bot.com`, plus BLE for direct device
 * contact, plus Matter on the Hub 2. There is no `GET /status` to write a
 * fixture from.
 *
 * So this probe cannot confirm a hub the way `probe-hue.mjs` confirms a bridge.
 * What it can do is answer the three questions that actually matter before a
 * driver is designed:
 *
 * 1. **Is a hub on this network at all**, by any local signal? A Matter-enabled
 *    Hub 2 advertises `_matter._tcp`; an uncommissioned one advertises
 *    `_matterc._udp`. Both are mDNS, which is the only thing SwitchBot hubs
 *    reliably emit on the LAN.
 * 2. **Does it serve anything on TCP?** Documented answer: no. Worth checking
 *    rather than believing, because "no local API" and "no open port" are
 *    different claims and only the second is testable from here.
 * 3. **What service types exist on this network at all?** Enumerated rather than
 *    guessed, so a SwitchBot-specific service nobody has documented would show
 *    up as an unfamiliar name rather than be missed.
 *
 * # No dependency, deliberately
 *
 * mDNS is a DNS message on a multicast socket, and this is ~150 lines of
 * encoder and parser. A `bonjour`/`mdns` package would be a dependency added to
 * the repo for a script that runs by hand — and `mdns` is a **reserved and
 * unimplemented capability** in v0 precisely because a half-working discovery
 * path is worse than none. Discovery belonging in a probe rather than in a
 * plugin is the point, not an inconvenience.
 *
 * # ⚠ The output identifies hardware. Do not put it in a file.
 *
 * Instance names, hostnames and IP addresses on a home network are personal
 * data, and this repository is public. Read the output, act on it, and let it
 * scroll away. Nothing here writes to disk, and nothing here should learn to.
 */

import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";

const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
const LISTEN_MS = 6000;

/** Service types worth asking about by name, beyond the full enumeration. */
const SERVICES = [
  // Matter, which is the one a Hub 2 or a Matter-enabled Hub Mini emits.
  "_matter._tcp.local",
  "_matterc._udp.local",
  // Asked for on the off-chance. SwitchBot documents neither; a hit here would
  // be a genuine finding rather than a confirmation.
  "_switchbot._tcp.local",
  "_switchbot._udp.local",
  // HomeKit. A hub bridging to HomeKit would show up here.
  "_hap._tcp.local",
];

/** Ports a hub might plausibly listen on, if the documentation is incomplete. */
const PORTS = [80, 443, 8080, 8081, 8443, 5683, 9123];

/* -------------------------------------------------------------------------- */
/* DNS wire format                                                            */
/* -------------------------------------------------------------------------- */

const TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 };
const TYPE_NAME = Object.fromEntries(
  Object.entries(TYPE).map(([name, value]) => [value, name]),
);

function encodeName(name) {
  const parts = name.split(".").filter(Boolean);
  const bytes = [];
  for (const part of parts) {
    const label = Buffer.from(part, "utf8");
    if (label.length > 63) throw new Error(`label too long: ${part}`);
    bytes.push(label.length, ...label);
  }
  bytes.push(0);
  return Buffer.from(bytes);
}

/**
 * One question, no answers.
 *
 * `qclass` keeps the top bit clear, which is mDNS's QM ("answer by multicast")
 * rather than QU. Multicast answers mean every responder on the segment is
 * heard, including ones replying to somebody else's question — which is the
 * point of listening rather than asking politely.
 */
function query(name, qtype = TYPE.PTR, unicastResponse = false) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // id: 0, as mDNS requires
  header.writeUInt16BE(0, 2); // flags: standard query
  header.writeUInt16BE(1, 4); // qdcount
  const question = encodeName(name);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(unicastResponse ? 0x8001 : 1, 2);
  return Buffer.concat([header, question, tail]);
}

/** Read a name, following compression pointers. Returns `[name, nextOffset]`. */
function readName(buffer, offset) {
  const parts = [];
  let cursor = offset;
  let after = null;
  let guard = 0;

  for (;;) {
    if (guard++ > 128) throw new Error("compression loop");
    if (cursor >= buffer.length) break;
    const length = buffer[cursor];
    if (length === 0) {
      cursor += 1;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      const pointer = ((length & 0x3f) << 8) | buffer[cursor + 1];
      if (after === null) after = cursor + 2;
      cursor = pointer;
      continue;
    }
    parts.push(buffer.toString("utf8", cursor + 1, cursor + 1 + length));
    cursor += 1 + length;
  }
  return [parts.join("."), after ?? cursor];
}

function readRecords(buffer, offset, count) {
  const records = [];
  let cursor = offset;
  for (let index = 0; index < count; index += 1) {
    const [name, next] = readName(buffer, cursor);
    if (next + 10 > buffer.length) break;
    const type = buffer.readUInt16BE(next);
    const dataLength = buffer.readUInt16BE(next + 8);
    const dataStart = next + 10;
    const dataEnd = dataStart + dataLength;
    if (dataEnd > buffer.length) break;

    let data;
    switch (type) {
      case TYPE.PTR:
        [data] = readName(buffer, dataStart);
        break;
      case TYPE.SRV: {
        const [target] = readName(buffer, dataStart + 6);
        data = { port: buffer.readUInt16BE(dataStart + 4), target };
        break;
      }
      case TYPE.TXT: {
        const strings = [];
        let txt = dataStart;
        while (txt < dataEnd) {
          const size = buffer[txt];
          strings.push(buffer.toString("utf8", txt + 1, txt + 1 + size));
          txt += 1 + size;
        }
        data = strings;
        break;
      }
      case TYPE.A:
        data = Array.from(buffer.subarray(dataStart, dataEnd)).join(".");
        break;
      default:
        data = null;
    }

    records.push({ name, type, data });
    cursor = dataEnd;
  }
  return { records, cursor };
}

function parse(buffer) {
  if (buffer.length < 12) return [];
  const counts = {
    questions: buffer.readUInt16BE(4),
    answers: buffer.readUInt16BE(6),
    authority: buffer.readUInt16BE(8),
    additional: buffer.readUInt16BE(10),
  };

  let cursor = 12;
  for (let index = 0; index < counts.questions; index += 1) {
    const [, next] = readName(buffer, cursor);
    cursor = next + 4;
  }

  const all = [];
  for (const count of [counts.answers, counts.authority, counts.additional]) {
    const { records, cursor: next } = readRecords(buffer, cursor, count);
    all.push(...records);
    cursor = next;
  }
  return all;
}

/* -------------------------------------------------------------------------- */
/* mDNS sweep                                                                 */
/* -------------------------------------------------------------------------- */

function localIPv4() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
}

async function sweepMdns() {
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  const found = { services: new Set(), instances: new Map(), hosts: new Map() };

  const record = (records) => {
    for (const entry of records) {
      if (entry.type === TYPE.PTR && entry.name === "_services._dns-sd._udp.local") {
        found.services.add(entry.data);
        continue;
      }
      if (entry.type === TYPE.PTR) {
        const list = found.instances.get(entry.name) ?? new Set();
        list.add(entry.data);
        found.instances.set(entry.name, list);
        continue;
      }
      if (entry.type === TYPE.SRV || entry.type === TYPE.TXT || entry.type === TYPE.A) {
        const host = found.hosts.get(entry.name) ?? {};
        host[TYPE_NAME[entry.type]] = entry.data;
        found.hosts.set(entry.name, host);
      }
    }
  };

  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(MDNS_PORT, () => {
      for (const address of localIPv4()) {
        try {
          socket.addMembership(MDNS_ADDRESS, address);
        } catch {
          // Another responder already holds the group on this interface, which
          // is normal on a machine running Bonjour. Queries still go out.
        }
      }
      resolve();
    });
  });

  socket.on("message", (message, from) => {
    try {
      const records = parse(message);
      record(records);
      for (const entry of records) {
        if (entry.type === TYPE.A) continue;
        if (entry.type === TYPE.SRV) {
          const host = found.hosts.get(entry.name) ?? {};
          host.from = from.address;
          found.hosts.set(entry.name, host);
        }
      }
    } catch {
      // A malformed packet from something else on the network is not this
      // script's problem, and must not end the sweep.
    }
  });

  const ask = (name, type = TYPE.PTR) =>
    socket.send(query(name, type), MDNS_PORT, MDNS_ADDRESS);

  // Enumerate everything, then ask about the specific types. Both, because the
  // enumeration is what catches a service nobody thought to name.
  ask("_services._dns-sd._udp.local");
  for (const service of SERVICES) ask(service);

  await new Promise((resolve) => setTimeout(resolve, LISTEN_MS / 2));
  // A second round: some responders answer only the second query, and a device
  // that woke up late is indistinguishable from one that is not there.
  for (const service of [...SERVICES, ...found.services]) ask(service);
  for (const instances of found.instances.values()) {
    for (const instance of instances) {
      ask(instance, TYPE.SRV);
      ask(instance, TYPE.TXT);
    }
  }

  await new Promise((resolve) => setTimeout(resolve, LISTEN_MS / 2));
  socket.close();
  return found;
}

/* -------------------------------------------------------------------------- */
/* TCP probe                                                                  */
/* -------------------------------------------------------------------------- */

function tryPort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function sweepPorts(addresses) {
  const open = [];
  const batch = 64;
  const jobs = addresses.flatMap((host) => PORTS.map((port) => ({ host, port })));
  for (let index = 0; index < jobs.length; index += batch) {
    const slice = jobs.slice(index, index + batch);
    const results = await Promise.all(
      slice.map(async ({ host, port }) => ({
        host,
        port,
        open: await tryPort(host, port),
      })),
    );
    open.push(...results.filter((result) => result.open));
  }
  return open;
}

/* -------------------------------------------------------------------------- */

function subnetOf(address) {
  const parts = address.split(".");
  return Array.from({ length: 254 }, (_, index) => `${parts.slice(0, 3).join(".")}.${index + 1}`);
}

const mdnsOnly = process.argv.includes("--mdns-only");

console.log("mDNS sweep, %dms…\n", LISTEN_MS);
const found = await sweepMdns();

console.log("service types advertised on this network:");
for (const service of [...found.services].sort()) {
  const instances = found.instances.get(service);
  console.log(`  ${service}${instances ? ` (${instances.size})` : ""}`);
}
if (found.services.size === 0) {
  console.log("  (none — mDNS may be blocked by the router, or by a firewall here)");
}

console.log("\ninstances:");
for (const [service, instances] of [...found.instances].sort()) {
  for (const instance of instances) {
    const host = found.hosts.get(instance) ?? {};
    const where = host.SRV ? `${host.SRV.target}:${host.SRV.port}` : (host.from ?? "?");
    console.log(`  ${service}\n    ${instance}  ->  ${where}`);
    if (host.TXT?.length) console.log(`      TXT ${host.TXT.join(" | ")}`);
  }
}

const matter = [...found.instances]
  .filter(([service]) => service.startsWith("_matter"))
  .flatMap(([, instances]) => [...instances]);
console.log(
  `\nMatter instances: ${matter.length === 0 ? "none" : matter.length} — a Matter-enabled SwitchBot hub would appear here`,
);

if (!mdnsOnly) {
  const addresses = localIPv4().flatMap(subnetOf);
  console.log(`\nTCP probe of ${String(addresses.length)} addresses on ${PORTS.join(", ")}…`);
  const open = await sweepPorts(addresses);
  if (open.length === 0) {
    console.log("  nothing open");
  } else {
    for (const { host, port } of open) console.log(`  ${host}:${port}`);
  }
  console.log(
    "\nA SwitchBot hub is expected to appear NOWHERE in that list: SwitchBot",
    "\nships no local API. Anything found here is another device.",
  );
}
