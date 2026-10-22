/**
 * Manifest validation is the host's front door, so these tests are written from
 * the attacker's and the typo-maker's side rather than the happy path: what
 * happens when the file is wrong, hostile, or subtly misspelled.
 */

import { describe, expect, it } from "vitest";

import { checkApiVersion, parseManifest } from "../manifest-schema.js";

const valid = {
  id: "hue",
  apiVersion: "0.1",
  displayName: "Philips Hue",
  contributes: { drivers: ["hue-lights"] },
  capabilities: { secrets: true, store: true },
};

/** Narrow a parse result to its reason, failing loudly if it unexpectedly passed. */
function reasonOf(input: unknown): string {
  const parsed = parseManifest(input);
  if (parsed.ok) {
    throw new Error(
      `expected refusal, but the manifest was accepted: ${JSON.stringify(input)}`,
    );
  }
  return parsed.reason;
}

describe("parseManifest", () => {
  it("accepts a well-formed manifest", () => {
    const parsed = parseManifest(valid);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.id).toBe("hue");
    expect(parsed.manifest.contributes.drivers).toEqual(["hue-lights"]);
    expect(parsed.manifest.capabilities.secrets).toBe(true);
  });

  it("keeps only the fields the host understands", () => {
    // The conversion in toManifest() is a whitelist, not just a type bridge:
    // nothing reaches the trusted object that was not deliberately wired.
    const parsed = parseManifest({ ...valid, description: "Local bridge control" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.keys(parsed.manifest).sort()).toEqual([
      "apiVersion",
      "capabilities",
      "contributes",
      "description",
      "displayName",
      "id",
    ]);
    expect(Object.keys(parsed.manifest.capabilities).sort()).toEqual([
      "secrets",
      "store",
    ]);
  });

  it("does not invent a TLS default", () => {
    // manifest.ts documents `tls` as defaulting to "strict" when omitted. That
    // default belongs to the matcher in monkideck-core, which is the component
    // that enforces it. Injecting it here would put the security-relevant
    // default in two places, and only one of them is authoritative.
    const parsed = parseManifest({
      ...valid,
      capabilities: { http: { hosts: [{ pattern: "192.168.*.*" }] } },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.capabilities.http?.hosts[0]).toEqual({
      pattern: "192.168.*.*",
    });
  });

  it("rejects a value that is not an object", () => {
    for (const input of [null, undefined, "hue", 42, [], true]) {
      expect(parseManifest(input).ok).toBe(false);
    }
  });

  describe("unknown keys are a hard error", () => {
    it("names an unexpected root key", () => {
      expect(reasonOf({ ...valid, permissions: ["all"] })).toMatch(/permissions/);
    });

    it("catches a misspelled capability instead of silently granting nothing", () => {
      // The failure this guards against: `htpp` parses under a permissive
      // schema, the plugin gets no HTTP, and its first request fails looking
      // like a network problem. manifest.ts calls this out by name.
      const reason = reasonOf({
        ...valid,
        capabilities: { secrets: true, htpp: { hosts: [{ pattern: "*" }] } },
      });
      expect(reason).toMatch(/htpp/);
    });

    it("catches a misspelled contribution kind", () => {
      expect(reasonOf({ ...valid, contributes: { driver: ["hue-lights"] } })).toMatch(
        /driver/,
      );
    });
  });

  describe("ids are constrained because they namespace secrets", () => {
    it.each([
      ["uppercase", "Hue"],
      ["a dot", "com.philips.hue"],
      ["a slash", "philips/hue"],
      ["traversal", ".."],
      ["a leading hyphen", "-hue"],
      ["a colon", "hue:1"],
      ["empty", ""],
      ["whitespace", "hue bridge"],
    ])("rejects %s", (_label, id) => {
      expect(parseManifest({ ...valid, id }).ok).toBe(false);
    });

    it("accepts lowercase kebab-case", () => {
      for (const id of ["hue", "elgato", "hue-bridge-v2", "x9"]) {
        expect(parseManifest({ ...valid, id }).ok).toBe(true);
      }
    });

    it("applies the same rule to driver ids", () => {
      expect(
        parseManifest({ ...valid, contributes: { drivers: ["Hue Lights"] } }).ok,
      ).toBe(false);
    });
  });

  describe("displayName is bounded because it is rendered", () => {
    it("rejects empty", () => {
      expect(parseManifest({ ...valid, displayName: "" }).ok).toBe(false);
    });

    it("rejects absurd length", () => {
      expect(parseManifest({ ...valid, displayName: "x".repeat(101) }).ok).toBe(false);
    });
  });

  describe("policy refusals", () => {
    it("refuses a manifest declaring the reserved mdns capability", () => {
      const reason = reasonOf({
        ...valid,
        capabilities: { mdns: { serviceTypes: ["_hue._tcp"] } },
      });
      expect(reason).toMatch(/reserved and unimplemented/);
      // The message must tell the author what to do instead, or it is just a wall.
      expect(reason).toMatch(/manual address entry/);
    });

    it("refuses a manifest declaring the reserved bluetooth capability", () => {
      const reason = reasonOf({
        ...valid,
        capabilities: { bluetooth: { devices: [{ vendorId: 1133 }] } },
      });
      expect(reason).toMatch(/reserved and unimplemented/);
      // A refusal with no reason is a wall. This one has to say why a manifest
      // slot alone could not have worked.
      expect(reason).toMatch(/network/);
      expect(reason).toMatch(/v1/);
    });

    it.each([
      ["false", false],
      ["true", true],
      ["null", null],
      ["zero", 0],
      ["an empty string", ""],
      ["an empty object", {}],
    ])("refuses a bluetooth declaration written as %s", (_label, value) => {
      // The refusal tests presence, not truthiness, and these are why. Every
      // one is writable JSON; under a truthiness test the falsy ones read as
      // "not declared", and the plugin loads with the capability silently
      // absent — the failure the reservation exists to prevent, arrived at from
      // the other side.
      expect(reasonOf({ ...valid, capabilities: { bluetooth: value } })).toMatch(
        /reserved and unimplemented/,
      );
    });

    it("refuses an explicitly-undefined reserved capability", () => {
      // Unreachable from JSON, which has no `undefined` — but `parseManifest`
      // takes `unknown`, so a caller can construct it, and declared is
      // declared. Pinned because zod keeps the key in its output here and drops
      // it when the input omits it: the presence test depends on that
      // distinction, and it is a library behaviour, not a language one.
      expect(reasonOf({ ...valid, capabilities: { mdns: undefined } })).toMatch(
        /reserved and unimplemented/,
      );
    });

    it("does not fire on a manifest that declares no reserved capability", () => {
      // The other half of the same behaviour: an absent key must stay absent.
      // Without this, a presence test that always matched would look correct
      // above and refuse every plugin in the project.
      expect(parseManifest({ ...valid, capabilities: { store: true } }).ok).toBe(true);
      expect(parseManifest({ ...valid, capabilities: {} }).ok).toBe(true);
    });

    it("refuses a plugin that contributes nothing", () => {
      expect(reasonOf({ ...valid, contributes: {} })).toMatch(/contributes nothing/);
    });

    it("refuses a duplicated driver id", () => {
      expect(
        reasonOf({ ...valid, contributes: { drivers: ["hue-lights", "hue-lights"] } }),
      ).toMatch(/more than once/);
    });

    it("refuses an http grant with an empty allowlist", () => {
      // An empty hosts array looks like a grant and permits nothing — the same
      // failure mode as the misspelled capability, one level down.
      expect(
        parseManifest({ ...valid, capabilities: { http: { hosts: [] } } }).ok,
      ).toBe(false);
    });

    it("refuses an unknown TLS policy", () => {
      expect(
        parseManifest({
          ...valid,
          capabilities: { http: { hosts: [{ pattern: "*", tls: "whatever" }] } },
        }).ok,
      ).toBe(false);
    });
  });
});

describe("checkApiVersion", () => {
  it("accepts an exact match", () => {
    expect(checkApiVersion("0.1", "0.1").ok).toBe(true);
  });

  it("accepts a plugin written against an older minor", () => {
    // Minor bumps are additive, so an old plugin cannot be missing anything.
    expect(checkApiVersion("1.3", "1.7").ok).toBe(true);
  });

  it("refuses a plugin written against a newer minor", () => {
    const check = checkApiVersion("1.8", "1.7");
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.reason).toMatch(/newer than host/);
  });

  it("compares minors numerically, not lexically", () => {
    // "2" > "11" as strings. A string comparison would wrongly refuse this and
    // wrongly accept its inverse, and neither would show up until minor 10.
    expect(checkApiVersion("1.2", "1.11").ok).toBe(true);
    expect(checkApiVersion("1.11", "1.2").ok).toBe(false);
  });

  it("refuses any major mismatch, in both directions", () => {
    expect(checkApiVersion("1.0", "0.1").ok).toBe(false);
    expect(checkApiVersion("0.9", "1.0").ok).toBe(false);
  });

  it("refuses a three-component version", () => {
    const check = checkApiVersion("0.1.0", "0.1");
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.reason).toMatch(/no patch component/);
  });

  it.each(["", "0", "x.y", "0.", ".1", "0.1-beta", " 0.1"])(
    "refuses malformed version %o",
    (declared) => {
      expect(checkApiVersion(declared, "0.1").ok).toBe(false);
    },
  );

  it("throws when the host's own version is malformed", () => {
    // A build error, not a plugin error. Reporting it as a refusal would blame
    // every plugin for the host being broken.
    expect(() => checkApiVersion("0.1", "nonsense")).toThrow(/host PLUGIN_API_VERSION/);
  });

  it("defaults to the contract's version when none is given", () => {
    expect(checkApiVersion("0.1").ok).toBe(true);
  });
});
