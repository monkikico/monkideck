/**
 * The Hue bridge's local API, as this driver uses it — and the two versions of
 * it that are unavoidably in play.
 *
 * # Two APIs, because pairing never moved
 *
 * Everything this driver does at runtime is **CLIP v2** (`/clip/v2/resource/*`,
 * authenticated with a `hue-application-key` header). Pairing is the exception:
 * it is still the **v1** `POST /api` call, because that is the only endpoint
 * that issues an application key and Signify never replaced it. `GET
 * /api/config` is v1 too, and is the one endpoint that answers without any
 * credential at all — which is exactly what `pairing.ts` uses it for.
 *
 * So the v1 pair below is not legacy debt to clean up. They are two endpoints
 * with jobs no v2 endpoint can do.
 *
 * # HTTPS, with a certificate that cannot verify
 *
 * The bridge serves its local API over TLS with a self-signed certificate, so
 * strict verification cannot succeed against an IP address. The manifest
 * declares `"tls": "accept-invalid-cert"` for `*.*.*.*:443` and nothing else,
 * and `monkideck-core` keeps a separate `reqwest` client for that policy — see
 * `core/src/transport/http.rs`. Read `pairing.ts` for what the bridge-ID check
 * does and does not buy in exchange; the short version is that it defends
 * against reaching the *wrong device*, not against someone sitting in the path.
 *
 * # Status codes carry meaning here, unlike Elgato
 *
 * A Key Light has no credential, so its driver maps every non-2xx to `device`.
 * A bridge does have one, and answers 401 or 403 once an application key has
 * been removed from its whitelist — which the UI must turn into "press the link
 * button again", not "the light is broken". That is the whole reason the
 * contract makes a completed round-trip an `Ok` and leaves the interpretation
 * to the driver.
 *
 * Which of 401 and 403 a bridge sends depends on its firmware, and there is no
 * bridge here to settle it. Both map to `auth`, so the driver does not have to
 * know.
 *
 * # Nothing here logs a response body
 *
 * The pairing response contains the application key. Rather than remembering
 * not to log that one body, no body is logged anywhere in this plugin — a rule
 * with no exceptions is one that cannot be applied wrongly.
 */

import type { PluginContext, PluginError, Result } from "@monkideck/plugin-api";

/** The bridge listens on 443. The manifest's allowlist pins the same port. */
export const HUE_PORT = 443;

/**
 * Longer than the Elgato driver's 2 s, for two reasons: a TLS handshake against
 * a small embedded device is slower than a plain HTTP GET, and the bridge
 * serialises requests, so a busy bridge answers late rather than not at all.
 *
 * Still under the host's 5 s default and well under its 30 s ceiling.
 */
export const REQUEST_TIMEOUT_MS = 4000;

export const APPLICATION_KEY_HEADER = "hue-application-key";

/* -------------------------------------------------------------------------- */
/* Addressing                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Dotted-quad only, each octet 0–255. Same rule and the same reasoning as the
 * Elgato driver: a `.local` name needs mDNS, which is reserved and unimplemented
 * in v0, and admitting host names would mean widening the manifest allowlist
 * past a pattern that can only ever name an IPv4 host on the standard TLS port.
 */
const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * The same rule as a string, for the `configSchema` field the host compiles.
 *
 * Derived from the literal rather than written out again — writing `\d` inside
 * a string literal is not a syntax error, JavaScript just drops the escape, and
 * the pattern silently stops matching addresses. `.source` cannot make that
 * mistake, and the two provably cannot diverge.
 */
export const IPV4_PATTERN = IPV4.source;

export function isIpv4(value: string): boolean {
  return IPV4.test(value);
}

export function baseUrl(ip: string): string {
  return `https://${ip}`;
}

export const V1_CONFIG_PATH = "/api/config";
export const V1_PAIRING_PATH = "/api";
export const V2_LIGHT_PATH = "/clip/v2/resource/light";
export const V2_DEVICE_PATH = "/clip/v2/resource/device";
export const V2_BRIDGE_PATH = "/clip/v2/resource/bridge";

