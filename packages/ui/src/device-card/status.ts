/**
 * How a device status is presented, in one table.
 *
 * # The union is repeated here on purpose
 *
 * `DeviceStatus` belongs to `@monkideck/host`, and `packages/ui` does not
 * depend on the host — the arrow runs the other way, and a view package that
 * imports the runtime it is rendered by is a view package that will eventually
 * call into it. So the vocabulary is restated.
 *
 * Restating a union invites drift, so it is not left to hope:
 * `__tests__/status-parity.test.ts` imports the host's type (tests may import
 * anything) and asserts the two are mutually assignable. Adding a status in the
 * host without adding it here fails to compile, which is exactly when it should.
 *
 * # Why a table rather than branches in the card
 *
 * Four of the seven statuses want the same treatment. Written as JSX branches
 * that similarity is invisible and the fifth one gets a slightly different
 * label by accident. Written as data, the card renders one row and the whole
 * vocabulary is reviewable in twenty lines.
 */

export type DeviceCardStatus =
  | "unknown"
  | "idle"
  | "pending"
  | "confirmed"
  | "reconciled-different"
  | "offline"
  | "faulted";

/** Which token pair a badge paints with. */
export type StatusTone = "neutral" | "ok" | "warn" | "danger";

export type StatusPresentation = {
  readonly label: string;
  readonly tone: StatusTone;
  /**
   * Can the user drive this device right now?
   *
   * `pending` stays **enabled**. A write in flight is not a reason to lock the
   * controls: on a slow bridge that is a second of dead UI, and the user's
   * second thought is as valid as their first. The host's revision counter is
   * what keeps a late reply from overwriting a newer intent, so nothing here
   * needs to prevent one.
   */
  readonly controllable: boolean;
  /** Show `error.message` beneath the controls. */
  readonly showsError: boolean;
};

export const STATUS_PRESENTATION: Readonly<
  Record<DeviceCardStatus, StatusPresentation>
> = {
  unknown: {
    label: "Not read yet",
    tone: "neutral",
    // Nothing has been read, so there is no state to render and a control
    // would be showing an invented value. One of only two that lock; `faulted`
    // is the other.
    controllable: false,
    showsError: false,
  },
  idle: { label: "Ready", tone: "neutral", controllable: true, showsError: false },
  pending: { label: "Applying…", tone: "warn", controllable: true, showsError: false },
  confirmed: { label: "Ready", tone: "ok", controllable: true, showsError: false },
  "reconciled-different": {
    // Not an error: the device is reachable and did something, just not exactly
    // what was asked. A light that clamps a value it cannot reach is normal
    // hardware behaviour, and calling it a fault would train the user to ignore
    // faults.
    label: "Device adjusted",
    tone: "warn",
    controllable: true,
    showsError: false,
  },
  offline: {
    label: "Offline",
    tone: "warn",
    // Deliberately still controllable: the light may be back before the next
    // poll, and locking the controls on a transient state means the user cannot
    // even try.
    controllable: true,
    showsError: true,
  },
  faulted: { label: "Error", tone: "danger", controllable: false, showsError: true },
};

/**
 * Does this device need registering again, rather than retrying?
 *
 * Mirrors the host's `needsReRegistration` for the device level, and draws the
 * same line: `auth` means the credential is gone or the device is not the one
 * that was registered, so no amount of retrying helps. Every other kind is
 * either transient or a bug, and offering "re-pair" for an unplugged light
 * sends the user across the room to do something that cannot work.
 */
export function needsReRegistration(errorKind: string | undefined): boolean {
  return errorKind === "auth";
}
