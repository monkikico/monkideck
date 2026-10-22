/**
 * Identity and credentials: which bridge is this, and may we talk to it.
 *
 * The most security-sensitive file in this plugin. Three things live here and
 * they are deliberately together, because each is only correct in the presence
 * of the others.
 *
 * # 1. The application key, and where it lives
 *
 * Pairing hands back a ~40-character application key that is, permanently, full
 * control of every light on that bridge. It goes to `ctx.secrets` — the OS
 * keychain — and **nowhere else**: not `ctx.store`, not a log line, not a
 * fixture, not an error message. `clip-v2.ts` never logs a response body for
 * the same reason.
 *
 * It is keyed by bridge ID: `bridge/<id>/application-key`. That is not a naming
 * convenience. It means the key for bridge A is **unreachable without naming
 * bridge A**, so "record the bridge at pairing" is not a field someone can
 * forget to check — it is the shape of the storage.
 *
 * # 2. The bridge ID check, and exactly what it buys
 *
 * The manifest declares `accept-invalid-cert`, so TLS proves nothing about who
 * answered. Two checks stand in its place, and it is worth being precise about
 * what each one is for, because overstating this would be worse than not doing
 * it:
 *
 * - **Before the key is sent.** `GET /api/config` needs no credential and
 *   reports a `bridgeid`. If a bridge ID was recorded for this address and the
 *   answer disagrees, the connection stops *here* — before the application key
 *   has been put on the wire. This is the check that matters in practice: DHCP
 *   hands the bridge's old address to a printer, an NAS or a television, and
 *   without it we would send a Hue credential to whatever picked up.
 *
 * - **After the key is accepted.** `GET /clip/v2/resource/bridge` reports
 *   `bridge_id` again, authenticated. A bridge whose two endpoints name
 *   different IDs is broken or lying, and either way is not something to keep
 *   talking to.
 *
 * **Neither check stops an attacker who already controls the path.** An
 * impostor can read the real bridge ID off the network — it is not secret — and
 * claim it at both endpoints. What defeats that is pinning the bridge's
 * certificate, whose common name *is* the bridge ID; that needs a TLS policy
 * the transport does not have yet (`core/src/acl.rs` offers strict or
 * accept-invalid, nothing in between). Recorded as a follow-up rather than
 * papered over: v0's threat model is a home LAN, and the realistic failure is
 * the wrong device at a recycled address, not a resident attacker.
 *
 * # 3. `devicetype` names the app, never the machine
 *
 * The v1 pairing call takes `devicetype`, conventionally `app#device`, and most
 * implementations put the machine's host name in the second half. That host name
 * then sits in the bridge's whitelist and in any packet capture, and on a
 * personal machine it is usually a person's name. A constant is used instead.
 * The cost is that two computers pairing with one bridge appear identically in
 * the Hue app's list of connected applications; that is a fair trade for not
 * broadcasting whose desk this is.
 */

import type { PluginContext, Result } from "@monkideck/plugin-api";

import {
  V1_CONFIG_PATH,
  V1_PAIRING_PATH,
  V2_BRIDGE_PATH,
  authError,
  baseUrl,
  deviceError,
  noSecrets,
  noStore,
  readBridgeConfig,
  readEnvelope,
  send,
} from "./clip-v2.js";

/** Names the application, never the machine. See the note above. */
export const PAIRING_DEVICE_TYPE = "monkideck#desktop";

/** The v1 error code for "the user has not pressed the button yet". */
export const LINK_BUTTON_NOT_PRESSED = 101;

/* -------------------------------------------------------------------------- */
/* Bridge identity                                                            */
/* -------------------------------------------------------------------------- */

/**
 * A bridge ID is a hex string — 16 characters on every bridge seen in the wild,
 * accepted a little more loosely here so a future format does not lock the user
 * out of their own hardware.
 *
 * **It is the bridge's MAC address with `FFFE` spliced into the middle** (an
 * EUI-64). That has two consequences worth stating where someone will read
 * them: it is a permanent hardware identifier, so a captured fixture must have
 * it redacted like any MAC; and the repo's secret scanner cannot catch it with
 * its MAC rule, because there are no colons — which is why `scan-secrets.sh`
 * carries a separate `hue-bridge-id` rule.
 */
const BRIDGE_ID = /^[0-9A-Fa-f]{12,32}$/;

