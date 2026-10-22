/**
 * The Elgato local HTTP API, as this driver uses it.
 *
 * Three endpoints on port 9123, plain HTTP, no authentication of any kind — a
 * Key Light will answer anyone who can reach it on the LAN. That is the whole
 * security model of the device, and the reason the manifest's allowlist is
 * pinned to `*.*.*.*:9123`: the grant this plugin holds cannot reach SSH on the
 * same host, because `monkideck-core` refuses a pattern's port mismatch (see
 * `core/src/acl.rs`).
 *
 * # Everything here returns `Result`, and a 404 is not an `Err`
 *
 * `ctx.http.request` returns `Ok` for any completed round-trip, including 500 —
 * only DNS, connect, timeout and TLS failures are `Err(transport)`. That split is
 * deliberate and is documented in the contract: only the driver knows what a
 * status means for its device. So this file is where an Elgato status becomes an
 * error kind, and it maps everything non-2xx to `device`, because a Key Light has
 * no authentication and therefore no 401 that would mean `auth`.
 *
 * # Timeouts are short on purpose
 *
 * The host defaults to 5 s and caps at 30 s. A light on the same LAN either
 * answers in milliseconds or is not there, and a 5 s wait holds a poll slot for a
 * device that is unplugged. Two seconds is generous for a LAN round-trip and
 * quick enough that an absent light is reported as offline promptly.
 */

import type { PluginContext, PluginError, Result } from "@monkideck/plugin-api";

export const ELGATO_PORT = 9123;
export const ACCESSORY_INFO_PATH = "/elgato/accessory-info";
export const LIGHTS_PATH = "/elgato/lights";

/** Generous for a LAN round-trip, short enough that an absent light is not a stall. */
export const REQUEST_TIMEOUT_MS = 2000;

/* -------------------------------------------------------------------------- */
/* Wire shapes                                                                */
/* -------------------------------------------------------------------------- */

/**
 * One light as the device reports it.
 *
 * Every field is optional because this is untrusted input off a network socket,
 * and because which fields appear is exactly what distinguishes the variants —
 * see `variants.ts`. `on` is `0 | 1`, not a boolean: the device speaks JSON
 * numbers here.
 */
export type WireLight = {
  readonly on?: number;
  /** Integer 0–100. */
  readonly brightness?: number;
  /** Integer mired, 143–344 on the Key Light family. */
  readonly temperature?: number;
  /** Degrees 0–360, Light Strip only. */
  readonly hue?: number;
  /** Percent 0–100, Light Strip only. */
  readonly saturation?: number;
};

export type WireLights = {
  readonly numberOfLights?: number;
  readonly lights?: readonly WireLight[];
};

export type WireAccessoryInfo = {
  readonly productName?: string;
  readonly displayName?: string;
  readonly serialNumber?: string;
  readonly firmwareVersion?: string;
};

/* -------------------------------------------------------------------------- */
/* Addressing                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Dotted-quad only, each octet 0–255.
 *
 * Hostnames are deliberately not accepted. A `.local` name needs mDNS, which is
 * a reserved-but-unimplemented capability in v0, and admitting arbitrary
 * hostnames would mean widening the manifest allowlist past `*.*.*.*:9123` — a
 * pattern that is tight precisely because it can only ever name an IPv4 host on
 * the light's own port. The config schema declares the same rule, so the two
 * cannot drift into disagreeing about what the user may type.
 */
const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * The same rule as a string, for the `configSchema` field the host compiles.
 *
 * Derived from the literal rather than written out again. Writing it twice means
 * writing `\\d` in the string form, and a single `\d` there is not a syntax
 * error — JavaScript drops the unknown escape, so the pattern silently becomes
 * `2-4d` and matches nothing that looks like an address. `.source` cannot make
 * that mistake, and the two provably cannot diverge.
 */
export const IPV4_PATTERN = IPV4.source;

export function isIpv4(value: string): boolean {
  return IPV4.test(value);
}

