/**
 * Registration, end to end, with no hardware and no IPC.
 *
 * This is the path task 12 built a form for and stopped: pick a driver, answer
 * its questions, connect, and — the part that only exists now — keep asking
 * while the driver says `pending`.
 *
 * Driven through the rendered UI rather than by calling `useRegistration`
 * directly, because the interesting failures are at the seam: a step that does
 * not advance, a form that stays enabled while a connect is in flight, a
 * `pending` that never gets a second attempt.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDevicesStore,
  devicesStore,
  type DiscoveredPlugin,
} from "@monkideck/host";

import { AddConnection } from "../AddConnection";
import { createSession, type Session } from "../session";

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");

const fakePlugin = (): DiscoveredPlugin => ({
  source: "packages/plugins/fake",
  manifest: JSON.parse(
    readFileSync(join(ROOT, "packages", "plugins", "fake", "manifest.json"), "utf8"),
  ) as unknown,
  load: () => import("@monkideck/plugin-fake"),
});

let session: Session;

beforeEach(async () => {
  session = await createSession({
    transportKind: "browser",
    discover: () => [fakePlugin()],
  });
  // `AddConnection` publishes into the app's singleton store, which outlives a
  // test. Emptying it keeps each case honest about what *it* produced.
  devicesStore.setState({ byId: {}, order: [] });
});

function renderAdd() {
  const onDone = vi.fn();
  const onCancel = vi.fn();
  render(<AddConnection session={session} onDone={onDone} onCancel={onCancel} />);
  return { onDone, onCancel };
}

/** Choose the only driver on offer. */
function pickTheDriver() {
  fireEvent.click(screen.getByRole("button", { name: /Fake Devices/ }));
}

describe("the picker", () => {
  it("lists what is loaded by display name", () => {
    renderAdd();
    expect(screen.getByRole("button", { name: /Fake Devices/ })).toBeInTheDocument();
  });

  it("shows the driver's first question once one is chosen", () => {
    renderAdd();
    pickTheDriver();
    expect(screen.getByText("Fake devices")).toBeInTheDocument();
    expect(
      screen.getByRole("spinbutton", { name: /Devices in this connection/ }),
    ).toBeInTheDocument();
  });

  it("says so plainly when nothing is loaded", async () => {
    const empty = await createSession({ transportKind: "browser", discover: () => [] });
    render(<AddConnection session={empty} onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/No drivers are loaded/)).toBeInTheDocument();
  });
});

describe("connecting", () => {
  it("stores the connection and publishes its devices", async () => {
    const { onDone } = renderAdd();
    pickTheDriver();

    fireEvent.change(screen.getByRole("spinbutton", { name: /Devices in this/ }), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => {
      expect(onDone).toHaveBeenCalled();
    });

    const stored = await session.connections.load();
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;
    expect(stored.value.connections).toHaveLength(1);
    expect(stored.value.connections[0]?.label).toBe("Fake Devices");
    // The record carries the driver's answers and no transport-specific field.
    expect(stored.value.connections[0]?.config).toMatchObject({ deviceCount: 2 });

    // Published straight from `connect`, so the panel is populated when it
    // reappears rather than empty until the first read.
    expect(devicesStore.getState().order).toHaveLength(2);
  });

  it("shows the wait step and keeps asking until the device agrees", async () => {
    const { onDone } = renderAdd();
    pickTheDriver();

    // One pending attempt, then success — the shape of a Hue link button.
    fireEvent.change(
      screen.getByRole("spinbutton", { name: /Pending attempts before connecting/ }),
      { target: { value: "1" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // The instruction is on screen *before* the first attempt comes back, so
    // the user knows what to do rather than seeing a spinner.
    expect(await screen.findByText("Confirm on device")).toBeInTheDocument();

    await waitFor(
      () => {
        expect(onDone).toHaveBeenCalled();
      },
      { timeout: 5000 },
    );

    const stored = await session.connections.load();
    expect(stored.ok && stored.value.connections).toHaveLength(1);
  });

  it("sends a failure back to the question the user can change", async () => {
    // Not to a fake timeout: the wait step's timeout copy says nobody pressed
    // the button, which would be a lie about an unreachable device.
    const { onDone } = renderAdd();
    pickTheDriver();

    fireEvent.change(screen.getByRole("textbox", { name: /Fail which operation/ }), {
      target: { value: "connect" },
    });
    fireEvent.change(
      screen.getByRole("textbox", { name: /Fail with which error kind/ }),
      {
        target: { value: "transport" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // Back on the form, with the driver's own message.
    expect(
      await screen.findByRole("spinbutton", { name: /Devices in this connection/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/configured to fail "connect"/)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();

    const stored = await session.connections.load();
    expect(stored.ok && stored.value.connections).toHaveLength(0);
  });

  it("refuses an answer the driver's own pattern rejects", () => {
    // The pattern is the plugin's, compiled and applied by the host — so this
    // is the contract's validation working, not a rule the app invented.
    renderAdd();
    pickTheDriver();
    fireEvent.change(screen.getByRole("textbox", { name: /Fail which operation/ }), {
      target: { value: "explode" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      screen.getByText(/Must be one of connect, list, read, apply/),
    ).toBeInTheDocument();
  });
});

describe("when the connection cannot be saved", () => {
  it("says so instead of reporting success", async () => {
    // The device connected and the record did not. Reporting success here means
    // the light works until the app restarts and then silently disappears, with
    // nothing in the UI that ever mentioned a problem.
    const failing: Session = {
      ...session,
      connections: {
        ...session.connections,
        add: () =>
          Promise.resolve({
            ok: false as const,
            error: {
              kind: "transport" as const,
              message: "the store is read-only",
              retryable: false,
            },
          }),
      },
    };
    const onDone = vi.fn();
    render(<AddConnection session={failing} onDone={onDone} onCancel={vi.fn()} />);
    pickTheDriver();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByText(/could not be saved/)).toBeInTheDocument();
    expect(screen.getByText(/the store is read-only/)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("leaving", () => {
  it("can be cancelled from the picker", () => {
    const { onCancel } = renderAdd();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("can be cancelled from the form", () => {
    const { onCancel } = renderAdd();
    pickTheDriver();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe("isolation", () => {
  it("keeps the app's store and a test store apart", () => {
    // `createDevicesStore` exists so a test is not sharing module state. Worth
    // pinning: a change that made the factory return the singleton would make
    // every store test in the repo pass for the wrong reason.
    const isolated = createDevicesStore();
    expect(isolated.getState()).not.toBe(devicesStore.getState());
  });
});
