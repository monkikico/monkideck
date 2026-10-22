/**
 * The card is where `supports` either does its job or is decoration, so these
 * tests are written from that angle: what appears, what does not, and what is
 * sent when something is moved.
 *
 * Queried by role and accessible name throughout. A test that reached for
 * `.mk-slider__thumb` would pass while the control was unreachable by keyboard
 * or unnamed to a screen reader, which is most of what there is to get wrong in
 * a slider.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { DeviceDescriptor, LightStatePatch } from "@monkideck/plugin-api";

import { DeviceCard } from "../DeviceCard";

const base: Omit<DeviceDescriptor, "supports"> = {
  id: "p/c/one",
  pluginId: "p",
  driverId: "d",
  connectionId: "c",
  key: "one",
  name: "Desk Light",
  model: "MD-1",
};

const dimmer: DeviceDescriptor = {
  ...base,
  supports: { brightness: true, color: false },
};
const white: DeviceDescriptor = {
  ...base,
  supports: { brightness: true, ct: { minK: 2900, maxK: 7000 }, color: false },
};
const full: DeviceDescriptor = {
  ...base,
  supports: { brightness: true, ct: { minK: 2000, maxK: 6500 }, color: true },
};
const switchOnly: DeviceDescriptor = {
  ...base,
  supports: { brightness: false, color: false },
};

function renderCard(
  descriptor: DeviceDescriptor,
  overrides: Partial<Parameters<typeof DeviceCard>[0]> = {},
) {
  const onApply = vi.fn<(patch: LightStatePatch) => void>();
  render(
    <DeviceCard
      descriptor={descriptor}
      status="idle"
      state={{ on: true, brightness: 0.5 }}
      onApply={onApply}
      {...overrides}
    />,
  );
  return { onApply };
}

describe("controls are gated on what the device says it can do", () => {
  it("always offers power", () => {
    renderCard(switchOnly);
    expect(screen.getByRole("switch", { name: "Power" })).toBeInTheDocument();
  });

  it("offers brightness only when supported", () => {
    renderCard(dimmer);
    expect(screen.getByRole("slider", { name: "Brightness" })).toBeInTheDocument();
  });

  it("hides brightness when unsupported", () => {
    renderCard(switchOnly);
    expect(screen.queryByRole("slider", { name: "Brightness" })).toBeNull();
  });

  it("hides colour and temperature from a plain dimmer", () => {
    renderCard(dimmer);
    expect(screen.queryByRole("slider", { name: "Colour temperature" })).toBeNull();
    expect(screen.queryByRole("slider", { name: "Hue" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Colour mode" })).toBeNull();
  });

  it("offers temperature and no colour picker when only ct is supported", () => {
    renderCard(white, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 4000 } },
    });
    expect(
      screen.getByRole("slider", { name: "Colour temperature" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "Hue" })).toBeNull();
    // One mode means no choice to offer.
    expect(screen.queryByRole("radiogroup", { name: "Colour mode" })).toBeNull();
  });

  it("offers a mode choice when the device does both", () => {
    renderCard(full, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 3000 } },
    });
    expect(screen.getByRole("radiogroup", { name: "Colour mode" })).toBeInTheDocument();
    // Never both at once: the state is a discriminated union, and showing two
    // colour controls would suggest the light is in two modes.
    expect(
      screen.getByRole("slider", { name: "Colour temperature" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "Hue" })).toBeNull();
  });
});

describe("the temperature slider is bounded by the device", () => {
  it("takes its range from supports.ct, not a house default", () => {
    renderCard(white, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 4000 } },
    });
    const slider = screen.getByRole("slider", { name: "Colour temperature" });
    expect(slider).toHaveAttribute("aria-valuemin", "2900");
    expect(slider).toHaveAttribute("aria-valuemax", "7000");
  });

  it("uses a different device's range for a different device", () => {
    renderCard(full, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 3000 } },
    });
    const slider = screen.getByRole("slider", { name: "Colour temperature" });
    expect(slider).toHaveAttribute("aria-valuemin", "2000");
    expect(slider).toHaveAttribute("aria-valuemax", "6500");
  });

  it("clamps a reported value that is outside the advertised range", () => {
    // A device may report something it never offered. Radix refuses to render a
    // thumb outside its own bounds, so the card clamps rather than crashing.
    renderCard(white, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 9000 } },
    });
    expect(screen.getByRole("slider", { name: "Colour temperature" })).toHaveAttribute(
      "aria-valuenow",
      "7000",
    );
  });
});

describe("what is sent", () => {
  it("sends a power intent on toggle", () => {
    const { onApply } = renderCard(dimmer);
    fireEvent.click(screen.getByRole("switch", { name: "Power" }));
    expect(onApply).toHaveBeenCalledWith({ on: false });
  });

  it("sends brightness as 0–1, not as a percentage", () => {
    // The contract normalises brightness; the slider only *displays* percent.
    const { onApply } = renderCard(dimmer);
    const slider = screen.getByRole("slider", { name: "Brightness" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onApply).toHaveBeenCalledTimes(1);
    const patch = onApply.mock.calls[0]?.[0];
    expect(patch?.brightness).toBeCloseTo(0.51, 5);
  });

  it("switching to colour sends the device's brightness as v", () => {
    const { onApply } = renderCard(full, {
      state: { on: true, brightness: 0.4, color: { mode: "ct", kelvin: 3000 } },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Colour" }));
    expect(onApply).toHaveBeenCalledWith({
      color: { mode: "hsv", h: 30, s: 0.6, v: 0.4 },
    });
  });

  it("moving the hue slider keeps the device's brightness as v", () => {
    // Distinct from the mode switch above, and it has to be: this is the
    // ColorPicker's commit path, and it is the one a user hits every time they
    // adjust a colour. Sending v: 1 here would drive the light to full on every
    // nudge of the hue slider.
    const { onApply } = renderCard(full, {
      state: {
        on: true,
        brightness: 0.3,
        color: { mode: "hsv", h: 100, s: 0.5, v: 0.3 },
      },
    });
    const hue = screen.getByRole("slider", { name: "Hue" });
    hue.focus();
    fireEvent.keyDown(hue, { key: "ArrowRight" });
    expect(onApply).toHaveBeenCalledWith({
      color: { mode: "hsv", h: 101, s: 0.5, v: 0.3 },
    });
  });

  it("switching back to white returns to the temperature last seen", () => {
    const { onApply } = renderCard(full, {
      state: { on: true, brightness: 1, color: { mode: "ct", kelvin: 2400 } },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Colour" }));
    fireEvent.click(screen.getByRole("radio", { name: "White" }));
    expect(onApply).toHaveBeenLastCalledWith({ color: { mode: "ct", kelvin: 2400 } });
  });
});

describe("status", () => {
  it("names each state distinctly", () => {
    const labels = new Set<string>();
    for (const status of [
      "unknown",
      "pending",
      "offline",
      "faulted",
      "reconciled-different",
    ] as const) {
      const { unmount } = render(
        <DeviceCard descriptor={dimmer} status={status} onApply={vi.fn()} />,
      );
      labels.add(screen.getByRole("status").textContent ?? "");
      unmount();
    }
    // Five statuses, five distinct words. `pending`, `offline` and `faulted`
    // being visually distinct is a plan criterion, and a shared label would
    // defeat it however different the colours were.
    expect(labels.size).toBe(5);
  });

  it("disables the controls before the first read", () => {
    // Rendered without `state` rather than with `state: undefined`: under
    // exactOptionalPropertyTypes those are different, and "absent" is the one
    // the card is written for.
    render(<DeviceCard descriptor={dimmer} status="unknown" onApply={vi.fn()} />);
    expect(screen.getByRole("switch", { name: "Power" })).toBeDisabled();
    expect(screen.getByRole("slider", { name: "Brightness" })).toHaveAttribute(
      "data-disabled",
    );
  });

  it("leaves an offline device controllable", () => {
    // It may be back before the next poll. Locking a transient state means the
    // user cannot even try.
    renderCard(dimmer, {
      status: "offline",
      error: { kind: "transport", message: "no route to host", retryable: true },
    });
    expect(screen.getByRole("switch", { name: "Power" })).not.toBeDisabled();
  });
});

describe("errors", () => {
  const authError = {
    kind: "auth" as const,
    message: "the bridge rejected the stored key",
    retryable: false,
  };

  it("shows the driver's own message rather than a rewrite", () => {
    renderCard(dimmer, {
      status: "faulted",
      error: { kind: "device", message: "429 Too Many Requests", retryable: true },
    });
    expect(screen.getByText("429 Too Many Requests")).toBeInTheDocument();
  });

  it("offers setting up again when the credential is the problem", () => {
    const onReRegister = vi.fn();
    renderCard(dimmer, { status: "faulted", error: authError, onReRegister });
    fireEvent.click(screen.getByRole("button", { name: "Set up again" }));
    expect(onReRegister).toHaveBeenCalledOnce();
  });

  it("does not offer it for a transport failure", () => {
    // Re-pairing an unplugged light sends the user across the room to do
    // something that cannot help.
    renderCard(dimmer, {
      status: "offline",
      error: { kind: "transport", message: "no route to host", retryable: true },
      onReRegister: vi.fn(),
    });
    expect(screen.queryByRole("button", { name: "Set up again" })).toBeNull();
  });

  it("does not offer a button with nowhere to go", () => {
    renderCard(dimmer, { status: "faulted", error: authError });
    expect(screen.queryByRole("button", { name: "Set up again" })).toBeNull();
  });

  it("stays quiet about an error in a state that is not an error", () => {
    renderCard(dimmer, {
      status: "idle",
      error: { kind: "device", message: "an old failure", retryable: true },
    });
    expect(screen.queryByText("an old failure")).toBeNull();
  });
});
