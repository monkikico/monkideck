/**
 * Declarative connection setup: the plugin describes *what to ask*, the host
 * decides *how it looks*.
 *
 * # Why not let the plugin ship its own UI
 *
 * The Stream Deck SDK gives each action a "Property Inspector" — an HTML page
 * supplied by the plugin. Its underlying insight is right and worth keeping:
 * the host cannot know what pairing looks like, because "type an IP address"
 * and "press the button on your bridge while I poll" have nothing in common.
 *
 * The implementation is wrong for MonkiDeck, though, and increasingly wrong the
 * closer plugins get to being loadable at runtime:
 *
 * - Plugin-authored HTML needs a UI sandbox, or a plugin can reach the rest of
 *   the app.
 * - It escapes the design system, so every plugin looks slightly different.
 * - It cannot be tested without rendering a plugin's markup.
 *
 * A declarative schema keeps the insight and drops the cost. The host renders
 * these descriptors with its own Radix components, so a plugin literally cannot
 * break the visual language, no sandbox is required, and `packages/ui` can be
 * tested against schemas instead of markup.
 */

import type { JsonValue } from "./json.js";

type FieldBase = {
  /** Key this field's value takes in the config object. */
  readonly key: string;
  readonly label: string;
  /** Shown beneath the field. Explain the *why*, not the format. */
  readonly help?: string;
  readonly required?: boolean;
};

export type ConfigField =
  | (FieldBase & {
      readonly kind: "text";
      readonly placeholder?: string;
      /** Serialised regex source. The host compiles and applies it. */
      readonly pattern?: string;
      /** Message shown when `pattern` fails. Required if `pattern` is set. */
      readonly patternMessage?: string;
    })
  | (FieldBase & {
      readonly kind: "number";
      readonly min?: number;
      readonly max?: number;
      readonly step?: number;
    })
  | (FieldBase & {
      /**
       * Masked on entry, written straight to the keychain via
       * `ctx.secrets`, and never placed in the config object or the store.
       *
       * The host keeps a secret field's value out of `connect`'s config
       * argument entirely, so a plugin cannot accidentally persist it.
       */
      readonly kind: "secret";
    });

/** A page of fields the user fills in. */
export type ConfigFormStep = {
  readonly kind: "form";
  readonly title: string;
  readonly description?: string;
  readonly fields: readonly ConfigField[];
};

/**
 * A step where the user does something physical and the host waits.
 *
 * This is what replaces a timer capability. The host repeatedly calls
 * `connect` with the config gathered so far, on `pollIntervalMs`, until it
 * returns something other than `pending` or `timeoutMs` elapses. The plugin
 * never schedules anything; it just answers "not yet" when asked.
 *
 * Built for the Hue link button, and general enough for any confirm-on-device
 * pairing flow.
 */
export type ConfigAwaitActionStep = {
  readonly kind: "awaitAction";
  readonly title: string;
  /** Imperative instruction, e.g. "Press the round button on your bridge." */
  readonly instruction: string;
  readonly pollIntervalMs: number;
  /** Host clamps this; a pairing flow may not hang indefinitely. */
  readonly timeoutMs: number;
};

export type ConfigStep = ConfigFormStep | ConfigAwaitActionStep;

export type ConfigSchema = {
  readonly steps: readonly ConfigStep[];
};

/**
 * Values collected from the schema, keyed by field `key`.
 *
 * Secret fields are **absent** — they go to the keychain, not here. A driver
 * reads them back through `ctx.secrets`.
 */
export type ConnectionConfig = { readonly [key: string]: JsonValue };
