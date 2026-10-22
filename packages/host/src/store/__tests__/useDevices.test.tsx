/**
 * The device store.
 *
 * Two halves, and the second is the one the plan's last criterion is about.
 *
 * The **vanilla** half uses `createDevicesStore()` so each test gets an isolated
 * store, and asserts the bookkeeping plus the reference-identity properties that
 * *cause* granular re-rendering: updating one device must leave every sibling
 * and the `order` array reference-identical.
 *
 * The **React** half then proves those properties actually produce the
 * behaviour, by counting renders. Reference identity is necessary but not
 * sufficient — a selector returning a fresh object, or a subscription firing on
 * a non-change, would defeat it while every identity assertion still passed. So
 * both halves are needed; neither alone is the claim.
 */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DriverDevice, LightState, PluginError } from "@monkideck/plugin-api";

import { ELGATO_MIRED_RANGE, miredRangeToKelvin } from "../../model/units.js";
import {
  createDevicesStore,
  devicesStore,
  useDevice,
  useDeviceIds,
  type DeviceOrigin,
} from "../useDevices.js";

const CT = miredRangeToKelvin(ELGATO_MIRED_RANGE);

const ELGATO: DeviceOrigin = {
  pluginId: "elgato",
  driverId: "key-light",
  connectionId: "conn-1",
};
const HUE: DeviceOrigin = {
  pluginId: "hue",
  driverId: "hue-lights",
  connectionId: "bridge",
};

function light(key: string, name = `Light ${key}`): DriverDevice {
  return { key, name, supports: { brightness: true, color: false, ct: CT } };
}

const LIT: LightState = { on: true, brightness: 0.5 };
const TRANSPORT: PluginError = {
  kind: "transport",
  message: "offline",
  retryable: true,
};

const idOf = (origin: DeviceOrigin, key: string) =>
  `${origin.pluginId}:${origin.connectionId}:${key}`;

const A = idOf(ELGATO, "0");
const B = idOf(ELGATO, "1");

/* -------------------------------------------------------------------------- */
/* Bookkeeping                                                                */
/* -------------------------------------------------------------------------- */

describe("sync", () => {
  it("adds the devices a driver listed, in order", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0"), light("1")]);

    expect(store.getState().order).toEqual([A, B]);
    expect(store.getState().byId[A]?.descriptor.name).toBe("Light 0");
    expect(store.getState().byId[A]?.status).toBe("unknown");
  });

  it("keeps what is known about a device across a re-list", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().settlePoll(A, 0, { kind: "state", state: LIT });
    const before = store.getState().byId[A];

    store.getState().sync(ELGATO, [light("0")]);

    // A re-list is not a reason to forget that a light is on.
    expect(store.getState().byId[A]?.state).toEqual(LIT);
    expect(store.getState().byId[A]?.status).toBe("idle");
    // And the entry itself is untouched, so its card does not re-render.
    expect(store.getState().byId[A]).toBe(before);
  });

  it("updates a descriptor that really changed", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0", "Desk")]);
    const before = store.getState().byId[A];

    store.getState().sync(ELGATO, [light("0", "Key Light")]);

    expect(store.getState().byId[A]?.descriptor.name).toBe("Key Light");
    expect(store.getState().byId[A]).not.toBe(before);
  });

  it("removes a device the driver stopped listing", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0"), light("1")]);
    store.getState().sync(ELGATO, [light("0")]);

    expect(store.getState().order).toEqual([A]);
    expect(store.getState().byId[B]).toBeUndefined();
  });

  it("only removes devices from the connection being synced", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().sync(HUE, [light("bulb")]);

    // A Hue re-list must not drop the Key Light.
    store.getState().sync(HUE, []);

    expect(store.getState().order).toEqual([A]);
    expect(store.getState().byId[A]).toBeDefined();
  });

  it("appends new devices without reshuffling existing ones", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0"), light("1")]);
    // Listed in a different order, with one added.
    store.getState().sync(ELGATO, [light("1"), light("2"), light("0")]);

    // Existing positions preserved; only the new one appends. Re-listing must
    // not move a card out from under the user's cursor.
    expect(store.getState().order).toEqual([A, B, idOf(ELGATO, "2")]);
  });

  it("leaves `order` reference-identical when the set of devices is unchanged", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0"), light("1")]);
    const before = store.getState().order;

    store.getState().sync(ELGATO, [light("0"), light("1")]);

    // A fresh array here would re-render the list container on every poll.
    expect(store.getState().order).toBe(before);
  });
});

describe("removeConnection", () => {
  it("forgets one connection and leaves the rest", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().sync(HUE, [light("bulb")]);

    store.getState().removeConnection("elgato", "conn-1");

    expect(store.getState().order).toEqual([idOf(HUE, "bulb")]);
  });

  it("does nothing for a connection it never had", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    const before = store.getState().order;

    store.getState().removeConnection("elgato", "other");

    expect(store.getState().order).toBe(before);
  });
});

/* -------------------------------------------------------------------------- */
/* Delegation, and non-changes                                                */
/* -------------------------------------------------------------------------- */

