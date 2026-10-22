import { describe, expect, it } from "vitest";

import type { DeviceStatus } from "@monkideck/host";
import type { DeviceSupports } from "@monkideck/plugin-api";

import {
  DEFAULT_HSV,
  availableModes,
  colorForMode,
  defaultKelvin,
  remember,
} from "../color-mode";
import { STATUS_PRESENTATION, type DeviceCardStatus } from "../status";

const BOTH: DeviceSupports = {
  brightness: true,
  ct: { minK: 2000, maxK: 6500 },
  color: true,
};
const WHITE_ONLY: DeviceSupports = {
  brightness: true,
  ct: { minK: 2900, maxK: 7000 },
  color: false,
};
const PLAIN: DeviceSupports = { brightness: true, color: false };

describe("availableModes", () => {
  it("offers only what the device says it can do", () => {
    expect(availableModes(BOTH)).toEqual(["ct", "hsv"]);
    expect(availableModes(WHITE_ONLY)).toEqual(["ct"]);
    expect(availableModes({ brightness: true, color: true })).toEqual(["hsv"]);
    expect(availableModes(PLAIN)).toEqual([]);
  });
});

describe("defaultKelvin", () => {
  it("is the midpoint of the device's own range, never a house value", () => {
    expect(defaultKelvin({ minK: 2000, maxK: 6500 })).toBe(4250);
    expect(defaultKelvin({ minK: 2900, maxK: 7000 })).toBe(4950);
  });

  it("lands on a value the slider can also produce", () => {
    // The slider steps in 50 K. An unrounded midpoint sits between two stops,
    // so the first nudge would jump instead of step.
    for (const range of [
      { minK: 2000, maxK: 6500 },
      { minK: 2903, maxK: 7001 },
      { minK: 2200, maxK: 4001 },
    ]) {
      expect(defaultKelvin(range) % 50).toBe(0);
    }
  });
});

describe("remember", () => {
  it("keeps the last value seen for each mode independently", () => {
    let state = remember({}, { mode: "ct", kelvin: 3000 });
    state = remember(state, { mode: "hsv", h: 200, s: 0.5, v: 0.8 });
    expect(state).toEqual({ ct: 3000, hsv: { h: 200, s: 0.5 } });
  });

  it("does not remember `v`", () => {
    // `v` is the brightness dimmer under another name, and the brightness
    // slider owns it. Remembering it here would give the colour control a
    // second, stale opinion about how bright the light should be.
    const state = remember({}, { mode: "hsv", h: 10, s: 0.2, v: 0.3 });
    expect(state.hsv).toEqual({ h: 10, s: 0.2 });
  });

  it("returns the same object when nothing is new", () => {
    // Identity is the point: this runs on every reported state, and a fresh
    // object each poll would re-render the card for no reason.
    const state = remember({}, { mode: "ct", kelvin: 3000 });
    expect(remember(state, { mode: "ct", kelvin: 3000 })).toBe(state);
    expect(remember(state, undefined)).toBe(state);
  });
});

describe("colorForMode", () => {
  it("prefers what the device was last seen at", () => {
    const remembered = { ct: 2700, hsv: { h: 120, s: 0.9 } };
    expect(colorForMode("ct", BOTH, remembered, 0.5)).toEqual({
      mode: "ct",
      kelvin: 2700,
    });
    expect(colorForMode("hsv", BOTH, remembered, 0.5)).toEqual({
      mode: "hsv",
      h: 120,
      s: 0.9,
      v: 0.5,
    });
  });

  it("falls back to a documented default", () => {
    expect(colorForMode("ct", BOTH, {}, 1)).toEqual({ mode: "ct", kelvin: 4250 });
    expect(colorForMode("hsv", BOTH, {}, 1)).toEqual({
      mode: "hsv",
      h: DEFAULT_HSV.h,
      s: DEFAULT_HSV.s,
      v: 1,
    });
  });

  it("sends the device's brightness as `v`, not 1", () => {
    // The Hue driver reports `v: brightness` and applies with
    // `hsvToRgb(h, s, 1)`, so the two are one dimmer. Sending 1 here would
    // drive the light to full every time the user picked a colour.
    const color = colorForMode("hsv", BOTH, {}, 0.25);
    expect(color).toMatchObject({ mode: "hsv", v: 0.25 });
  });

  it("refuses a mode the device does not have", () => {
    expect(colorForMode("hsv", WHITE_ONLY, {}, 1)).toBeUndefined();
    expect(
      colorForMode("ct", { brightness: true, color: true }, {}, 1),
    ).toBeUndefined();
  });
});

describe("the status vocabulary", () => {
  /**
   * The parity check. `DeviceCardStatus` restates the host's `DeviceStatus`
   * because the UI does not depend on the host, and a restated union drifts
   * unless something says otherwise. These two assignments are that something:
   * a status added on either side and not the other stops the build.
   */
  it("matches the host's, in both directions", () => {
    const fromHost: DeviceStatus = "reconciled-different" satisfies DeviceCardStatus;
    const toHost: DeviceCardStatus = "offline" satisfies DeviceStatus;
    expect([fromHost, toHost]).toEqual(["reconciled-different", "offline"]);

    // Assignability, stated as types so the compiler is the assertion. Widening
    // either union without widening the other makes one of these an error.
    type HostCoversCard = DeviceCardStatus extends DeviceStatus ? true : false;
    type CardCoversHost = DeviceStatus extends DeviceCardStatus ? true : false;
    const covered: [HostCoversCard, CardCoversHost] = [true, true];
    expect(covered).toEqual([true, true]);
  });

  it("presents every status, and locks the controls for exactly two", () => {
    const statuses = Object.keys(STATUS_PRESENTATION) as DeviceCardStatus[];
    expect(statuses).toHaveLength(7);

    // Two, and only two. `unknown` has nothing to render, so a control would
    // be showing an invented value; `faulted` means the driver misbehaved or
    // the device refused. `offline` deliberately stays live — the light may be
    // back before the next poll, and locking it means the user cannot even try.
    const locked = statuses.filter(
      (status) => !STATUS_PRESENTATION[status].controllable,
    );
    expect(locked).toEqual(["unknown", "faulted"]);
  });

  it("shows an error message for exactly the states that have one", () => {
    const shows = (Object.keys(STATUS_PRESENTATION) as DeviceCardStatus[]).filter(
      (status) => STATUS_PRESENTATION[status].showsError,
    );
    expect(shows).toEqual(["offline", "faulted"]);
  });
});