/* -------------------------------------------------------------------------- */
/* Wire shapes                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A CLIP v2 light resource, narrowed to what this driver reads.
 *
 * Every field is optional because this is untrusted input off a network socket,
 * and because **which fields are present is the bridge's own statement of what a
 * light can do** — a white-only bulb has no `color`, an on/off plug has no
 * `dimming`. That is why this driver needs no product lookup table, unlike the
 * Elgato driver's `variants.ts`: capability is reported, not inferred.
 */
export type WireLight = {
  readonly id?: string;
  readonly owner?: { readonly rid?: string; readonly rtype?: string };
  readonly metadata?: { readonly name?: string; readonly archetype?: string };
  readonly on?: { readonly on?: boolean };
  /** `brightness` is a percentage 0–100, as a float. */
  readonly dimming?: {
    readonly brightness?: number;
    readonly min_dim_level?: number;
  };
  readonly color_temperature?: {
    /** Reciprocal megakelvin. Null while the light is in colour mode. */
    readonly mirek?: number | null;
    readonly mirek_valid?: boolean;
    readonly mirek_schema?: {
      readonly mirek_minimum?: number;
      readonly mirek_maximum?: number;
    };
  };
  readonly color?: {
    readonly xy?: { readonly x?: number; readonly y?: number };
    readonly gamut?: {
      readonly red?: { readonly x?: number; readonly y?: number };
      readonly green?: { readonly x?: number; readonly y?: number };
      readonly blue?: { readonly x?: number; readonly y?: number };
    };
    readonly gamut_type?: string;
  };
};

/** A CLIP v2 device resource — read only for its product name. */
export type WireDevice = {
  readonly id?: string;
  readonly product_data?: { readonly product_name?: string };
  readonly metadata?: { readonly name?: string };
};

/** The v1 `/api/config` body, which answers without any credential. */
export type WireBridgeConfig = {
  readonly bridgeid?: string;
  readonly name?: string;
  readonly swversion?: string;
  readonly apiversion?: string;
};

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export function authError(message: string, status?: number): PluginError {
  return {
    kind: "auth",
    message,
    // Not retryable: a removed application key does not come back on its own.
    // The answer is to re-pair, and a retry loop would only delay reaching it.
    retryable: false,
    ...(status === undefined ? {} : { status }),
  };
}

export function deviceError(message: string, status?: number): PluginError {
  return { kind: "device", message, ...(status === undefined ? {} : { status }) };
}

export function contractError(message: string): PluginError {
  return { kind: "contract", message, retryable: false };
}

/**
 * Reachable only if the host built a context without a capability the manifest
 * declares — which the loader refuses to do (`unbackedCapabilities`). Kept
 * because the contract types capabilities as optional, and a `TypeError` here
 * would be blamed on this driver rather than on the host that built the context.
 */
function missingCapability(name: string): PluginError {
  return contractError(`the hue driver was given a context with no ${name} capability`);
}

export const noHttp = (): PluginError => missingCapability("http");
export const noSecrets = (): PluginError => missingCapability("secrets");
export const noStore = (): PluginError => missingCapability("store");

/**
 * A CLIP v2 error body is `{"errors":[{"description":"..."}]}`. Pulling the
 * descriptions out turns "the bridge answered 400" into something a user can act
 * on, and costs nothing when the body is not that shape.
 */
export function describeErrors(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const errors = (parsed as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return undefined;
  const descriptions = errors.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const description = (entry as { description?: unknown }).description;
    return typeof description === "string" && description.length > 0
      ? [description]
      : [];
  });
  return descriptions.length === 0 ? undefined : descriptions.join("; ");
}

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

export type HueMethod = "GET" | "POST" | "PUT";

export type SendOptions = {
  /** Omitted for the two v1 endpoints, which take no credential. */
  readonly applicationKey?: string;
  readonly body?: unknown;
};

/**
 * One round-trip, with the status mapped to an error kind.
 *
 * Returns the parsed JSON body on success. `transport` and `capability-denied`
 * pass straight through — the host already said what happened, and re-wrapping
 * would lose the kind the coordinator branches on.
 */
