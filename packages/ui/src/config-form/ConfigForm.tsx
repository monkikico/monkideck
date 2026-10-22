/**
 * The host's renderer for a plugin-declared `ConfigSchema`.
 *
 * A plugin says *what to ask*; this decides *how it looks*. Read
 * `plugin-api/src/config-schema.ts` for why that split exists — briefly, the
 * Stream Deck SDK's plugin-authored HTML has the right insight (the host cannot
 * know what pairing looks like) and the wrong implementation (plugin markup
 * needs a sandbox, escapes the design system, and cannot be tested without
 * rendering a plugin's DOM).
 *
 * # It is controlled on `stepIndex`, and that is the important decision
 *
 * Advancing through a schema is not a UI concern. Deciding whether a form step
 * succeeded means calling `connect`; deciding whether an `awaitAction` step is
 * done means polling `connect` on an interval until it stops answering
 * `pending`. Both belong to the coordinator (plan task 14), because whoever
 * drives that loop must also own rate limiting.
 *
 * A renderer that owned the step index would have to own `connect` too, and
 * then this package would depend on the transport. So the caller says which step
 * to show and gets told when one is completed. What is left here is rendering,
 * validation and accessibility — which is testable with no transport at all.
 *
 * # It never learns which plugin it is rendering
 *
 * There is no `pluginId` prop, and there is no branch anywhere on which plugin a
 * schema came from — `__tests__/no-plugin-markup.test.tsx` asserts the string
 * does not appear in the package. The moment a renderer can ask, someone
 * eventually writes `if (pluginId === "hue")`, and the plugin list is hardcoded
 * into the view layer. That is the specific thing this design exists to prevent.
 */

import { useState } from "react";
import type { ConfigFormStep, ConfigSchema } from "@monkideck/plugin-api";

import { AwaitActionStep, type AwaitActionState } from "./AwaitActionStep";
import { ConfigFieldControl } from "./fields/ConfigFieldControl";
import {
  clampAwaitTimings,
  splitValues,
  validateStep,
  type SplitValues,
} from "./validate";
import "../theme/theme.css";
import "./config-form.css";

export type { AwaitActionState };

export type ConfigFormProps = {
  readonly schema: ConfigSchema;
  /** Which step to show. Controlled — see the header. */
  readonly stepIndex: number;
  /** Seeds the fields, so going back to a step does not lose what was typed. */
  readonly initialValues?: Readonly<Record<string, string>>;
  /** Step-level problem, usually a failed `connect`. Shown above the actions. */
  readonly stepError?: string;
  /** Required when the current step is an `awaitAction`. */
  readonly awaitState?: AwaitActionState;
  readonly busy?: boolean;
  readonly submitLabel?: string;
  /** Unique per rendered form, so two on one screen do not share element ids. */
  readonly idPrefix?: string;
  onSubmitStep(split: SplitValues): void;
  onCancel?(): void;
  onRetry?(): void;
};

export function ConfigForm({
  schema,
  stepIndex,
  initialValues,
  stepError,
  awaitState,
  busy,
  submitLabel,
  idPrefix = "config",
  onSubmitStep,
  onCancel,
  onRetry,
}: ConfigFormProps) {
  const step = schema.steps[stepIndex];

  if (step === undefined) {
    // A schema with no steps is a plugin bug, and an out-of-range index is a
    // caller bug. Neither should render a blank panel with no explanation.
    return (
      <div className="mk-config" role="alert">
        <p className="mk-config__error">
          This connection has no step {String(stepIndex + 1)} to show.
        </p>
      </div>
    );
  }

  if (step.kind === "awaitAction") {
    const timings = clampAwaitTimings(step);
    return (
      <div className="mk-config">
        <AwaitActionStep
          title={step.title}
          instruction={step.instruction}
          timeoutMs={timings.timeoutMs}
          state={awaitState ?? { status: "waiting", elapsedMs: 0 }}
          {...(onCancel === undefined ? {} : { onCancel })}
          {...(onRetry === undefined ? {} : { onRetry })}
        />
        {stepError === undefined ? null : (
          <p className="mk-config__error" role="alert">
            {stepError}
          </p>
        )}
      </div>
    );
  }

  return (
    // Keyed on the step, so moving between steps resets the field state without
    // an effect that has to remember to run.
    <FormStep
      key={`${idPrefix}-${String(stepIndex)}`}
      step={step}
      idPrefix={`${idPrefix}-${String(stepIndex)}`}
      {...(initialValues === undefined ? {} : { initialValues })}
      {...(stepError === undefined ? {} : { stepError })}
      {...(busy === undefined ? {} : { busy })}
      {...(submitLabel === undefined ? {} : { submitLabel })}
      onSubmitStep={onSubmitStep}
      {...(onCancel === undefined ? {} : { onCancel })}
    />
  );
}

