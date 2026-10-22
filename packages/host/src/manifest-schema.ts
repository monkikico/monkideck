/**
 * Manifest validation — the point where untrusted input becomes trusted.
 *
 * A manifest is a JSON file on disk that will, once plugins load at runtime,
 * have been written by someone else. Every capability the host grants is
 * granted *from this file*, so `as PluginManifest` is not validation, it is a
 * promise the compiler cannot keep. Everything below exists so that the promise
 * is checked instead.
 *
 * Validation lives here and not in `@monkideck/plugin-api` because the contract
 * package has zero dependencies by rule (CLAUDE.md invariant 1) and zod is a
 * dependency. That split is deliberate: the contract describes the shape, the
 * host enforces it.
 *
 * # Why every object is strict
 *
 * `z.strictObject` rejects unknown keys, which matters more here than it
 * usually does. Consider a manifest with a typo:
 *
 * ```json
 * { "capabilities": { "secrets": true, "htpp": { "hosts": [...] } } }
 * ```
 *
 * A permissive schema accepts this and grants no HTTP. The plugin then fails at
 * its first request with something that looks like a network problem, and the
 * author debugs the wrong thing. `manifest.ts` names this failure mode
 * explicitly — "a capability that appears to work but does not" — so unknown
 * keys are a hard error, and the message names the key.
 */

import { PLUGIN_API_VERSION, type PluginManifest } from "@monkideck/plugin-api";
import { z } from "zod";

/**
 * Plugin and driver ids are restricted to lowercase kebab-case.
 *
 * Not a style rule. The plugin id becomes the namespace prefix for the OS
 * keychain and the JSON store, so its charset is a security property: no dots,
 * no slashes, no colons means an id cannot contain a path separator, cannot
 * spell `..`, and cannot collide with the separators the host composes ids
 * with. Constraining the alphabet is cheaper and more durable than escaping
 * everything downstream.
 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const ID_MESSAGE =
  "must be lowercase letters, digits and hyphens only, starting with a letter or digit";

const idSchema = z.string().min(1).max(64).regex(ID_PATTERN, ID_MESSAGE);

/** `MAJOR.MINOR` exactly — see the compatibility policy in `checkApiVersion`. */
const apiVersionSchema = z
  .string()
  .regex(/^\d+\.\d+$/, 'must be "MAJOR.MINOR", e.g. "0.1" — no patch component');

const tlsPolicySchema = z.enum(["strict", "accept-invalid-cert"]);

const httpHostRuleSchema = z.strictObject({
  pattern: z.string().min(1).max(255),
  tls: tlsPolicySchema.optional(),
});

const capabilitiesSchema = z.strictObject({
  http: z
    .strictObject({
      // An empty allowlist grants nothing while looking like a grant, which is
      // the failure mode this file exists to prevent. Omit `http` instead.
      hosts: z.array(httpHostRuleSchema).min(1).max(32),
    })
    .optional(),
  secrets: z.boolean().optional(),
  store: z.boolean().optional(),
  // Structurally accepted so that the eventual implementation is additive, then
  // refused by policy below with an explanation. See `checkManifestPolicy`.
  mdns: z.strictObject({ serviceTypes: z.array(z.string().min(1)).min(1) }).optional(),
  // Accepted as `unknown` on purpose. The shape is v1's to decide (see the
  // contract), and taking *any* value means every spelling of a bluetooth
  // declaration — an object, `true`, `false`, `null` — reaches the refusal
  // below and is told why, instead of being told its type is wrong.
  //
  // Wider than the contract's `JsonValue` deliberately. The contract describes
  // a well-formed manifest, which has to survive JSON; this schema has to be
  // able to *see* whatever was actually written in order to refuse it, and the
  // input is `unknown`.
  //
  // `.optional()` is load-bearing: in zod v4 `z.unknown()` is a *required* key
  // that happens to accept `undefined`, so without it every manifest that does
  // not mention bluetooth is refused.
  bluetooth: z.unknown().optional(),
});

const contributesSchema = z.strictObject({
  drivers: z.array(idSchema).min(1).max(32).optional(),
});

const manifestSchema = z.strictObject({
  id: idSchema,
  apiVersion: apiVersionSchema,
  // Bounded because it is rendered: a megabyte of display name is a denial of
  // service on the renderer, not a cosmetic problem.
  displayName: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  contributes: contributesSchema,
  capabilities: capabilitiesSchema,
});

type ValidatedManifest = z.infer<typeof manifestSchema>;

export type ManifestParse =
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly reason: string };

/** Render zod issues as one line a human can act on without opening the schema. */
function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Rebuild the validated data as a `PluginManifest`, field by field.
 *
 * # Why not just return what zod parsed
 *
 * Because it does not typecheck, and the reason is worth knowing. Zod infers an
 * optional field as `description?: string | undefined`, while the contract —
 * compiled with `exactOptionalPropertyTypes` — declares `description?: string`,
 * meaning *absent, never explicitly undefined*. The two are not assignable, and
 * `as PluginManifest` would silence a real difference in a function whose entire
 * job is not to do that.
 *
 * Widening the contract to `?: string | undefined` was the alternative and was
 * rejected: a manifest comes from JSON, which has no `undefined`, so the exact
 * optional is the more truthful type and should not be blunted to suit a
 * validator's inference.
 *
 * The conversion turns out to earn its keep twice over, because it is also a
 * **field whitelist**. Only properties named here reach the trusted object, so a
 * field added to the schema but not wired through cannot silently become
 * something the host acts on — `mdns` and `bluetooth` are the live examples:
 * they validate, they are refused by policy, and they do not exist on the value
 * handed onward.
 */