export async function send(
  ctx: PluginContext,
  method: HueMethod,
  url: string,
  options: SendOptions = {},
): Promise<Result<unknown>> {
  if (!ctx.http) return { ok: false, error: noHttp() };

  const body = options.body === undefined ? undefined : JSON.stringify(options.body);

  const response = await ctx.http.request({
    method,
    url,
    headers: {
      accept: "application/json",
      ...(options.applicationKey === undefined
        ? {}
        : { [APPLICATION_KEY_HEADER]: options.applicationKey }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) return response;

  const { status } = response.value;
  if (status < 200 || status >= 300) {
    const detail = describeErrors(response.value.body);
    // The URL is safe to quote; the body is not, so only the bridge's own
    // `description` strings reach the message.
    const summary = `${method} ${url} answered ${String(status)}${
      detail === undefined ? "" : `: ${detail}`
    }`;
    // 401 and 403 both mean the application key is not, or is no longer, in the
    // bridge's whitelist. Which one arrives depends on firmware; treating them
    // alike means this driver does not have to know which.
    return status === 401 || status === 403
      ? {
          ok: false,
          error: authError(
            `${summary} — this bridge no longer accepts our application key. Pair again by pressing the link button.`,
            status,
          ),
        }
      : { ok: false, error: deviceError(summary, status) };
  }

  try {
    return { ok: true, value: JSON.parse(response.value.body) as unknown };
  } catch {
    // The bridge completed the request and sent something unparseable. Not
    // `contract` — that kind blames a plugin, and the plugin is not at fault.
    return {
      ok: false,
      error: deviceError(
        `${method} ${url} answered ${String(status)} with a body that is not JSON`,
      ),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Reading the responses                                                      */
/* -------------------------------------------------------------------------- */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pull `data` out of a CLIP v2 envelope.
 *
 * Every v2 response is `{"errors": [...], "data": [...]}`. A non-empty `errors`
 * alongside a 200 is possible — the bridge reports per-resource problems that
 * way — and is surfaced rather than ignored, because a silent partial success is
 * how a light quietly stops obeying a driver that believes it succeeded.
 */
export function readEnvelope(raw: unknown, what: string): Result<readonly unknown[]> {
  if (!isObject(raw)) {
    return { ok: false, error: deviceError(`${what} response was not a JSON object`) };
  }
  const errors = raw.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const detail = describeErrors(JSON.stringify(raw));
    return {
      ok: false,
      error: deviceError(
        `${what} reported ${String(errors.length)} error(s)` +
          (detail === undefined ? "" : `: ${detail}`),
      ),
    };
  }
  if (!Array.isArray(raw.data)) {
    return { ok: false, error: deviceError(`${what} response has no data array`) };
  }
  for (const [index, entry] of raw.data.entries()) {
    if (!isObject(entry)) {
      return {
        ok: false,
        error: deviceError(`${what} data[${String(index)}] is not an object`),
      };
    }
  }
  return { ok: true, value: raw.data as readonly unknown[] };
}

/** Lights from a `/clip/v2/resource/light` body, in the order the bridge gave. */
export function readLights(raw: unknown): Result<readonly WireLight[]> {
  const data = readEnvelope(raw, "light");
  if (!data.ok) return data;
  return { ok: true, value: data.value as readonly WireLight[] };
}

export function readDevices(raw: unknown): Result<readonly WireDevice[]> {
  const data = readEnvelope(raw, "device");
  if (!data.ok) return data;
  return { ok: true, value: data.value as readonly WireDevice[] };
}

/**
 * The one light a single-resource GET returns.
 *
 * `data` is still an array for `/resource/light/<id>`; it holds one entry. An
 * empty array means the light is gone — `device`, not `transport`, because the
 * request completed and the answer was "no such light".
 */
export function readOneLight(raw: unknown, id: string): Result<WireLight> {
  const lights = readLights(raw);
  if (!lights.ok) return lights;
  const light = lights.value[0];
  if (light === undefined) {
    return {
      ok: false,
      error: deviceError(
        `this bridge no longer has a light with id ${JSON.stringify(id)}`,
      ),
    };
  }
  return { ok: true, value: light };
}

/** The v1 `/api/config` body. Absent fields are normal, not an error. */
export function readBridgeConfig(raw: unknown): Result<WireBridgeConfig> {
  if (!isObject(raw)) {
    return { ok: false, error: deviceError("/api/config was not a JSON object") };
  }
  const text = (key: string) =>
    typeof raw[key] === "string" ? { [key]: raw[key] } : {};
  return {
    ok: true,
    value: {
      ...text("bridgeid"),
      ...text("name"),
      ...text("swversion"),
      ...text("apiversion"),
    },
  };
}
