/**
 * The connect/poll loop `ConfigForm` was written to be driven by.
 *
 * Task 12 built the form and deliberately stopped there: it is controlled on
 * `stepIndex` and has no idea what a driver is. This is the other half — the
 * thing that walks the steps, calls `connect`, and keeps calling it while the
 * user is standing at their bridge with a finger on the link button.
 *
 * # Why `connect` is called in a loop at all
 *
 * Because that is the contract. A driver that needs physical confirmation
 * returns `{ status: "pending", reason }` and says nothing more; there is no
 * callback and no subscription, and `DriverPlugin.connect` is documented as
 * safe to call repeatedly with the same config. The host asks again until the
 * device says yes or the window closes.
 *
 * # Where the timings come from
 *
 * The plugin's own `awaitAction` step, clamped by `clampAwaitTimings` — the
 * host's clamp, not the plugin's number. A driver asking to be polled every
 * 10 ms for an hour is not malice, it is a typo, and the clamp means the host
 * never has to decide which.
 *
 * # One attempt at a time
 *
 * The loop awaits each attempt before scheduling the next, rather than firing
 * on an interval. An interval shorter than a slow `connect` stacks requests on
 * a bridge that tolerates about ten a second, and the overlap gets worse the
 * slower the device is — exactly backwards.
 *
 * # An error is not a timeout
 *
 * `AwaitActionStep` offers "Try again" only when it has timed out, and its
 * timeout copy says nobody pressed the button. So a `connect` that *fails*
 * during the wait — an unreachable address, a refused certificate — does not
 * become a fake timeout. It sends the user back to the last form step with the
 * driver's message attached, which is both truthful and the screen where the
 * thing they need to change actually is.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  ConfigSchema,
  DriverDevice,
  DriverPlugin,
  JsonValue,
} from "@monkideck/plugin-api";
import type { ConnectionsStore } from "@monkideck/host";
import {
  clampAwaitTimings,
  type AwaitActionState,
  type SplitValues,
} from "@monkideck/ui";

/** What the user picked from the "add a connection" list. */
export type RegistrationTarget = {
  readonly pluginId: string;
  readonly driverId: string;
  readonly displayName: string;
  readonly driver: DriverPlugin;
};

export type Registration = {
  readonly schema: ConfigSchema;
  readonly stepIndex: number;
  readonly busy: boolean;
  readonly stepError?: string;
  /** Present only while the current step is an `awaitAction`. */
  readonly awaitState?: AwaitActionState;
  submitStep(split: SplitValues): void;
  retry(): void;
};

/** What `connect` returned, forwarded so the panel needs no second round trip. */
export type Connected = {
  readonly connectionId: string;
  readonly devices: readonly DriverDevice[];
  readonly target: RegistrationTarget;
};

export type RegistrationOptions = {
  readonly connections: ConnectionsStore;
  onConnected(connected: Connected): void;
};

type Phase = "form" | "connecting" | "awaiting" | "timedOut";

/** What one `connect` produced, in the three shapes the loop cares about. */
type Attempt = "pending" | "done" | "failed";

const awaitStepIndex = (schema: ConfigSchema): number =>
  schema.steps.findIndex((step) => step.kind === "awaitAction");

const lastFormStepIndex = (schema: ConfigSchema): number =>
  schema.steps.reduce((last, step, index) => (step.kind === "form" ? index : last), 0);

