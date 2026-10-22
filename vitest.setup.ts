import "@testing-library/jest-dom/vitest";

import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

/**
 * React Testing Library unmounts after each test **only when `afterEach` is a
 * global**, and `vitest.config.ts` sets `globals: false` deliberately. So its
 * auto-cleanup never registers, and without this every `render` in a file
 * accumulates in the same document.
 *
 * That failure is quiet and misleading rather than loud: `getByRole` starts
 * throwing "found multiple elements", and an input keeps the previous test's
 * text so a later assertion reads `value="bridge.local192.0.2.20"`. Found the
 * hard way while writing the config-form tests, when a two-render assertion
 * counted three inputs.
 */
afterEach(cleanup);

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
