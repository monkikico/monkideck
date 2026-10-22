/**
 * The parsing layer: CLIP v2 envelopes, error bodies, and addressing.
 *
 * Pure functions over untrusted input. Everything here is reachable from a
 * network socket, so the question each test asks is "what does this do with a
 * body that is not what the documentation promised".
 */

import { describe, expect, it } from "vitest";

import {
  IPV4_PATTERN,
  REQUEST_TIMEOUT_MS,
  baseUrl,
  describeErrors,
  isIpv4,
  readBridgeConfig,
  readEnvelope,
  readLights,
  readOneLight,
} from "../clip-v2.js";

/* -------------------------------------------------------------------------- */
/* Addressing                                                                 */
/* -------------------------------------------------------------------------- */

describe("addressing", () => {
  it.each(["192.0.2.20", "0.0.0.0", "255.255.255.255", "10.0.0.1"])(
    "accepts %s",
    (address) => {
      expect(isIpv4(address)).toBe(true);
    },
  );

  it.each([
    "256.0.0.1",
    "192.0.2",
    "192.0.2.20.1",
    "192.0.2.20 ",
    "bridge.local",
    "",
    "::1",
    "192.0.2.-1",
  ])("rejects %o", (address) => {
    expect(isIpv4(address)).toBe(false);
  });

  it("builds an https URL, because the bridge speaks TLS", () => {
    // Plain http would not reach the bridge at all, and the manifest's
    // allowlist pins port 443 for the same reason.
    expect(baseUrl("192.0.2.20")).toBe("https://192.0.2.20");
  });

  it("keeps the schema pattern and the guard in step", () => {
    // `IPV4_PATTERN` is `.source` of the same literal `isIpv4` tests, so the two
    // cannot diverge. This asserts the property rather than the mechanism: if
    // someone writes the pattern out by hand — where a single `\d` is silently
    // dropped by the string parser and the rule stops matching addresses — the
    // two stop agreeing and this fails.
    const compiled = new RegExp(IPV4_PATTERN);
    for (const address of [
      "192.0.2.20",
      "0.0.0.0",
      "255.255.255.255",
      "256.0.0.1",
      "192.0.2",
      "bridge.local",
      "2-4d.2-4d.2-4d.2-4d",
      "",
    ]) {
      expect(compiled.test(address), address).toBe(isIpv4(address));
    }
  });

  it("asks for less time than the host's default", () => {
    // The host defaults to 5 s and caps at 30 s. Longer than the default would
    // hold a poll slot open for a bridge that is not there.
    expect(REQUEST_TIMEOUT_MS).toBeLessThan(5000);
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(1000);
  });
});

/* -------------------------------------------------------------------------- */
/* Error bodies                                                               */
/* -------------------------------------------------------------------------- */

describe("describeErrors", () => {
  it("pulls the bridge's own descriptions out", () => {
    expect(
      describeErrors(
        '{"errors":[{"description":"Requested resource not available."}]}',
      ),
    ).toBe("Requested resource not available.");
  });

  it("joins several", () => {
    expect(
      describeErrors('{"errors":[{"description":"one"},{"description":"two"}]}'),
    ).toBe("one; two");
  });

  it.each([
    ["not JSON", "<html>502 Bad Gateway</html>"],
    ["an empty body", ""],
    ["JSON that is not an object", "[1,2,3]"],
    ["an object with no errors", '{"data":[]}'],
    ["errors that are not objects", '{"errors":["boom"]}'],
    ["errors with no description", '{"errors":[{"type":7}]}'],
    ["an empty description", '{"errors":[{"description":""}]}'],
  ])("returns nothing for %s", (_label, body) => {
    // Never throws: this runs on the failure path, where a second failure would
    // replace a useful status code with a stack trace.
    expect(describeErrors(body)).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Envelopes                                                                  */
/* -------------------------------------------------------------------------- */

describe("readEnvelope", () => {
  it("returns the data array", () => {
    const read = readEnvelope({ errors: [], data: [{ id: "a" }] }, "light");
    expect(read.ok && read.value).toEqual([{ id: "a" }]);
  });

  it("surfaces errors reported alongside a 200", () => {
    // The bridge reports per-resource problems this way, with an HTTP 200. A
    // silent partial success is how a light quietly stops obeying a driver that
    // believes it succeeded.
    const read = readEnvelope(
      {
        errors: [{ description: "device (light) has communication issues" }],
        data: [],
      },
      "light",
    );
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error.kind).toBe("device");
    expect(read.error.message).toContain("communication issues");
  });

  it("surfaces them even when data is present", () => {
    // A partial response is the case that would otherwise look like success.
    const read = readEnvelope(
      { errors: [{ description: "partial" }], data: [{ id: "a" }] },
      "light",
    );
    expect(read.ok).toBe(false);
  });

  it.each([
    ["not an object", "hello"],
    ["null", null],
    ["an array", [{ id: "a" }]],
    ["missing data", { errors: [] }],
    ["data that is not an array", { errors: [], data: { id: "a" } }],
    ["data holding a non-object", { errors: [], data: [null] }],
  ])("refuses a body that is %s", (_label, raw) => {
    const read = readEnvelope(raw, "light");
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error.kind).toBe("device");
  });

  it("accepts a body with no errors key at all", () => {
    // Tolerated rather than required: the key is documented as always present,
    // but nothing useful comes of refusing a response that is otherwise fine.
    const read = readEnvelope({ data: [] }, "light");
    expect(read.ok && read.value).toEqual([]);
  });
});

describe("readOneLight", () => {
  it("returns the single entry", () => {
    const read = readOneLight({ errors: [], data: [{ id: "a" }] }, "a");
    expect(read.ok && read.value).toEqual({ id: "a" });
  });

  it("reports a light the bridge no longer has", () => {
    const read = readOneLight({ errors: [], data: [] }, "a");
    expect(read.ok).toBe(false);
    if (read.ok) return;
    // The request completed and the answer was "no such light".
    expect(read.error.kind).toBe("device");
    expect(read.error.message).toContain("a");
  });
});

describe("readLights", () => {
  it("keeps the bridge's order", () => {
    const read = readLights({ errors: [], data: [{ id: "b" }, { id: "a" }] });
    expect(read.ok && read.value.map((light) => light.id)).toEqual(["b", "a"]);
  });
});

describe("readBridgeConfig", () => {
  it("reads the fields it uses and ignores the rest", () => {
    const read = readBridgeConfig({
      bridgeid: "0000000000000001",
      name: "Hue Bridge",
      mac: "REDACTED",
      factorynew: false,
    });
    expect(read.ok && read.value).toEqual({
      bridgeid: "0000000000000001",
      name: "Hue Bridge",
    });
  });

  it("treats a non-string field as absent rather than as a failure", () => {
    const read = readBridgeConfig({ bridgeid: 12345 });
    expect(read.ok && read.value).toEqual({});
  });

  it("refuses a body that is not an object", () => {
    const read = readBridgeConfig("nope");
    expect(read.ok).toBe(false);
  });
});
