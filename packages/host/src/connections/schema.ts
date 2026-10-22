/**
 * What a saved connection is, and what it deliberately is not.
 *
 * A user registers a Hue bridge once. Closing the app must not mean walking back
 * to the bridge and pressing the link button again — so the registration is
 * written down, and this is the shape of what is written.
 *
 * # It carries no transport-specific field
 *
 * There is no `host`, no `ip`, no `address`. `config` is whatever the plugin's
 * own `ConfigSchema` collected, opaque to the host, interpreted only by the
 * driver that declared the schema.
 *
 * That is not tidiness. The moment a record has an `ip` column, a device that is
 * not reachable by address cannot be saved — and the v1 plan is Bluetooth. An
 * opaque config means a Bluetooth connection storing a device handle fits with
 * no migration and no change here.
 *
 * # It never carries a secret
 *
 * `splitValues` in `packages/ui` returns `values` and `secrets` as separate
 * objects, and a secret never enters `values`. So this type inherits the
 * property rather than restating it — the only way a credential reaches this
 * file is if somebody puts it there deliberately. Secrets go to the keychain;
 * see `store.ts`.
 *
 * # The `id` is host-minted, and the driver's `connectionId` is not it
 *
 * A driver invents its `connectionId` **at connect time** — Hue uses the bridge
 * ID, Elgato uses the address — so before connecting there is nothing to key on.
 * More importantly, both of those can change: a bridge keeps its ID but a Key
 * Light's address moves with DHCP. Persisting the driver's id as the identity
 * would make a moved light read as a different device and lose whatever the user
 * had named it.
 *
 * So the host mints its own id, once, and the driver's `connectionId` stays a
 * runtime value discovered on every connect.
 *
 * # It is versioned from the first commit
 *
 * A file with no version field is the thing that makes the first migration
 * guesswork. There is nothing to migrate yet; the field exists so that there
 * never has to be a guess.
 */

import { z } from "zod";

import type { JsonValue } from "@monkideck/plugin-api";

import { findSerialisationProblem } from "../boundary.js";

/** The key the whole list lives under in the host namespace. */
export const CONNECTIONS_KEY = "connections";

/** Bumped only when the record shape changes incompatibly. */
export const SCHEMA_VERSION = 1;

/**
 * A registered connection, as written to disk.
 *
 * `label` is the user's name for it and defaults to something the driver
 * supplied; it is display text and nothing keys on it.
 */
export type StoredConnection = {
  readonly id: string;
  readonly pluginId: string;
  readonly driverId: string;
  readonly label: string;
  /**
   * Opaque to the host. Exactly what the plugin's schema collected.
   *
   * `JsonValue` rather than `unknown`: the host cannot know what these keys
   * *mean*, but it can and must know the object is serialisable, because it is
   * about to be handed straight to `driver.connect` and back across IPC. That
   * check is `findSerialisationProblem`, the same one `checkBoundaryPayload`
   * uses on every other payload crossing this boundary.
   */
  readonly config: Readonly<Record<string, JsonValue>>;
};

export type ConnectionsFile = {
  readonly version: number;
  readonly connections: readonly StoredConnection[];
};

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Every field is the host's own and checked strictly — except `config`, which is
 * only required to be an object.
 *
 * The host cannot know a plugin's config shape and must not pretend to; that is
 * the whole point of it being opaque. What it *can* check is that the object is
 * JSON, and that happens separately in `parseConnections`, because zod would
 * need a recursive schema to say it and `findSerialisationProblem` already
 * says it — with a path to the offending value, which zod would not give here.
 */
const storedConnectionSchema = z.object({
  id: z.string().min(1),
  pluginId: z.string().min(1),
  driverId: z.string().min(1),
  label: z.string(),
  config: z.record(z.string(), z.unknown()),
});

const fileSchema = z.object({
  version: z.number().int().positive(),
  connections: z.array(z.unknown()),
});

export type RejectedRecord = {
  /** Position in the stored array, so a message can say *which* one. */
  readonly index: number;
  readonly reason: string;
};

export type ParsedConnections = {
  readonly connections: readonly StoredConnection[];
  /**
   * Records that could not be read.
   *
   * Kept rather than dropped. A plugin downgrade can leave a record this version
   * cannot parse, and silently discarding it looks exactly like the app losing
   * the user's device for no reason.
   */
  readonly rejected: readonly RejectedRecord[];
};

export type ParseOutcome =
  | { readonly ok: true; readonly value: ParsedConnections }
  | { readonly ok: false; readonly reason: string };

/**
 * Read the stored file.
 *
 * Absent is not an error — that is the first-run state, and it returns an empty
 * list.
 *
 * A file from a **newer** version is refused outright rather than parsed
 * leniently. Reading what it can and then writing the result back would quietly
 * delete whatever the newer version added, which is the one failure a user
 * cannot recover from. Refusing leaves the file intact.
 */
export function parseConnections(raw: unknown): ParseOutcome {
  if (raw === null || raw === undefined) {
    return { ok: true, value: { connections: [], rejected: [] } };
  }

  const file = fileSchema.safeParse(raw);
  if (!file.success) {
    return {
      ok: false,
      reason: `the stored connection list is not in a shape this version understands: ${file.error.issues[0]?.message ?? "unknown"}`,
    };
  }

  if (file.data.version > SCHEMA_VERSION) {
    return {
      ok: false,
      reason:
        `the stored connection list is version ${String(file.data.version)} and this build understands ` +
        `${String(SCHEMA_VERSION)}. It was written by a newer version of MonkiDeck; ` +
        "nothing has been changed. Update, or remove the file to start over.",
    };
  }

  const connections: StoredConnection[] = [];
  const rejected: RejectedRecord[] = [];
  const seen = new Set<string>();

  for (const [index, entry] of file.data.connections.entries()) {
    const parsed = storedConnectionSchema.safeParse(entry);
    if (!parsed.success) {
      rejected.push({
        index,
        reason: parsed.error.issues[0]?.message ?? "does not match the record shape",
      });
      continue;
    }
    const problem = findSerialisationProblem(parsed.data.config);
    if (problem !== null) {
      // Reachable if the file was hand-edited, or written by something that is
      // not this code. A driver handed a non-JSON config would fail somewhere
      // far from the cause.
      rejected.push({
        index,
        reason: `config is not serialisable: ${problem.problem} (at ${problem.path})`,
      });
      continue;
    }

    if (seen.has(parsed.data.id)) {
      // Two records claiming one id would make "remove" ambiguous. Keeping the
      // first is arbitrary but stable; reporting the second is the useful part.
      rejected.push({ index, reason: `duplicate connection id ${parsed.data.id}` });
      continue;
    }
    seen.add(parsed.data.id);
    connections.push({
      ...parsed.data,
      // Narrowed by the check above, not asserted blindly.
      config: parsed.data.config as Readonly<Record<string, JsonValue>>,
    });
  }

  return { ok: true, value: { connections, rejected } };
}

/** The file as written. Always stamped with this build's version. */
export function toFile(connections: readonly StoredConnection[]): ConnectionsFile {
  return { version: SCHEMA_VERSION, connections };
}