function toManifest(data: ValidatedManifest): PluginManifest {
  const { http, secrets, store } = data.capabilities;
  return {
    id: data.id,
    apiVersion: data.apiVersion,
    displayName: data.displayName,
    ...(data.description === undefined ? {} : { description: data.description }),
    contributes: {
      ...(data.contributes.drivers === undefined
        ? {}
        : { drivers: data.contributes.drivers }),
    },
    capabilities: {
      ...(http === undefined
        ? {}
        : {
            http: {
              hosts: http.hosts.map((rule) => ({
                pattern: rule.pattern,
                ...(rule.tls === undefined ? {} : { tls: rule.tls }),
              })),
            },
          }),
      ...(secrets === undefined ? {} : { secrets }),
      ...(store === undefined ? {} : { store }),
    },
  };
}

/**
 * Validate a manifest read from disk.
 *
 * Takes `unknown` on purpose. Anything narrower would mean a cast happened
 * before the check, which is the bug this function exists to make impossible.
 */
export function parseManifest(input: unknown): ManifestParse {
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, reason: `invalid manifest — ${formatIssues(parsed.error)}` };
  }
  const policy = checkManifestPolicy(parsed.data);
  if (policy) return { ok: false, reason: policy };
  return { ok: true, manifest: toManifest(parsed.data) };
}

/**
 * Capability names that exist in order to be **refused by name**.
 *
 * A reserved slot is not politeness. `capabilities` is a strict object, so
 * without an entry here `bluetooth` is an unrecognised key and the author is
 * told they made a typo — for a capability the project fully intends to
 * support. The slot converts that into a date and a reason.
 *
 * Each entry pairs the name with what the author should do instead, or with why
 * there is nothing to do. The generic half of the message is shared; only this
 * half is worth writing per capability.
 */
const RESERVED_CAPABILITIES: readonly (readonly [name: string, explanation: string])[] =
  [
    [
      "mdns",
      "The manifest slot exists so discovery can be added later without a schema " +
        "change; granting nothing while appearing to grant something is worse than " +
        "refusing. Use manual address entry via configSchema instead.",
    ],
    [
      "bluetooth",
      "v0 reaches devices over the network only, and a Bluetooth device pairs to " +
        "this computer rather than serving an address — so it needs a transport in " +
        "monkideck-core, not just a manifest slot. That is v1. There is no v0 " +
        "substitute for a device with no network API.",
    ],
  ];

/**
 * Rules that are about *what MonkiDeck currently supports*, not about shape.
 *
 * Kept separate from the schema so each one can carry a real explanation. A zod
 * error saying `mdns: Invalid input` teaches nothing; "reserved and
 * unimplemented in v0" tells the author what to do.
 *
 * Runs on the validated data rather than on a `PluginManifest`, because it has
 * to be able to see the reserved capabilities — which `toManifest` deliberately
 * drops.
 */
function checkManifestPolicy(manifest: ValidatedManifest): string | null {
  for (const [name, explanation] of RESERVED_CAPABILITIES) {
    // Presence, not truthiness. `"bluetooth": false` is writable JSON, and a
    // truthiness test reads it as "not declared" — loading the plugin with the
    // capability silently absent, which is the same failure this refusal exists
    // to prevent, reached from the other side.
    if (name in manifest.capabilities) {
      return (
        `declares the \`${name}\` capability, which is reserved and ` +
        `unimplemented in v0. ${explanation}`
      );
    }
  }
  if (!manifest.contributes.drivers || manifest.contributes.drivers.length === 0) {
    return "contributes nothing — a plugin with no drivers has nothing to load";
  }
  const drivers = manifest.contributes.drivers;
  const duplicates = drivers.filter((id, index) => drivers.indexOf(id) !== index);
  if (duplicates.length > 0) {
    return `declares driver "${duplicates[0]}" more than once in contributes.drivers`;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* API version compatibility                                                  */
/* -------------------------------------------------------------------------- */

export type VersionCheck =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

function parseVersion(value: string): { major: number; minor: number } | null {
  const match = /^(\d+)\.(\d+)$/.exec(value);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * Enforce the compatibility policy declared in the contract's `version.ts`:
 *
 * - **MAJOR must match exactly.** A major bump means a field changed meaning or
 *   disappeared, so an older plugin is refused rather than left half-working.
 * - **The plugin's MINOR must be ≤ the host's.** Minor bumps are additive, so
 *   an older plugin is fine; a *newer* one may expect a field this host does not
 *   provide.
 *
 * Deliberately not a semver range check. Ranges express "compatible with", and
 * this policy is narrower and directional in a way `^` and `~` cannot say. A
 * range would also invite three-component versions, and the contract is
 * `MAJOR.MINOR` — the patch component has no meaning for a type-only package.
 */
export function checkApiVersion(
  declared: string,
  hostVersion: string = PLUGIN_API_VERSION,
): VersionCheck {
  const plugin = parseVersion(declared);
  if (!plugin) {
    return {
      ok: false,
      reason: `apiVersion "${declared}" is not "MAJOR.MINOR" — the contract has no patch component`,
    };
  }
  const host = parseVersion(hostVersion);
  if (!host) {
    // The host's own constant being malformed is a build error, not a plugin
    // problem, so it must not be reported as one.
    throw new Error(`host PLUGIN_API_VERSION "${hostVersion}" is malformed`);
  }

  if (plugin.major !== host.major) {
    return {
      ok: false,
      reason: `apiVersion ${declared} is incompatible with host ${hostVersion} — major versions must match exactly`,
    };
  }
  if (plugin.minor > host.minor) {
    return {
      ok: false,
      reason: `apiVersion ${declared} is newer than host ${hostVersion} — this plugin may expect contract fields this host does not provide`,
    };
  }
  return { ok: true };
}
