/**
 * Identity and credentials.
 *
 * The two things worth reading first: the case-normalisation test, which covers
 * a disagreement between the bridge's own two endpoints that would otherwise
 * make *every* reconnect fail; and the keychain-namespacing tests, which check
 * the key paths against the host's real validator rather than against a copy of
 * its rule.
 */

import { describe, expect, it } from "vitest";

import {
  LINK_BUTTON_NOT_PRESSED,
  PAIRING_DEVICE_TYPE,
  addressRecordFor,
  applicationKeyFor,
  bridgeMismatch,
  loadApplicationKey,
  loadPairedBridgeId,
  normaliseBridgeId,
  readAuthenticatedBridgeId,
  readClaimedBridgeId,
  readPairingResponse,
  requestApplicationKey,
  saveApplicationKey,
  savePairedBridgeId,
} from "../pairing.js";

import {
  APPLICATION_KEY,
  BRIDGE_ID,
  BRIDGE_IP,
  BRIDGE_URL,
  CONFIG_URL,
  MANIFEST,
  PAIRING_URL,
  fixture,
  fixtureFile,
  harness,
} from "./harness.js";

/* -------------------------------------------------------------------------- */
/* Bridge ids                                                                 */
/* -------------------------------------------------------------------------- */

describe("normaliseBridgeId", () => {
  it("upper-cases, because the bridge's own endpoints disagree", () => {
    // `/api/config` answers upper-case and `/clip/v2/resource/bridge` answers
    // lower-case, for the same bridge. Comparing them as-is would fail on every
    // reconnect — and fail in the most convincing direction, as a mismatch error
    // telling the user to re-pair working hardware.
    expect(normaliseBridgeId("ecb5fa0123456789")).toBe("ECB5FA0123456789");
    expect(normaliseBridgeId("ECB5FA0123456789")).toBe("ECB5FA0123456789");
    expect(normaliseBridgeId("ecb5fa0123456789")).toBe(
      normaliseBridgeId("ECB5FA0123456789"),
    );
  });

  it("tolerates surrounding whitespace", () => {
    expect(normaliseBridgeId("  0000000000000001 ")).toBe("0000000000000001");
  });

  it.each([
    ["a non-string", 12345],
    ["null", null],
    ["undefined", undefined],
    ["an empty string", ""],
    ["something too short", "ABCDEF"],
    ["something too long", "0".repeat(33)],
    ["a non-hex character", "ECB5FA012345678Z"],
    ["an id with a separator", "ec:b5:fa:01:23:45"],
  ])("rejects %s", (_label, raw) => {
    expect(normaliseBridgeId(raw)).toBeNull();
  });
});

describe("bridgeMismatch", () => {
  it("passes when the ids agree", () => {
    expect(bridgeMismatch(BRIDGE_IP, BRIDGE_ID, BRIDGE_ID).ok).toBe(true);
  });

  it("reports a disagreement as auth, not as a device fault", () => {
    // The request worked and the device is healthy. What failed is *who it is*,
    // and the user's next step is to check the address or re-pair — both
    // credential-shaped actions, which is what `auth` routes them to.
    const outcome = bridgeMismatch(BRIDGE_IP, "AAAAAAAAAAAA", "BBBBBBBBBBBB");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.kind).toBe("auth");
    expect(outcome.error.retryable).toBe(false);
    // Both ids in the message, or the user cannot tell which bridge they reached.
    expect(outcome.error.message).toContain("AAAAAAAAAAAA");
    expect(outcome.error.message).toContain("BBBBBBBBBBBB");
    expect(outcome.error.message).toContain(BRIDGE_IP);
  });
});

/* -------------------------------------------------------------------------- */
/* Key naming                                                                 */
/* -------------------------------------------------------------------------- */