describe("actions delegate to the model", () => {
  it("records an intent optimistically and hands back the normalised patch", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().settlePoll(A, 0, { kind: "state", state: LIT });

    const begun = store.getState().beginApply(A, { brightness: 9 });

    expect(begun.ok).toBe(true);
    if (begun.ok) {
      // Clamped before it leaves — the caller must send this, not its own patch.
      expect(begun.value.patch).toEqual({ brightness: 1 });
      expect(begun.value.revision).toBe(1);
    }
    expect(store.getState().byId[A]?.status).toBe("pending");
    expect(store.getState().byId[A]?.state?.brightness).toBe(1);
  });

  it("refuses an intent for a device it does not have", () => {
    const store = createDevicesStore();
    const result = store.getState().beginApply("nope", { on: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("contract");
  });

  it("leaves the store untouched when the model rejects the intent", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    const before = store.getState().byId[A];

    expect(store.getState().beginApply(A, {}).ok).toBe(false);

    expect(store.getState().byId[A]).toBe(before);
  });

  it("ignores a settle for a device that has gone", () => {
    const store = createDevicesStore();
    expect(() =>
      store.getState().settlePoll("nope", 0, { kind: "state", state: LIT }),
    ).not.toThrow();
    expect(() => store.getState().abandon("nope", TRANSPORT)).not.toThrow();
  });
});

describe("a non-change notifies nobody", () => {
  it("does not fire subscribers when the model drops a stale result", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().settlePoll(A, 0, { kind: "state", state: LIT });
    const begun = store.getState().beginApply(A, { brightness: 0.9 });
    expect(begun.ok).toBe(true);

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    // A poll that landed mid-flight. The model returns the entry unchanged, and
    // `set` must not be reached at all — a `set` that changes nothing still
    // notifies every subscriber and re-renders every consumer.
    store.getState().settlePoll(A, 1, { kind: "state", state: LIT });
    expect(notifications).toBe(0);

    // Sanity: a real change does notify, so the assertion above is not vacuous.
    store
      .getState()
      .settleApply(A, 1, { kind: "state", state: { on: true, brightness: 0.9 } });
    expect(notifications).toBe(1);

    unsubscribe();
  });
});

/* -------------------------------------------------------------------------- */
/* Structural sharing                                                         */
/* -------------------------------------------------------------------------- */

describe("updating one device leaves the others alone", () => {
  it("keeps siblings and `order` reference-identical", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0"), light("1")]);
    const beforeB = store.getState().byId[B];
    const beforeOrder = store.getState().order;

    store.getState().settlePoll(A, 0, { kind: "state", state: LIT });

    expect(store.getState().byId[A]).not.toBe(undefined);
    expect(store.getState().byId[B]).toBe(beforeB);
    expect(store.getState().order).toBe(beforeOrder);
  });

  it("freezes what it stores, so an in-place mutation throws", () => {
    const store = createDevicesStore();
    store.getState().sync(ELGATO, [light("0")]);
    store.getState().settlePoll(A, 0, { kind: "state", state: LIT });
    const entry = store.getState().byId[A];

    // Immer's auto-freeze. A silent mutation here would desync React, which
    // renders from these objects by reference.
    expect(() => {
      (entry as { status: string }).status = "faulted";
    }).toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* The re-render criterion, measured                                          */
/* -------------------------------------------------------------------------- */

describe("granular selectors", () => {
  // These bind to the singleton, because that is what `useDevice` subscribes to.
  beforeEach(() => {
    devicesStore.setState({ byId: {}, order: [] });
  });
  afterEach(cleanup);

  it("re-renders only the device that changed", () => {
    const renders: Record<string, number> = {};
    const count = (key: string) => {
      renders[key] = (renders[key] ?? 0) + 1;
    };

    function Card({ id }: { id: string }) {
      const device = useDevice(id);
      count(id);
      return <span data-testid={id}>{device?.state?.brightness ?? "-"}</span>;
    }

    function List() {
      const ids = useDeviceIds();
      count("list");
      return (
        <div>
          {ids.map((id) => (
            <Card key={id} id={id} />
          ))}
        </div>
      );
    }

    devicesStore.getState().sync(ELGATO, [light("0"), light("1")]);
    render(<List />);

    expect(renders).toEqual({ list: 1, [A]: 1, [B]: 1 });

    act(() => {
      devicesStore.getState().settlePoll(A, 0, { kind: "state", state: LIT });
    });

    // The plan's criterion, measured rather than asserted about references:
    // one device updated, one card re-rendered.
    expect(renders[A]).toBe(2);
    expect(renders[B]).toBe(1);
    expect(renders.list).toBe(1);
  });

  it("does not re-render anything when a stale result is dropped", () => {
    const renders: Record<string, number> = {};

    function Card({ id }: { id: string }) {
      useDevice(id);
      renders[id] = (renders[id] ?? 0) + 1;
      return null;
    }

    devicesStore.getState().sync(ELGATO, [light("0")]);
    devicesStore.getState().settlePoll(A, 0, { kind: "state", state: LIT });
    const begun = devicesStore.getState().beginApply(A, { brightness: 0.9 });
    expect(begun.ok).toBe(true);

    render(<Card id={A} />);
    expect(renders[A]).toBe(1);

    act(() => {
      devicesStore.getState().settlePoll(A, 1, { kind: "state", state: LIT });
    });

    expect(renders[A]).toBe(1);
  });

  it("re-renders the list when the set of devices changes", () => {
    // The other half of the claim: granularity must not mean the list never
    // updates.
    let listRenders = 0;

    function List() {
      const ids = useDeviceIds();
      listRenders += 1;
      return <div data-testid="count">{ids.length}</div>;
    }

    devicesStore.getState().sync(ELGATO, [light("0")]);
    const view = render(<List />);
    expect(listRenders).toBe(1);

    act(() => {
      devicesStore.getState().sync(ELGATO, [light("0"), light("1")]);
    });

    expect(listRenders).toBe(2);
    expect(view.getByTestId("count").textContent).toBe("2");
  });
});
