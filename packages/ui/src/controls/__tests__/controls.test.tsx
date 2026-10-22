/**
 * The controls, and the one rule that is easy to get wrong in all of them:
 * a drag is not an intent.
 */

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ColorPicker } from "../ColorPicker";
import { TemperatureSlider } from "../TemperatureSlider";
import { Toggle } from "../Toggle";
import { useSliderDraft } from "../slider-draft";

describe("useSliderDraft", () => {
  it("shows the store's value when nothing is being dragged", () => {
    const { result } = renderHook(() => useSliderDraft(0.5, vi.fn()));
    expect(result.current.shown).toBe(0.5);
    expect(result.current.dragging).toBe(false);
  });

  it("does not commit while the value is changing", () => {
    // A drag emits a value per pointer move. Sending each one is a burst of
    // writes per second at a bridge that tolerates about ten in total.
    const commit = vi.fn();
    const { result } = renderHook(() => useSliderDraft(0.5, commit));
    act(() => {
      result.current.onChange(0.6);
    });
    act(() => {
      result.current.onChange(0.7);
    });
    expect(commit).not.toHaveBeenCalled();
    expect(result.current.shown).toBe(0.7);
  });

  it("ignores the store while a drag is in progress", () => {
    // A poll landing mid-drag would otherwise teleport the thumb out from under
    // the pointer.
    const { result, rerender } = renderHook(
      ({ value }) => useSliderDraft(value, vi.fn()),
      { initialProps: { value: 0.5 } },
    );
    act(() => {
      result.current.onChange(0.8);
    });
    rerender({ value: 0.1 });
    expect(result.current.shown).toBe(0.8);
    expect(result.current.dragging).toBe(true);
  });

  it("commits once, and hands control back to the store", () => {
    const commit = vi.fn();
    const { result, rerender } = renderHook(
      ({ value }) => useSliderDraft(value, commit),
      { initialProps: { value: 0.5 } },
    );
    act(() => {
      result.current.onChange(0.8);
    });
    act(() => {
      result.current.onCommit(0.8);
    });
    expect(commit).toHaveBeenCalledExactlyOnceWith(0.8);
    expect(result.current.dragging).toBe(false);

    rerender({ value: 0.2 });
    expect(result.current.shown).toBe(0.2);
  });

  it("lets a throwing commit propagate rather than swallowing it", () => {
    // The app's handler is an async `applyToDevice` that turns every failure
    // into a device status, so it cannot throw. Catching here would therefore
    // only hide a bug in a caller that was never supposed to.
    const { result } = renderHook(() =>
      useSliderDraft(0.5, () => {
        throw new Error("refused");
      }),
    );
    act(() => {
      result.current.onChange(0.9);
    });
    expect(() => {
      act(() => {
        result.current.onCommit(0.9);
      });
    }).toThrow("refused");
  });
});

describe("Toggle", () => {
  it("reports the state it is showing", () => {
    render(<Toggle checked={true} label="Power" onChange={vi.fn()} />);
    expect(screen.getByRole("switch", { name: "Power" })).toBeChecked();
    expect(screen.getByText("On")).toBeInTheDocument();
  });

  it("sends the opposite of what it shows", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} label="Power" onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch", { name: "Power" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe("TemperatureSlider", () => {
  it("steps in 50 K, so the number under the thumb is one a person would say", () => {
    const onCommit = vi.fn();
    render(
      <TemperatureSlider value={4000} minK={2900} maxK={7000} onCommit={onCommit} />,
    );
    const slider = screen.getByRole("slider", { name: "Colour temperature" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(4050);
  });

  it("will not go past what the device advertises", () => {
    const onCommit = vi.fn();
    render(
      <TemperatureSlider value={7000} minK={2900} maxK={7000} onCommit={onCommit} />,
    );
    const slider = screen.getByRole("slider", { name: "Colour temperature" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    // Radix clamps rather than emitting an out-of-range value; the assertion is
    // that nothing above `maxK` reaches the driver.
    for (const call of onCommit.mock.calls) {
      expect(call[0]).toBeLessThanOrEqual(7000);
    }
  });
});

describe("ColorPicker", () => {
  it("names both axes, and offers no third one", () => {
    render(<ColorPicker h={200} s={0.5} onCommit={vi.fn()} />);
    expect(screen.getByRole("slider", { name: "Hue" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Saturation" })).toBeInTheDocument();
    // `v` is the brightness dimmer under another name; two sliders for one
    // dimmer would fight, and one of them would appear to do nothing.
    expect(screen.queryByRole("slider", { name: "Value" })).toBeNull();
    expect(screen.queryByRole("slider", { name: "Brightness" })).toBeNull();
  });

  it("commits both axes together, so moving one does not reset the other", () => {
    const onCommit = vi.fn();
    render(<ColorPicker h={200} s={0.5} onCommit={onCommit} />);
    const hue = screen.getByRole("slider", { name: "Hue" });
    hue.focus();
    fireEvent.keyDown(hue, { key: "ArrowRight" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ h: 201, s: 0.5 });
  });
});
