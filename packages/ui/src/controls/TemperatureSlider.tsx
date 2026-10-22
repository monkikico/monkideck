import { Slider } from "radix-ui";

import "./controls.css";
import { useSliderDraft } from "./slider-draft";

/**
 * 50 K per step.
 *
 * Fine enough that dragging feels continuous, coarse enough that the number
 * under the thumb is one a person would say out loud. Not derived from the
 * host's `kelvinStepAt`: that exists to decide whether a device's reply *agrees
 * with* what was asked, which is a reconciliation tolerance and not a UI
 * increment. Borrowing it here would couple the view to a rule that is allowed
 * to change for reasons the view has no stake in.
 */
const STEP_K = 50;

export type TemperatureSliderProps = {
  /** Kelvin. */
  readonly value: number;
  /** From `DeviceSupports.ct` — the device's own range, never a house default. */
  readonly minK: number;
  readonly maxK: number;
  readonly disabled?: boolean;
  onCommit(next: number): void;
};

/**
 * Colour temperature, in Kelvin, bounded by what the device says it can do.
 *
 * The bounds are props rather than constants because they are per-device: a
 * Key Light is 2900–7000 K, a Hue bulb 2000–6500 K, and a slider that offered
 * the union would let the user ask for something the device will silently clamp
 * — which then reads as the app losing the setting.
 */
export function TemperatureSlider({
  value,
  minK,
  maxK,
  disabled,
  onCommit,
}: TemperatureSliderProps) {
  const draft = useSliderDraft(value, onCommit);
  // Clamped for display: a device can report a value outside the range it
  // advertises, and Radix throws a thumb outside its own bounds rather than
  // rendering one.
  const kelvin = Math.min(maxK, Math.max(minK, Math.round(draft.shown)));

  return (
    <div className="mk-control" data-disabled={disabled === true}>
      <span className="mk-control__label">Temperature</span>
      <Slider.Root
        className="mk-slider mk-slider--temperature"
        value={[kelvin]}
        min={minK}
        max={maxK}
        step={STEP_K}
        {...(disabled === undefined ? {} : { disabled })}
        onValueChange={([next]) => {
          if (next !== undefined) draft.onChange(next);
        }}
        onValueCommit={([next]) => {
          if (next !== undefined) draft.onCommit(next);
        }}
      >
        <Slider.Track className="mk-slider__track">
          <Slider.Range className="mk-slider__range" />
        </Slider.Track>
        <Slider.Thumb
          className="mk-slider__thumb"
          aria-label="Colour temperature"
          aria-valuetext={`${String(kelvin)} kelvin`}
        />
      </Slider.Root>
      <span className="mk-control__value">{kelvin}K</span>
    </div>
  );
}
