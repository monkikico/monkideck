import { useState } from "react";
import { Slider, Switch } from "radix-ui";
import "./scaffold-check.css";

export type ScaffoldCheckProps = {
  /**
   * Pre-formatted one-line status of the Rust core, supplied by the app.
   *
   * Passed in as a plain string on purpose: `@monkideck/ui` must stay free of
   * transport concerns, so it renders what it is given and knows nothing about
   * Tauri, IPC, or `core`.
   */
  coreStatus: string;
};

/**
 * Scaffold artifact — NOT a real component.
 *
 * Its only job is to prove five things work end to end before any real UI is
 * written: React 19 renders, the unified `radix-ui` package resolves and its
 * primitives mount, workspace package resolution (`@monkideck/ui` from
 * `@monkideck/desktop`) works, CSS imports from a workspace package are
 * bundled, and the webview can reach the Rust core over IPC.
 *
 * DELETE THIS at plan task 13, when the real control panel lands. The controls
 * here are deliberately local `useState` with no host, no store, and no
 * transport — they are not a preview of the device controls.
 */
export function ScaffoldCheck({ coreStatus }: ScaffoldCheckProps) {
  const [on, setOn] = useState(false);
  const [brightness, setBrightness] = useState(60);

  return (
    <section className="mk-scaffold">
      <h1 className="mk-scaffold__title">MonkiDeck</h1>
      <p className="mk-scaffold__subtitle">
        Scaffold check — plan tasks 1 &amp; 2. No devices, no plugins, no
        transport yet.
      </p>

      <div className="mk-scaffold__row">
        <span className="mk-scaffold__label">Rust core</span>
        <span className="mk-scaffold__status">{coreStatus}</span>
      </div>

      <div className="mk-scaffold__row">
        <label className="mk-scaffold__label" htmlFor="scaffold-switch">
          Radix Switch
        </label>
        <Switch.Root
          id="scaffold-switch"
          className="mk-switch"
          checked={on}
          onCheckedChange={setOn}
        >
          <Switch.Thumb className="mk-switch__thumb" />
        </Switch.Root>
        <span className="mk-scaffold__value">{on ? "on" : "off"}</span>
      </div>

      <div className="mk-scaffold__row">
        <span className="mk-scaffold__label">Radix Slider</span>
        <Slider.Root
          className="mk-slider"
          value={[brightness]}
          onValueChange={([next]) => setBrightness(next ?? brightness)}
          min={0}
          max={100}
          step={1}
        >
          <Slider.Track className="mk-slider__track">
            <Slider.Range className="mk-slider__range" />
          </Slider.Track>
          {/* Radix puts role="slider" on the Thumb, so the label belongs here. */}
          <Slider.Thumb className="mk-slider__thumb" aria-label="Scaffold slider" />
        </Slider.Root>
        <span className="mk-scaffold__value">{brightness}</span>
      </div>
    </section>
  );
}