export function baseUrl(ip: string): string {
  return `http://${ip}:${String(ELGATO_PORT)}`;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

function deviceError(message: string, status?: number): PluginError {
  return {
    kind: "device",
    message,
    // The device answered, so this is not a connectivity problem to back off
    // from. A 500 might clear on its own, but nothing here can tell, and the
    // host treats `undefined` as "no opinion" rather than "yes".
    ...(status === undefined ? {} : { status }),
  };
}

/**
 * Reachable only if the host handed us a context without `http` despite the
 * manifest declaring it — which the loader refuses to do (`unbackedCapabilities`).
 * Kept because the contract types it as optional and a `TypeError` here would be
 * attributed to this driver rather than to the host that built the context.
 */
function noHttpCapability(): PluginError {
  return {
    kind: "contract",
    message: "the elgato driver was given a context with no http capability",
    retryable: false,
  };
}

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

async function send(
  ctx: PluginContext,
  method: "GET" | "PUT",
  url: string,
  body?: string,
): Promise<Result<unknown>> {
  if (!ctx.http) return { ok: false, error: noHttpCapability() };

  const response = await ctx.http.request({
    method,
    url,
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  // `transport` and `capability-denied` pass straight through: the host already
  // said what happened, and re-wrapping would lose the kind the coordinator
  // branches on.
  if (!response.ok) return response;

  const { status } = response.value;
  if (status < 200 || status >= 300) {
    return {
      ok: false,
      error: deviceError(`${method} ${url} answered ${String(status)}`, status),
    };
  }

  try {
    return { ok: true, value: JSON.parse(response.value.body) as unknown };
  } catch {
    // The device completed the request and sent something unparseable. Not
    // `contract` — that kind blames a plugin, and the plugin is not at fault.
    return {
      ok: false,
      error: deviceError(
        `${method} ${url} answered ${String(status)} with a body that is not JSON`,
      ),
    };
  }
}

export function getJson(ctx: PluginContext, url: string): Promise<Result<unknown>> {
  return send(ctx, "GET", url);
}

export function putJson(
  ctx: PluginContext,
  url: string,
  body: unknown,
): Promise<Result<unknown>> {
  return send(ctx, "PUT", url, JSON.stringify(body));
}

/* -------------------------------------------------------------------------- */
/* Reading the responses                                                      */
/* -------------------------------------------------------------------------- */

/** Narrow an `accessory-info` body. Absent fields are normal, not an error. */
export function readAccessoryInfo(raw: unknown): Result<WireAccessoryInfo> {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: deviceError("accessory-info was not a JSON object") };
  }
  const source = raw as Record<string, unknown>;
  const text = (key: string) =>
    typeof source[key] === "string" ? { [key]: source[key] } : {};

  return {
    ok: true,
    value: {
      ...text("productName"),
      ...text("displayName"),
      ...text("serialNumber"),
      ...text("firmwareVersion"),
    },
  };
}

/**
 * Narrow a `/elgato/lights` body to the array of lights.
 *
 * `numberOfLights` is ignored in favour of the array's actual length. The two
 * agree on real hardware; when they disagree, the array is the thing that has
 * the data, and trusting the count would mean indexing past the end.
 */
export function readLights(raw: unknown): Result<readonly WireLight[]> {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: deviceError("lights response was not a JSON object") };
  }
  const lights = (raw as { lights?: unknown }).lights;
  if (!Array.isArray(lights)) {
    return { ok: false, error: deviceError("lights response has no lights array") };
  }
  for (const [index, light] of lights.entries()) {
    if (typeof light !== "object" || light === null) {
      return {
        ok: false,
        error: deviceError(`lights[${String(index)}] is not an object`),
      };
    }
  }
  return { ok: true, value: lights as readonly WireLight[] };
}

/** Pull one light out by index, with a message that says what went wrong. */
export function lightAt(lights: readonly WireLight[], key: string): Result<WireLight> {
  const index = Number(key);
  if (!Number.isInteger(index) || index < 0) {
    return {
      ok: false,
      error: deviceError(`${JSON.stringify(key)} is not a light index`),
    };
  }
  const light = lights[index];
  if (light === undefined) {
    // A light that was there at `connect` and is not there now: the device was
    // replaced at that address, or reconfigured. `device`, not `transport` —
    // the request completed and the answer was "no such light".
    return {
      ok: false,
      error: deviceError(
        `this device reports ${String(lights.length)} light(s); index ${String(index)} is out of range`,
      ),
    };
  }
  return { ok: true, value: light };
}