/**
 * Upper-cased, because the two endpoints disagree about case.
 *
 * `GET /api/config` reports `bridgeid` upper-case; `GET
 * /clip/v2/resource/bridge` reports `bridge_id` lower-case, for the same bridge.
 * A case-sensitive comparison between them therefore fails on *every* reconnect
 * — and would fail in the safest-looking direction, as a bridge-mismatch
 * `auth` error telling the user to re-pair hardware that is working perfectly.
 * Normalising once, here, is what stops that.
 */
export function normaliseBridgeId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return BRIDGE_ID.test(trimmed) ? trimmed.toUpperCase() : null;
}

/** Where this bridge's application key lives in the keychain. */
export function applicationKeyFor(bridgeId: string): string {
  return `bridge/${bridgeId}/application-key`;
}

/**
 * Where the address→bridge binding lives in the plugin's store.
 *
 * Not a secret: an IP address and a bridge ID, both already visible to anything
 * on the LAN. It is in `store` rather than `secrets` for exactly that reason —
 * the keychain is for credentials, and filling it with non-credentials makes it
 * harder to reason about what a leak would cost.
 */
export function addressRecordFor(ip: string): string {
  return `paired-address/${ip}`;
}

/**
 * The bridge ID this address answered with, with **no credential sent**.
 *
 * First call of every `connect`, and the reason the driver can refuse to talk
 * to an impostor before handing over anything worth stealing.
 */
export async function readClaimedBridgeId(
  ctx: PluginContext,
  ip: string,
): Promise<Result<string>> {
  const body = await send(ctx, "GET", `${baseUrl(ip)}${V1_CONFIG_PATH}`);
  if (!body.ok) return body;
  const config = readBridgeConfig(body.value);
  if (!config.ok) return config;

  const bridgeId = normaliseBridgeId(config.value.bridgeid);
  if (bridgeId === null) {
    // Something answered on 443 and spoke JSON, but it is not a Hue bridge —
    // the single most likely thing to be at a mistyped address.
    return {
      ok: false,
      error: deviceError(
        `${ip} answered but did not report a Hue bridge id; check the address`,
      ),
    };
  }
  return { ok: true, value: bridgeId };
}

/**
 * The bridge ID again, this time from the authenticated v2 resource.
 *
 * Runs after the application key has been accepted. Catches a bridge whose two
 * endpoints disagree; see the header for why that is a smaller guarantee than
 * it first appears.
 */
export async function readAuthenticatedBridgeId(
  ctx: PluginContext,
  ip: string,
  applicationKey: string,
): Promise<Result<string>> {
  const body = await send(ctx, "GET", `${baseUrl(ip)}${V2_BRIDGE_PATH}`, {
    applicationKey,
  });
  if (!body.ok) return body;
  const data = readEnvelope(body.value, "bridge");
  if (!data.ok) return data;

  const entry = data.value[0];
  const bridgeId =
    typeof entry === "object" && entry !== null
      ? normaliseBridgeId((entry as { bridge_id?: unknown }).bridge_id)
      : null;
  if (bridgeId === null) {
    return {
      ok: false,
      error: deviceError("the bridge resource did not report a bridge_id"),
    };
  }
  return { ok: true, value: bridgeId };
}

/**
 * Compare a recorded bridge ID with the one that just answered.
 *
 * `auth`, not `device`: the request worked perfectly and the device is
 * healthy — what failed is *who it is*, and the user's next step is to check
 * the address or re-pair, both of which are credential-shaped actions.
 */
export function bridgeMismatch(
  ip: string,
  expected: string,
  claimed: string,
): Result<void> {
  if (expected === claimed) return { ok: true, value: undefined };
  return {
    ok: false,
    error: authError(
      `${ip} is bridge ${claimed}, but this connection was paired with bridge ${expected}. ` +
        "The address may have been reassigned to another device. Check the bridge's " +
        "current address, or pair again.",
    ),
  };
}

/* -------------------------------------------------------------------------- */
/* Stored state                                                               */
/* -------------------------------------------------------------------------- */

/** `null` when nothing is stored — a normal state on the first connect. */
export async function loadApplicationKey(
  ctx: PluginContext,
  bridgeId: string,
): Promise<Result<string | null>> {
  if (!ctx.secrets) return { ok: false, error: noSecrets() };
  const stored = await ctx.secrets.get(applicationKeyFor(bridgeId));
  if (!stored.ok) return stored;
  // An empty string is stored-but-useless; treat it as absent so the driver
  // re-pairs rather than sending a credential it knows the bridge will reject.
  const value = stored.value;
  return { ok: true, value: value === null || value.length === 0 ? null : value };
}

