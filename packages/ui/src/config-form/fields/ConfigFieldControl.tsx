/**
 * One field of a plugin-declared config form.
 *
 * # One component, not three
 *
 * `text`, `number` and `secret` differ by four attributes — input type, input
 * mode, the numeric bounds, and whether the browser may remember the value.
 * Everything else is the same label, help text, error region and ARIA wiring.
 * Three files would triple that boilerplate and give three places for the
 * accessibility plumbing to drift apart, which is the part most likely to be got
 * subtly wrong and least likely to be noticed.
 *
 * # The plugin supplies data; the host supplies every element
 *
 * A plugin contributes strings — a label, some help text, a placeholder — and
 * nothing else. There is no markup, no styling and no template anywhere in this
 * path, so a plugin cannot alter the shape of the page, escape the design
 * system, or reach the rest of the app. That is the whole reason
 * `config-schema.ts` chose a declarative schema over the Stream Deck SDK's
 * plugin-authored "Property Inspector" HTML.
 *
 * Everything a plugin supplies is rendered as **text content**, never as HTML;
 * `__tests__/no-plugin-markup.test.tsx` asserts the package contains no
 * `dangerouslySetInnerHTML` at all, so that stays true by construction rather
 * than by care.
 */

import { Label } from "radix-ui";
import type { ConfigField } from "@monkideck/plugin-api";

export type ConfigFieldControlProps = {
  readonly field: ConfigField;
  readonly value: string;
  /** Shown beneath the field and announced; `undefined` when the field is fine. */
  readonly error?: string;
  readonly disabled?: boolean;
  /** Stable prefix so ids are unique when two forms are on screen at once. */
  readonly idPrefix: string;
  onChange(value: string): void;
};

export function ConfigFieldControl({
  field,
  value,
  error,
  disabled,
  idPrefix,
  onChange,
}: ConfigFieldControlProps) {
  const id = `${idPrefix}-${field.key}`;
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;

  // Both, when both are present: a screen reader should get the explanation and
  // the problem, in that order, not one at the expense of the other.
  const describedBy =
    [field.help === undefined ? null : helpId, error === undefined ? null : errorId]
      .filter((one): one is string => one !== null)
      .join(" ") || undefined;

  const isNumber = field.kind === "number";
  const isSecret = field.kind === "secret";

  return (
    <div className="mk-field">
      <Label.Root className="mk-field__label" htmlFor={id}>
        {field.label}
        {field.required === true ? (
          <span className="mk-field__required" aria-hidden="true">
            {" *"}
          </span>
        ) : null}
      </Label.Root>

      <input
        id={id}
        className="mk-field__input"
        // `password` is the masking; the rest is about not leaving a copy
        // somewhere the contract promised it would not be.
        type={isSecret ? "password" : isNumber ? "number" : "text"}
        inputMode={isNumber ? "numeric" : undefined}
        value={value}
        disabled={disabled === true}
        required={field.required === true}
        // `new-password` rather than `off` for secrets: browsers widely ignore
        // `off` on password inputs and offer a saved credential anyway, which is
        // the one thing this field must not invite. For everything else `off` is
        // honoured and is what we want — a device address is not worth
        // remembering across apps.
        autoComplete={isSecret ? "new-password" : "off"}
        autoCorrect="off"
        spellCheck={false}
        {...(isNumber && field.kind === "number"
          ? {
              min: field.min,
              max: field.max,
              step: field.step,
            }
          : {})}
        {...(field.kind === "text" && field.placeholder !== undefined
          ? { placeholder: field.placeholder }
          : {})}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />

      {field.help === undefined ? null : (
        <p className="mk-field__help" id={helpId}>
          {field.help}
        </p>
      )}

      {error === undefined ? null : (
        // `role="alert"` rather than a live region on a wrapper: the element
        // appears when the error does, which is what makes it announce.
        <p className="mk-field__error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