type FormStepProps = {
  readonly step: ConfigFormStep;
  readonly idPrefix: string;
  readonly initialValues?: Readonly<Record<string, string>>;
  readonly stepError?: string;
  readonly busy?: boolean;
  readonly submitLabel?: string;
  onSubmitStep(split: SplitValues): void;
  onCancel?(): void;
};

function FormStep({
  step,
  idPrefix,
  initialValues,
  stepError,
  busy,
  submitLabel,
  onSubmitStep,
  onCancel,
}: FormStepProps) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const seeded: Record<string, string> = {};
    for (const field of step.fields) {
      // A secret is deliberately never seeded, even if the caller offers one.
      // The contract keeps secret values out of the config object entirely, so
      // there is nothing legitimate to seed from — and re-displaying a stored
      // credential is how one ends up copied somewhere it should not be.
      if (field.kind === "secret") continue;
      const value = initialValues?.[field.key];
      if (value !== undefined) seeded[field.key] = value;
    }
    return seeded;
  });
  const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const found = validateStep(step, values);
    if (found.length > 0) {
      setProblems(Object.fromEntries(found.map((one) => [one.key, one.message])));
      return;
    }
    setProblems({});
    onSubmitStep(splitValues(step, values));
  };

  return (
    // A real `<form>`: Enter submits, which is what anyone typing an IP address
    // expects, and `noValidate` because the browser's own bubbles cannot say
    // what a plugin's `patternMessage` says.
    <form className="mk-config" onSubmit={submit} noValidate>
      <h2 className="mk-config__title">{step.title}</h2>
      {step.description === undefined ? null : (
        <p className="mk-config__description">{step.description}</p>
      )}

      {step.fields.map((field) => (
        <ConfigFieldControl
          key={field.key}
          field={field}
          idPrefix={idPrefix}
          value={values[field.key] ?? ""}
          {...(problems[field.key] === undefined
            ? {}
            : { error: problems[field.key] as string })}
          {...(busy === undefined ? {} : { disabled: busy })}
          onChange={(next) => {
            setValues((previous) => ({ ...previous, [field.key]: next }));
            // Clear this field's problem as it is edited. Leaving it would keep
            // shouting about a value the user is in the middle of fixing.
            setProblems((previous) => {
              if (previous[field.key] === undefined) return previous;
              const { [field.key]: _cleared, ...rest } = previous;
              return rest;
            });
          }}
        />
      ))}

      {stepError === undefined ? null : (
        <p className="mk-config__error" role="alert">
          {stepError}
        </p>
      )}

      <div className="mk-config__actions">
        {onCancel === undefined ? null : (
          <button
            type="button"
            className="mk-button mk-button--quiet"
            onClick={onCancel}
            disabled={busy === true}
          >
            Cancel
          </button>
        )}
        <button type="submit" className="mk-button" disabled={busy === true}>
          {busy === true ? "Connecting…" : (submitLabel ?? "Continue")}
        </button>
      </div>
    </form>
  );
}