describe("where things are stored", () => {
  it("keys the application key by bridge id", () => {
    // Not decoration: the key for bridge A is unreachable without naming bridge
    // A, so "record the bridge at pairing" is the shape of the storage rather
    // than a field someone can forget to check.
    expect(applicationKeyFor(BRIDGE_ID)).toBe(`bridge/${BRIDGE_ID}/application-key`);
    expect(applicationKeyFor("AAAA")).not.toBe(applicationKeyFor("BBBB"));
  });

  it("keys the address record by address", () => {
    expect(addressRecordFor(BRIDGE_IP)).toBe(`paired-address/${BRIDGE_IP}`);
  });

  it("produces keys the host's own validator accepts", async () => {
    // Checked against the real `createPluginContext`, not against a copy of its
    // pattern. A key the host refuses would fail as `capability-denied` at
    // runtime — after pairing has already succeeded and the button was pressed.
    const { ctx } = harness();
    expect(ctx.secrets).toBeDefined();
    expect(ctx.store).toBeDefined();

    const secret = await ctx.secrets?.set(applicationKeyFor(BRIDGE_ID), "x");
    expect(secret?.ok).toBe(true);
    const record = await ctx.store?.set(addressRecordFor(BRIDGE_IP), BRIDGE_ID);
    expect(record?.ok).toBe(true);
  });
});

