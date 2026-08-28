import "@testing-library/jest-dom/vitest";

/**
 * jsdom does not implement ResizeObserver, but Radix primitives that measure
 * their own layout (`@radix-ui/react-use-size`, reached via `Slider.Thumb`)
 * call it during mount — so rendering any such primitive throws without this.
 *
 * A no-op stub is sufficient: tests assert on roles and behaviour, never on
 * measured pixel sizes. If a test ever needs real measurements it should use a
 * browser-mode runner rather than teaching this stub to lie convincingly.
 */
class ResizeObserverStub implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver ??= ResizeObserverStub;