export async function saveApplicationKey(
  ctx: PluginContext,
  bridgeId: string,
  applicationKey: string,
): Promise<Result<void>> {
  if (!ctx.secrets) return { ok: false, error: noSecrets() };
  return ctx.secrets.set(applicationKeyFor(bridgeId), applicationKey);
}

/**
 * Which bridge this address was paired with, or `null` if it is new to us.
 *
 * `ctx.store.get` is unvalidated by contract, so the result is narrowed rather
 * than asserted: stored data may predate this version of the plugin, and a
 * malformed record must read as "no record" instead of throwing.
 */
export async function loadPairedBridgeId(
  ctx: PluginContext,
  ip: string,
): Promise<Result<string | null>> {
  if (!ctx.store) return { ok: false, error: noStore() };
  const stored = await ctx.store.get(addressRecordFor(ip));
  if (!stored.ok) return stored;
  return { ok: true, value: normaliseBridgeId(stored.value) };
}

export async function savePairedBridgeId(
  ctx: PluginContext,
  ip: string,
  bridgeId: string,
): Promise<Result<void>> {
  if (!ctx.store) return { ok: false, error: noStore() };
  return ctx.store.set(addressRecordFor(ip), bridgeId);
}

/* -------------------------------------------------------------------------- */
/* The pairing exchange                                                       */
/* -------------------------------------------------------------------------- */

/**
 * `pending` is not a failure — it is the expected answer until someone walks
 * over and presses the button, and the host keeps calling `connect` on the
 * `awaitAction` step's interval until it changes.
 */
export type PairingOutcome =
  | { readonly status: "paired"; readonly applicationKey: string }
  | { readonly status: "pending"; readonly reason: string };

/**
 * Read the v1 pairing response, which is an **array** wrapping one result.
 *
 * ```json
 * [{ "error":   { "type": 101, "description": "link button not pressed" } }]
 * [{ "success": { "username": "<application key>" } }]
 * ```
 *
 * The field is called `username` for historical reasons; it is the application
 * key, and it is a credential. It is returned here and handed straight to
 * `ctx.secrets` by the caller — never logged, never stored anywhere else.
 */
export function readPairingResponse(raw: unknown): Result<PairingOutcome> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      error: deviceError("the pairing endpoint did not answer with a result array"),
    };
  }

  const entry: unknown = raw[0];
  if (typeof entry !== "object" || entry === null) {
    return { ok: false, error: deviceError("the pairing result was not an object") };
  }
  const record = entry as { success?: unknown; error?: unknown };

  if (typeof record.error === "object" && record.error !== null) {
    const error = record.error as { type?: unknown; description?: unknown };
    const description =
      typeof error.description === "string" ? error.description : "no description";

    if (error.type === LINK_BUTTON_NOT_PRESSED) {
      return {
        ok: true,
        value: { status: "pending", reason: "Waiting for the bridge's link button" },
      };
    }
    // Any other v1 error is a real refusal — a full whitelist, a malformed
    // request — and must stop the poll loop rather than spin until it times out.
    return {
      ok: false,
      error: deviceError(
        `the bridge refused to pair (error ${String(error.type ?? "?")}): ${description}`,
      ),
    };
  }

  if (typeof record.success === "object" && record.success !== null) {
    const username = (record.success as { username?: unknown }).username;
    if (typeof username !== "string" || username.length === 0) {
      return {
        ok: false,
        error: deviceError(
          "the bridge reported success but returned no application key",
        ),
      };
    }
    return { ok: true, value: { status: "paired", applicationKey: username } };
  }

  return {
    ok: false,
    error: deviceError("the pairing result was neither a success nor an error"),
  };
}

/**
 * Ask the bridge for an application key.
 *
 * Safe to call repeatedly, which the `awaitAction` step relies on: each call is
 * one independent request, and a `pending` result leaves nothing behind.
 *
 * `generateclientkey` is deliberately **not** requested. It would return a
 * second credential, for the Entertainment streaming API, which v0 does not
 * use — asking for it would mean holding a secret with no purpose, and the
 * cheapest secret to protect is the one that was never issued.
 */
export async function requestApplicationKey(
  ctx: PluginContext,
  ip: string,
): Promise<Result<PairingOutcome>> {
  const body = await send(ctx, "POST", `${baseUrl(ip)}${V1_PAIRING_PATH}`, {
    body: { devicetype: PAIRING_DEVICE_TYPE },
  });
  if (!body.ok) return body;
  return readPairingResponse(body.value);
}