export function useRegistration(
  target: RegistrationTarget,
  options: RegistrationOptions,
): Registration {
  const schema = target.driver.configSchema;

  const [stepIndex, setStepIndex] = useState(0);
  const [phase, setPhase] = useState<Phase>("form");
  const [stepError, setStepError] = useState<string | undefined>(undefined);
  const [reason, setReason] = useState<string | undefined>(undefined);
  const [elapsedMs, setElapsedMs] = useState(0);

  // Accumulated across steps. Refs rather than state: nothing renders from
  // them, and a `setState` here would restart the polling effect mid-wait.
  const values = useRef<Record<string, JsonValue>>({});
  const secrets = useRef<Record<string, string>>({});

  const { connections, onConnected } = options;

  const attempt = useCallback(async (): Promise<Attempt> => {
    const config = values.current;
    const result = await target.driver.connect(config);

    if (!result.ok) {
      setStepError(result.error.message);
      return "failed";
    }

    if (result.value.status === "pending") {
      setReason(result.value.reason);
      return "pending";
    }

    const saved = await connections.add({
      pluginId: target.pluginId,
      driverId: target.driverId,
      label: target.displayName,
      config,
      secrets: secrets.current,
    });
    if (!saved.ok) {
      // The device connected and the record did not save. Saying so plainly
      // matters: the light will work until the app restarts, and a silent
      // success here becomes a bug report about connections vanishing
      // overnight.
      setStepError(
        `Connected, but the connection could not be saved: ${saved.error.message}`,
      );
      return "failed";
    }

    onConnected({
      connectionId: result.value.connectionId,
      devices: result.value.devices,
      target,
    });
    return "done";
  }, [connections, onConnected, target]);

  /**
   * The loop reads the *latest* attempt through a ref rather than closing over
   * it. Without this the polling effect lists `attempt` as a dependency, and
   * `attempt` changes identity whenever the caller re-renders — so a wait for a
   * link button would restart, and its countdown with it, every time anything
   * on the screen moved.
   */
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;

  const beginConnecting = useCallback(() => {
    setStepError(undefined);
    setReason(undefined);
    setElapsedMs(0);
    const waiting = awaitStepIndex(schema);
    if (waiting !== -1) setStepIndex(waiting);
    setPhase(waiting === -1 ? "connecting" : "awaiting");
  }, [schema]);

  const submitStep = useCallback(
    (split: SplitValues) => {
      values.current = { ...values.current, ...split.values };
      secrets.current = { ...secrets.current, ...split.secrets };
      setStepError(undefined);

      const nextForm = schema.steps.findIndex(
        (step, index) => index > stepIndex && step.kind === "form",
      );
      if (nextForm !== -1) {
        setStepIndex(nextForm);
        return;
      }

      // No more questions: connect. Move to the awaitAction step first when the
      // schema has one, so the instruction is on screen *before* the first
      // attempt rather than after it comes back pending.
      beginConnecting();
    },
    [beginConnecting, schema, stepIndex],
  );

  /** Where a failure sends the user: back to the question they can change. */
  const failBackToForm = useCallback(() => {
    setStepIndex(lastFormStepIndex(schema));
    setPhase("form");
  }, [schema]);

  // A single attempt, for a schema with no awaitAction step.
  useEffect(() => {
    if (phase !== "connecting") return;
    let cancelled = false;
    void attemptRef.current().then((outcome) => {
      if (cancelled || outcome === "done") return;
      setPhase("form");
    });
    return () => {
      cancelled = true;
    };
  }, [phase]);

  // The wait: attempt, pause, attempt, until the device agrees or time runs out.
  useEffect(() => {
    if (phase !== "awaiting") return;

    const step = schema.steps[awaitStepIndex(schema)];
    if (step?.kind !== "awaitAction") return;
    const timings = clampAwaitTimings(step);

    let cancelled = false;
    const startedAt = Date.now();

    // Separate from the attempt loop so the countdown moves smoothly even when
    // the poll interval is two seconds.
    const ticker = setInterval(() => {
      if (!cancelled) setElapsedMs(Date.now() - startedAt);
    }, 250);

    const run = async () => {
      for (;;) {
        const outcome = await attemptRef.current();
        if (cancelled) return;
        if (outcome === "done") return;
        if (outcome === "failed") {
          failBackToForm();
          return;
        }
        if (Date.now() - startedAt >= timings.timeoutMs) {
          setPhase("timedOut");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, timings.pollIntervalMs));
        if (cancelled) return;
      }
    };
    void run();

    return () => {
      cancelled = true;
      clearInterval(ticker);
    };
  }, [phase, schema, failBackToForm]);

  const onAwaitStep = schema.steps[stepIndex]?.kind === "awaitAction";

  return {
    schema,
    stepIndex,
    busy: phase === "connecting" || phase === "awaiting",
    ...(stepError === undefined ? {} : { stepError }),
    ...(onAwaitStep
      ? {
          awaitState: {
            status: phase === "timedOut" ? ("timedOut" as const) : ("waiting" as const),
            ...(reason === undefined ? {} : { reason }),
            elapsedMs,
          },
        }
      : {}),
    submitStep,
    retry: beginConnecting,
  };
}
