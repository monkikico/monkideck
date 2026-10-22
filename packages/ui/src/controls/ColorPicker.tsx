import type { CSSProperties } from "react";
import { Slider } from "radix-ui";

import "./controls.css";
import { useSliderDraft } from "./slider-draft";

/**
 * HSV to CSS `hsl()`, exactly.
 *
 * The browser has no `hsv()`, and the two models are not interchangeable —
 * `hsl(210 60% 100%)` is white, `hsv(210, 0.6, 1)` is a light blue. The
 * conversion is closed-form, so this is a formula rather than an approximation:
 * lightness is the midpoint of the value range, and saturation is rescaled
 * against whichever side of the midpoint is shorter.
 *
 * Only used for the preview — the device is sent HSV. If these ever disagree
 * the preview is wrong, which is why this is written out rather than eyeballed.
 */
function hsvToCss(h: number, s: number, v: number): string {
  const l = v * (1 - s / 2);
  const denominator = Math.min(l, 1 - l);
  const saturation = denominator === 0 ? 0 : (v - l) / denominator;
  return `hsl(${h.toFixed(0)} ${(saturation * 100).toFixed(0)}% ${(l * 100).toFixed(0)}%)`;
}

const HUE_STEP = 1;
const SATURATION_STEPS = 100;

export type ColorPickerProps = {
  /** Hue in degrees, 0–360. */
  readonly h: number;
  /** Saturation, 0–1. */
  readonly s: number;
  readonly disabled?: boolean;
  onCommit(next: { readonly h: number; readonly s: number }): void;
};

/**
 * Hue and saturation. **Not** value.
 *
 * `LightColor` carries `v`, and this control deliberately does not offer it,
 * because on these devices `v` and `LightState.brightness` are two names for
 * one physical thing. The Hue driver settles it in both directions: it reports
 * `{ mode: "hsv", h, s, v: brightness }` and, when applying, converts with
 * `hsvToRgb(h, s, 1)` — value in, value ignored. Two sliders for one dimmer
 * would fight each other and one of them would appear to do nothing.
 *
 * So the brightness slider owns brightness, this owns the hue and saturation,
 * and the caller supplies `v` when it assembles the patch.
 */
export function ColorPicker({ h, s, disabled, onCommit }: ColorPickerProps) {
  const hue = useSliderDraft(h, (next) => {
    onCommit({ h: next, s: saturation.shown });
  });
  const saturation = useSliderDraft(s, (next) => {
    onCommit({ h: hue.shown, s: next });
  });

  const degrees = Math.round(hue.shown);
  const percent = Math.round(saturation.shown * SATURATION_STEPS);

  return (
    <div className="mk-color">
      <div className="mk-control" data-disabled={disabled === true}>
        <span className="mk-control__label">Colour</span>
        <Slider.Root
          className="mk-slider mk-slider--hue"
          value={[degrees]}
          min={0}
          max={360}
          step={HUE_STEP}
          {...(disabled === undefined ? {} : { disabled })}
          onValueChange={([next]) => {
            if (next !== undefined) hue.onChange(next);
          }}
          onValueCommit={([next]) => {
            if (next !== undefined) hue.onCommit(next);
          }}
        >
          <Slider.Track className="mk-slider__track">
            <Slider.Range className="mk-slider__range" />
          </Slider.Track>
          <Slider.Thumb
            className="mk-slider__thumb"
            aria-label="Hue"
            aria-valuetext={`${String(degrees)} degrees`}
          />
        </Slider.Root>
        <span
          className="mk-color__swatch"
          // Presentational: the hue and saturation are already announced by the
          // two sliders, so a screen reader gains nothing from a third reading.
          aria-hidden="true"
          style={{ background: hsvToCss(degrees, saturation.shown, 1) }}
        />
      </div>

      <div className="mk-control" data-disabled={disabled === true}>
        <span className="mk-control__label">Saturation</span>
        <Slider.Root
          className="mk-slider mk-slider--saturation"
          value={[percent]}
          min={0}
          max={SATURATION_STEPS}
          step={1}
          {...(disabled === undefined ? {} : { disabled })}
          style={
            {
              // The track previews the axis it controls: grey at 0, this hue at 1.
              "--mk-saturation-from": hsvToCss(degrees, 0, 1),
              "--mk-saturation-to": hsvToCss(degrees, 1, 1),
            } as CSSProperties
          }
          onValueChange={([next]) => {
            if (next !== undefined) saturation.onChange(next / SATURATION_STEPS);
          }}
          onValueCommit={([next]) => {
            if (next !== undefined) saturation.onCommit(next / SATURATION_STEPS);
          }}
        >
          <Slider.Track className="mk-slider__track">
            <Slider.Range className="mk-slider__range" />
          </Slider.Track>
          <Slider.Thumb
            className="mk-slider__thumb"
            aria-label="Saturation"
            aria-valuetext={`${String(percent)} percent`}
          />
        </Slider.Root>
        <span className="mk-control__value">{percent}%</span>
      </div>
    </div>
  );
}
