import { useId } from "react";
import { Switch } from "radix-ui";

import "./controls.css";

export type ToggleProps = {
  readonly checked: boolean;
  /** Accessible name. Rendered, so it must read as a label rather than an id. */
  readonly label: string;
  readonly disabled?: boolean;
  /** Only to make the element addressable from outside; the label works without it. */
  readonly id?: string;
  onChange(next: boolean): void;
};

/**
 * On/off. The only control every device has.
 *
 * `checked` is whatever the store believes, which during a pending write is
 * what was *asked for* rather than what is confirmed. That is deliberate: a
 * switch that snapped back until the device replied would feel broken on a slow
 * light, and the card's status badge is where "not confirmed yet" is said.
 */
export function Toggle({ checked, label, disabled, id, onChange }: ToggleProps) {
  // A `<label>` needs something to point at, and the switch's accessible name
  // is that association — so an id is generated when the caller does not supply
  // one. Without this the control renders correctly and is anonymous to a
  // screen reader, which is the kind of bug that ships.
  const generated = useId();
  const switchId = id ?? generated;

  return (
    <div className="mk-control" data-disabled={disabled === true}>
      <label className="mk-control__label" htmlFor={switchId}>
        {label}
      </label>
      <Switch.Root
        id={switchId}
        className="mk-switch"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      >
        <Switch.Thumb className="mk-switch__thumb" />
      </Switch.Root>
      <span className="mk-control__value">{checked ? "On" : "Off"}</span>
    </div>
  );
}
