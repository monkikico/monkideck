/**
 * The step where the user does something physical and the host waits.
 *
 * # This component does not poll
 *
 * It renders. The retry loop — call `connect` every `pollIntervalMs` until it
 * stops answering `pending` or `timeoutMs` elapses — belongs to the coordinator
 * (plan task 14), for the same reason no plugin owns it: whoever drives the loop
 * must also own rate limiting, and there is exactly one of those.
 *
 * So the progress here is **presentation of state handed in**, and the numbers
 * come from `clampAwaitTimings`, which the coordinator uses too. A bar counting
 * to sixty seconds while the loop gives up at thirty is worse than no bar.
 *
 * # The reason text comes from the driver
 *
 * `ConnectOutcome.pending` carries a `reason` — "Waiting for the bridge's link
 * button" — and it is shown verbatim, as text. The host has no way to write that
 * sentence itself: it does not know what pairing looks like for a device it has
 * never heard of, which is the observation `config-schema.ts` is built on.
 */

import { Progress } from "radix-ui";

import "../theme/theme.css";

export type AwaitActionState = {
  readonly status: "waiting" | "timedOut";
  /** The driver's own `pending` reason. Shown verbatim. */
  readonly reason?: string;
  readonly elapsedMs: number;
};

export type AwaitActionStepProps = {
  readonly title: string;
  readonly instruction: string;
  /** Already clamped by `clampAwaitTimings`. */
  readonly timeoutMs: number;
  readonly state: AwaitActionState;
  onCancel?(): void;
  onRetry?(): void;
};

function secondsLeft(timeoutMs: number, elapsedMs: number): number {
  return Math.max(0, Math.ceil((timeoutMs - elapsedMs) / 1000));
}

export function AwaitActionStep({
  title,
  instruction,
  timeoutMs,
  state,
  onCancel,
  onRetry,
}: AwaitActionStepProps) {
  const timedOut = state.status === "timedOut";
  const percent =
    timeoutMs <= 0
      ? 100
      : Math.min(100, Math.round((state.elapsedMs / timeoutMs) * 100));

  return (
    <div className="mk-await">
      <h2 className="mk-await__title">{title}</h2>

      {/* The imperative sentence, which is the only instruction the user has. */}
      <p className="mk-await__instruction">{instruction}</p>

      {timedOut ? (
        <>
          <p className="mk-await__timeout" role="alert">
            Nobody pressed it in time. Nothing was changed — try again when you are next
            at the device.
          </p>
          {onRetry === undefined ? null : (
            <button type="button" className="mk-button" onClick={onRetry}>
              Try again
            </button>
          )}
        </>
      ) : (
        <>
          <Progress.Root
            className="mk-progress"
            value={percent}
            max={100}
            // Radix puts `role="progressbar"` here; the accessible name has to
            // come with it or a screen reader announces a bare percentage.
            aria-label="Time remaining to confirm on the device"
          >
            <Progress.Indicator
              className="mk-progress__indicator"
              style={{ transform: `translateX(-${String(100 - percent)}%)` }}
            />
          </Progress.Root>

          <p className="mk-await__status">
            {/* Polite, not assertive: this updates every couple of seconds and
                interrupting the user on each tick would be hostile. */}
            <span aria-live="polite">
              {state.reason ?? "Waiting"} —{" "}
              {String(secondsLeft(timeoutMs, state.elapsedMs))}s left
            </span>
          </p>
        </>
      )}

      {onCancel === undefined ? null : (
        <button type="button" className="mk-button mk-button--quiet" onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
  );
}
