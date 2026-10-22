import { Slider } from "radix-ui";

import "./controls.css";
import { useSliderDraft } from "./slider-draft";

/**
 * Percent, not 0–1, is what the slider actually moves in.
 *
 * `LightState.brightness` is 0–1 because the contract normalises it, but a
 * slider stepping in hundredths of a unit is a slider with 101 stops and a
 * label nobody can read. Converting at the edge keeps the contract normalised
 * and the control legible, and integer steps mean the value shown is exactly
 * the value sent — no rounding surprises between the label and the device.
 */
const STEPS = 100;

export type BrightnessSliderProps = {
  /** 0–1, from `LightState`. */
  readonly value: number;
  readonly disabled?: boolean;
  readonly label?: string;
  /** Called once per interaction, with a 0–1 value. */
  onCommit(next: number): void;
};

export function BrightnessSlider({
  value,
  disabled,
  label = "Brightness",
  onCommit,
}: BrightnessSliderProps) {
  const draft = useSliderDraft(value, onCommit);
  const percent = Math.round(draft.shown * STEPS);

  return (
    <div className="mk-control" data-disabled={disabled === true}>
      <span className="mk-control__label">{label}</span>
      <Slider.Root
        className="mk-slider"
        value={[percent]}
        min={0}
        max={STEPS}
        step={1}
        {...(disabled === undefined ? {} : { disabled })}
        onValueChange={([next]) => {
          if (next !== undefined) draft.onChange(next / STEPS);
        }}
        onValueCommit={([next]) => {
          if (next !== undefined) draft.onCommit(next / STEPS);
        }}
      >
        <Slider.Track className="mk-slider__track">
          <Slider.Range className="mk-slider__range" />
        </Slider.Track>
        {/* Radix puts role="slider" on the thumb, so the accessible name and
            the value text belong there rather than on the root. */}
        <Slider.Thumb
          className="mk-slider__thumb"
          aria-label={label}
          aria-valuetext={`${String(percent)} percent`}
        />
      </Slider.Root>
      <span className="mk-control__value">{percent}%</span>
    </div>
  );
}
