import { useEffect, useRef, useState } from "react";

import type {
  DeviceDescriptor,
  LightState,
  LightStatePatch,
  PluginError,
} from "@monkideck/plugin-api";

import { BrightnessSlider } from "../controls/BrightnessSlider";
import { ColorPicker } from "../controls/ColorPicker";
import { TemperatureSlider } from "../controls/TemperatureSlider";
import { Toggle } from "../controls/Toggle";
import "./device-card.css";
import {
  DEFAULT_HSV,
  availableModes,
  colorForMode,
  defaultKelvin,
  remember,
  type ColorMode,
  type RememberedColors,
} from "./color-mode";
import { StatusBadge } from "./StatusBadge";
import {
  STATUS_PRESENTATION,
  needsReRegistration,
  type DeviceCardStatus,
} from "./status";

/**
 * Shown when the device has never been read, so the controls have a shape
 * without inventing a state. They are disabled in that case — see
 * `STATUS_PRESENTATION.unknown` — so nothing here is ever sent.
 */
const UNREAD: LightState = { on: false, brightness: 0 };

export type DeviceCardProps = {
  readonly descriptor: DeviceDescriptor;
  readonly status: DeviceCardStatus;
  /** Absent until the device has been read once. */
  readonly state?: LightState;
  /** Why it is offline or faulted. */
  readonly error?: PluginError;
  /**
   * Offered when the device needs registering again. Absent means the caller
   * has nowhere to send the user, so the button is not rendered — better than
   * a button that apologises.
   */
  onReRegister?(): void;
  onApply(patch: LightStatePatch): void;
};

/**
 * One device, with exactly the controls it says it has.
 *
 * Every control is gated on `descriptor.supports`, never on which plugin
 * produced the device. That is the whole reason `supports` exists, and the rule
 * is enforced rather than trusted: no file in this package may contain the
 * identifier `pluginId` (see `config-form/__tests__/no-plugin-markup.test.ts`).
 */
export function DeviceCard({
  descriptor,
  status,
  state,
  error,
  onReRegister,
  onApply,
}: DeviceCardProps) {
  const { supports } = descriptor;
  const shown = state ?? UNREAD;
  const presentation = STATUS_PRESENTATION[status];
  const disabled = !presentation.controllable;

  const modes = availableModes(supports);
  const [remembered, setRemembered] = useState<RememberedColors>({});
  const [mode, setMode] = useState<ColorMode | undefined>(
    () => state?.color?.mode ?? modes[0],
  );

  // Remember what the device reports for each mode, so switching back returns
  // to it rather than to a default. In an effect rather than during render
  // because it is a write, and `remember` returns the previous object unchanged
  // when nothing is new — so a steady stream of identical polls does not
  // re-render the card.
  const reported = state?.color;
  useEffect(() => {
    setRemembered((previous) => remember(previous, reported));
  }, [reported]);

  // Follow the device when it reports a mode we did not choose — another client
  // switched it, or the first read arrived after mount. Tracked against the
  // last *reported* mode rather than the current one, so this cannot fight the
  // user: their own switch changes `mode` but not `reportedMode`, and this
  // effect stays quiet until the device says something new.
  const reportedMode = reported?.mode;
  const lastReportedMode = useRef(reportedMode);
  useEffect(() => {
    if (reportedMode === undefined || reportedMode === lastReportedMode.current) return;
    lastReportedMode.current = reportedMode;
    setMode(reportedMode);
  }, [reportedMode]);

  const chooseMode = (next: ColorMode) => {
    setMode(next);
    const color = colorForMode(next, supports, remembered, shown.brightness);
    if (color) onApply({ color });
  };

  const showError = presentation.showsError && error !== undefined;

  return (
    <article className="mk-device" aria-label={descriptor.name}>
      <header className="mk-device__header">
        <div className="mk-device__identity">
          <h2 className="mk-device__name">{descriptor.name}</h2>
          {descriptor.model === undefined ? null : (
            <p className="mk-device__model">{descriptor.model}</p>
          )}
        </div>
        <StatusBadge status={status} />
      </header>

      <div className="mk-device__controls">
        <Toggle
          id={`${descriptor.id}-power`}
          label="Power"
          checked={shown.on}
          disabled={disabled}
          onChange={(on) => {
            onApply({ on });
          }}
        />

        {supports.brightness ? (
          <BrightnessSlider
            value={shown.brightness}
            disabled={disabled}
            onCommit={(brightness) => {
              onApply({ brightness });
            }}
          />
        ) : null}

        {modes.length > 1 ? (
          <div className="mk-device__modes" role="radiogroup" aria-label="Colour mode">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "ct"}
              className="mk-device__mode"
              disabled={disabled}
              onClick={() => {
                chooseMode("ct");
              }}
            >
              White
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "hsv"}
              className="mk-device__mode"
              disabled={disabled}
              onClick={() => {
                chooseMode("hsv");
              }}
            >
              Colour
            </button>
          </div>
        ) : null}

        {supports.ct && mode === "ct" ? (
          <TemperatureSlider
            // Falls back to what the mode switch would have sent, so the
            // slider and the switch never disagree about where "white" starts.
            value={
              shown.color?.mode === "ct"
                ? shown.color.kelvin
                : (remembered.ct ?? defaultKelvin(supports.ct))
            }
            minK={supports.ct.minK}
            maxK={supports.ct.maxK}
            disabled={disabled}
            onCommit={(kelvin) => {
              onApply({ color: { mode: "ct", kelvin } });
            }}
          />
        ) : null}

        {supports.color && mode === "hsv" ? (
          <ColorPicker
            h={
              shown.color?.mode === "hsv"
                ? shown.color.h
                : (remembered.hsv?.h ?? DEFAULT_HSV.h)
            }
            s={
              shown.color?.mode === "hsv"
                ? shown.color.s
                : (remembered.hsv?.s ?? DEFAULT_HSV.s)
            }
            disabled={disabled}
            onCommit={({ h, s }) => {
              // `v` is the brightness the device is at, not 1 — the two are the
              // same dimmer, so sending 1 would drive the light to full every
              // time the colour changed.
              onApply({ color: { mode: "hsv", h, s, v: shown.brightness } });
            }}
          />
        ) : null}
      </div>

      {showError ? (
        <footer className="mk-device__problem">
          {/* The driver's own message, not a rewrite of it. A device that says
              "429 Too Many Requests" is telling the user something a generic
              "Something went wrong" would throw away. */}
          <p className="mk-device__message">{error.message}</p>
          {needsReRegistration(error.kind) && onReRegister ? (
            <button type="button" className="mk-device__action" onClick={onReRegister}>
              Set up again
            </button>
          ) : null}
        </footer>
      ) : null}
    </article>
  );
}