describe("stored state", () => {
  it("round-trips an application key through the keychain", async () => {
    const { ctx, mock } = harness();
    expect((await saveApplicationKey(ctx, BRIDGE_ID, APPLICATION_KEY)).ok).toBe(true);

    const loaded = await loadApplicationKey(ctx, BRIDGE_ID);
    expect(loaded.ok && loaded.value).toBe(APPLICATION_KEY);

    // In the keychain, namespaced to this plugin — and nowhere in the store.
    expect([...mock.secretsData.keys()]).toEqual([
      `${MANIFEST.id}::bridge/${BRIDGE_ID}/application-key`,
    ]);
    expect(JSON.stringify([...mock.storeData.values()])).not.toContain(APPLICATION_KEY);
  });

  it("reports no key for a bridge that was never paired", async () => {
    const { ctx } = harness({ applicationKey: APPLICATION_KEY });
    const other = await loadApplicationKey(ctx, "FFFFFFFFFFFF");
    // Not an error: a first connect legitimately finds nothing.
    expect(other.ok && other.value).toBeNull();
  });

  it("treats an empty stored key as absent", async () => {
    // Stored-but-useless. Re-pairing beats sending a credential we know will be
    // rejected and then reporting an auth failure the user cannot act on.
    const { ctx } = harness({ applicationKey: "" });
    const loaded = await loadApplicationKey(ctx, BRIDGE_ID);
    expect(loaded.ok && loaded.value).toBeNull();
  });

  it("round-trips the address record, normalising as it reads", async () => {
    const { ctx } = harness();
    expect((await savePairedBridgeId(ctx, BRIDGE_IP, BRIDGE_ID)).ok).toBe(true);
    const loaded = await loadPairedBridgeId(ctx, BRIDGE_IP);
    expect(loaded.ok && loaded.value).toBe(BRIDGE_ID);
  });

  it("reads a malformed stored record as absent rather than throwing", async () => {
    // `ctx.store.get` is unvalidated by contract: stored data may predate this
    // version of the plugin, and garbage must not take the connection down.
    const { ctx, mock } = harness();
    mock.seedStore(MANIFEST.id, `paired-address/${BRIDGE_IP}`, { not: "a bridge id" });
    const loaded = await loadPairedBridgeId(ctx, BRIDGE_IP);
    expect(loaded.ok && loaded.value).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* The pairing exchange                                                       */
/* -------------------------------------------------------------------------- */

describe("readPairingResponse", () => {
  const parse = (name: string) => readPairingResponse(JSON.parse(fixture(name)));

  it("reads the link-button response as pending, not as a failure", () => {
    const outcome = parse("pairing-link-button");
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.status).toBe("pending");
    if (outcome.value.status !== "pending") return;
    expect(outcome.value.reason).toMatch(/link button/i);
  });

  it("reads a success as the application key", () => {
    const outcome = parse("pairing-success");
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value.status !== "paired")
      throw new Error("expected paired");
    expect(outcome.value.applicationKey).toBe(APPLICATION_KEY);
  });

  it("stops the poll loop on any other refusal", () => {
    // A `pending` here would leave the user watching a 60-second countdown for
    // something that is never going to succeed.
    const outcome = parse("pairing-refused");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.kind).toBe("device");
    expect(outcome.error.message).toContain("7");
  });

  it("uses the documented code for the link button", () => {
    expect(LINK_BUTTON_NOT_PRESSED).toBe(101);
  });

  it.each([
    ["not an array", { success: { username: "x" } }],
    ["an empty array", []],
    ["an array of nothing", [null]],
    ["a success with no key", [{ success: {} }]],
    ["a success with an empty key", [{ success: { username: "" } }]],
    ["neither a success nor an error", [{ maybe: true }]],
  ])("refuses a response that is %s", (_label, raw) => {
    const outcome = readPairingResponse(raw);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe("device");
  });
});

describe("requestApplicationKey", () => {
  it("names the application and not the machine", async () => {
    // `app#device` conventionally carries the machine's host name, which then
    // sits in the bridge's whitelist and in any packet capture. On a personal
    // machine that is usually a person's name.
    const { ctx, mock } = harness({
      http: [
        { method: "POST", url: PAIRING_URL, body: fixture("pairing-link-button") },
      ],
    });
    await requestApplicationKey(ctx, BRIDGE_IP);

    const sent = mock.requests[0]?.request;
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(sent?.body ?? "{}")).toEqual({
      devicetype: PAIRING_DEVICE_TYPE,
    });
    expect(PAIRING_DEVICE_TYPE).toBe("monkideck#desktop");
  });

  it("does not ask for a client key it has no use for", async () => {
    // `generateclientkey` returns a second credential, for the Entertainment
    // streaming API. The cheapest secret to protect is the one never issued.
    const { ctx, mock } = harness({
      http: [
        { method: "POST", url: PAIRING_URL, body: fixture("pairing-link-button") },
      ],
    });
    await requestApplicationKey(ctx, BRIDGE_IP);
    expect(mock.requests[0]?.request.body).not.toContain("clientkey");
  });

  it("sends no application key on the pairing request itself", async () => {
    const { ctx, mock } = harness({
      http: [{ method: "POST", url: PAIRING_URL, body: fixture("pairing-success") }],
    });
    await requestApplicationKey(ctx, BRIDGE_IP);
    expect(mock.requests[0]?.request.headers?.["hue-application-key"]).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Reading identity off the wire                                              */
/* -------------------------------------------------------------------------- */

describe("readClaimedBridgeId", () => {
  it("reads the id without sending a credential", async () => {
    const { ctx, mock } = harness({
      applicationKey: APPLICATION_KEY,
      http: [{ method: "GET", url: CONFIG_URL, body: fixture("bridge-config") }],
    });
    const claimed = await readClaimedBridgeId(ctx, BRIDGE_IP);
    expect(claimed.ok && claimed.value).toBe(BRIDGE_ID);

    // The point of doing this first: nothing worth stealing has been sent yet.
    const headers = mock.requests[0]?.request.headers ?? {};
    expect(Object.keys(headers)).not.toContain("hue-application-key");
  });

  it("says what went wrong when something else answers on 443", async () => {
    // By far the most likely thing at a mistyped address.
    const { ctx } = harness({
      http: [{ method: "GET", url: CONFIG_URL, body: '{"router":"admin"}' }],
    });
    const claimed = await readClaimedBridgeId(ctx, BRIDGE_IP);
    expect(claimed.ok).toBe(false);
    if (claimed.ok) return;
    expect(claimed.error.kind).toBe("device");
    expect(claimed.error.message).toContain("check the address");
  });

  it("passes a transport failure through untouched", async () => {
    const { ctx } = harness({
      http: [
        {
          method: "GET",
          url: CONFIG_URL,
          error: { kind: "transport", message: "connection refused", retryable: true },
        },
      ],
    });
    const claimed = await readClaimedBridgeId(ctx, BRIDGE_IP);
    expect(claimed.ok).toBe(false);
    // Re-wrapping would lose the kind the coordinator branches on.
    if (!claimed.ok) expect(claimed.error.kind).toBe("transport");
  });
});

describe("readAuthenticatedBridgeId", () => {
  it("reads bridge_id from the v2 resource and normalises its case", async () => {
    const { ctx, mock } = harness({
      http: [{ method: "GET", url: BRIDGE_URL, body: fixture("bridge") }],
    });
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(verified.ok && verified.value).toBe(BRIDGE_ID);
    expect(mock.requests[0]?.request.headers?.["hue-application-key"]).toBe(
      APPLICATION_KEY,
    );
  });

  it("agrees with the unauthenticated id despite the case difference", async () => {
    // The end-to-end version of the normalisation test: the two endpoints really
    // are spelled differently, and the comparison must still succeed.
    const { ctx } = harness({
      http: [
        {
          method: "GET",
          url: CONFIG_URL,
          body: JSON.stringify({ bridgeid: "ECB5FA0123456789" }),
        },
        {
          method: "GET",
          url: BRIDGE_URL,
          body: JSON.stringify({
            errors: [],
            data: [{ bridge_id: "ecb5fa0123456789", type: "bridge" }],
          }),
        },
      ],
    });
    const claimed = await readClaimedBridgeId(ctx, BRIDGE_IP);
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(claimed.ok && verified.ok).toBe(true);
    if (!claimed.ok || !verified.ok) return;
    expect(bridgeMismatch(BRIDGE_IP, claimed.value, verified.value).ok).toBe(true);
  });

  it("turns a rejected key into auth, and says to re-pair", async () => {
    const { ctx } = harness({
      http: [
        {
          method: "GET",
          url: BRIDGE_URL,
          status: 403,
          body: fixture("auth-denied"),
        },
      ],
    });
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(verified.ok).toBe(false);
    if (verified.ok) return;
    expect(verified.error.kind).toBe("auth");
    expect(verified.error.retryable).toBe(false);
    expect(verified.error.message).toMatch(/link button/i);
    // The bridge's own description is surfaced, so the message is actionable.
    expect(verified.error.message).toContain("Requested resource not available");
  });

  it("still says what to do when the 403 body is the bridge's HTML page", async () => {
    // Confirmed against a real bridge (BSB003, swversion 2071401010): a bad or
    // missing application key gets **HTTP 403 with a 432-byte `text/html` error
    // page**, not the CLIP v2 JSON error shape. `describeErrors` finds nothing
    // to quote, which is correct — and it makes this driver's own sentence the
    // only thing telling the user what happened, because the bridge's page says
    // "Oops, there appears to be no lighting here" and never mentions
    // authentication at all.
    const { ctx } = harness({
      http: [
        {
          method: "GET",
          url: BRIDGE_URL,
          status: 403,
          headers: { "content-type": "text/html" },
          body: fixtureFile("auth-denied.html"),
        },
      ],
    });
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(verified.ok).toBe(false);
    if (verified.ok) return;
    expect(verified.error.kind).toBe("auth");
    expect(verified.error.message).toMatch(/link button/i);
    // No HTML dumped into the message.
    expect(verified.error.message).not.toContain("<");
  });

  it("treats 401 the same as 403", async () => {
    // Which one a bridge sends depends on firmware, and there is no bridge here
    // to settle it. Treating them alike is how the driver avoids needing to know.
    const { ctx } = harness({
      http: [{ method: "GET", url: BRIDGE_URL, status: 401, body: "{}" }],
    });
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.error.kind).toBe("auth");
  });

  it("refuses a bridge resource with no bridge_id", async () => {
    const { ctx } = harness({
      http: [
        {
          method: "GET",
          url: BRIDGE_URL,
          body: JSON.stringify({ errors: [], data: [{ type: "bridge" }] }),
        },
      ],
    });
    const verified = await readAuthenticatedBridgeId(ctx, BRIDGE_IP, APPLICATION_KEY);
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.error.kind).toBe("device");
  });
});
