/**
 * The boundary is the load-bearing safety property of the whole plugin system:
 * a plugin may be wrong, but it may not take the host with it.
 *
 * Two halves are tested here — what counts as a serialisable payload, and what
 * the call guard does with every way a plugin can misbehave.
 */

import { describe, expect, it, vi } from "vitest";

import type { DriverPlugin, LightState, Result } from "@monkideck/plugin-api";

import {
  boundaryChecksEnabled,
  findSerialisationProblem,
  guardDriver,
  messageOf,
  type PluginFault,
} from "../boundary.js";

describe("boundaryChecksEnabled", () => {
  it("is on under the test runner", () => {
    // If this is ever false, every dev-only assertion below silently becomes a
    // no-op and the suite would keep passing while checking nothing.
    expect(boundaryChecksEnabled).toBe(true);
  });
});

describe("findSerialisationProblem", () => {
  describe("accepts what JSON round-trips", () => {
    it.each([
      ["a primitive", 42],
      ["a string", "hue"],
      ["null", null],
      ["a nested object", { a: { b: [1, "two", false, null] } }],
      [
        "a realistic device list",
        [
          {
            key: "1",
            name: "Key Light",
            supports: {
              brightness: true,
              ct: { minK: 2900, maxK: 7000 },
              color: false,
            },
          },
        ],
      ],
      [
        "an absent optional as undefined",
        { on: true, brightness: 1, color: undefined },
      ],
      ["an empty object and array", { a: {}, b: [] }],
    ])("%s", (_label, value) => {
      expect(findSerialisationProblem(value)).toBeNull();
    });

    it("allows the same object referenced twice", () => {
      // A shared `supports` object across two devices is legal JSON. A
      // visited-set implementation reports it as a cycle; an ancestors-set does
      // not. This is the test that distinguishes them.
      const supports = { brightness: true, color: false };
      expect(findSerialisationProblem([{ supports }, { supports }])).toBeNull();
    });
  });

  describe("rejects what JSON cannot carry faithfully", () => {
    class Bulb {
      readonly key = "1";
      describe(): string {
        return this.key;
      }
    }

    it.each([
      ["a Date", { at: new Date() }, /not a plain object/],
      ["a Map", { m: new Map([["a", 1]]) }, /Map/],
      ["a Set", { s: new Set([1]) }, /Set/],
      ["an Error", { e: new Error("boom") }, /Error/],
      ["a RegExp", { r: /x/ }, /RegExp/],
      ["a class instance", { d: new Bulb() }, /Bulb/],
      ["a bigint", { n: 1n }, /bigint/],
      ["a function", { f: () => 1 }, /function/],
      ["a symbol", { s: Symbol("x") }, /symbol/],
      ["NaN", { brightness: NaN }, /becomes null/],
      ["Infinity", { brightness: Infinity }, /becomes null/],
      ["undefined in an array", { xs: [1, undefined, 3] }, /inside an array/],
    ])("%s", (_label, value, expected) => {
      const problem = findSerialisationProblem(value);
      expect(problem).not.toBeNull();
      expect(problem?.problem).toMatch(expected);
    });

    it("reports a circular reference rather than hanging", () => {
      const cyclic: Record<string, unknown> = { name: "loop" };
      cyclic.self = cyclic;
      expect(findSerialisationProblem(cyclic)?.problem).toMatch(/circular/);
    });
  });

  describe("reports the path, which is the whole point", () => {
    it("locates a value nested in arrays and objects", () => {
      const payload = {
        value: { devices: [{ key: "a" }, { key: "b", supports: { ct: new Map() } }] },
      };
      expect(findSerialisationProblem(payload, "result")?.path).toBe(
        "result.value.devices[1].supports.ct",
      );
    });

    it("uses the supplied root label", () => {
      expect(findSerialisationProblem(new Date(), "request")?.path).toBe("request");
    });
  });

  /**
   * The finding that shaped this file. structuredClone was the plan's proposed
   * check; on its own it would have let almost everything through.
   */
  describe("is strictly stronger than structuredClone", () => {
    const clonableButNotJson: readonly [string, unknown][] = [
      ["Date", { v: new Date() }],
      ["Map", { v: new Map([["a", 1]]) }],
      ["Set", { v: new Set([1]) }],
      ["Error", { v: new Error("x") }],
      ["bigint", { v: 1n }],
      ["class instance", { v: new (class Foo {})() }],
      ["NaN", { v: NaN }],
    ];

    it.each(clonableButNotJson)("structuredClone accepts a %s", (_label, value) => {
      expect(() => structuredClone(value)).not.toThrow();
    });

    it.each(clonableButNotJson)("the walk rejects a %s", (_label, value) => {
      expect(findSerialisationProblem(value)).not.toBeNull();
    });

    it("every value the walk accepts is also clonable", () => {
      // The converse direction: the walk must not be so lax that it approves
      // something the future Worker transport would refuse.
      const accepted = [
        { on: true, brightness: 0.5 },
        [1, "two", null, { a: [] }],
        { color: undefined },
      ];
      for (const value of accepted) {
        expect(findSerialisationProblem(value)).toBeNull();
        expect(() => structuredClone(value)).not.toThrow();
      }
    });
  });
});

describe("messageOf", () => {
  it.each([
    ["an Error", new Error("boom"), "boom"],
    ["a bare Error", new TypeError(), "TypeError"],
    ["a string throw", "nope", "nope"],
    ["an object throw", { code: 7 }, '{"code":7}'],
    ["a number throw", 42, "42"],
  ])("handles %s", (_label, thrown, expected) => {
    expect(messageOf(thrown)).toBe(expected);
  });

  it("survives a value that cannot be stringified", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => messageOf(cyclic)).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* The call guard                                                             */
/* -------------------------------------------------------------------------- */

const CONNECTED: Result<{ status: "connected"; connectionId: string; devices: [] }> = {
  ok: true,
  value: { status: "connected", connectionId: "c1", devices: [] },
};

const STATE: LightState = { on: true, brightness: 0.5 };

/**
 * A driver built from overrides.
 *
 * Cast at the boundary because most of these drivers are things the type system
 * forbids — which is exactly what the guard exists to survive.
 */
function driverOf(overrides: Partial<Record<string, unknown>>): DriverPlugin {
  return {
    configSchema: { steps: [] },
    connect: async () => CONNECTED,
    disconnect: async () => ({ ok: true, value: undefined }),
    listDevices: async () => ({ ok: true, value: [] }),
    readState: async () => ({ ok: true, value: STATE }),
    applyState: async () => ({ ok: true, value: STATE }),
    ...overrides,
  } as unknown as DriverPlugin;
}

function guard(overrides: Partial<Record<string, unknown>>): {
  driver: DriverPlugin;
  faults: PluginFault[];
} {
  const faults: PluginFault[] = [];
  const driver = guardDriver(driverOf(overrides), {
    pluginId: "hue",
    driverId: "hue-lights",
    onFault: (fault) => faults.push(fault),
  });
  return { driver, faults };
}

describe("guardDriver", () => {
  it("passes a well-behaved call straight through", async () => {
    const { driver, faults } = guard({});
    await expect(driver.readState({ connectionId: "c1", key: "1" })).resolves.toEqual({
      ok: true,
      value: STATE,
    });
    expect(faults).toEqual([]);
  });

  it("passes a legitimate Err through without calling it a fault", async () => {
    // "The light is unplugged" is normal for LAN hardware. Treating a valid
    // transport error as misbehaviour would fault every offline device.
    const { driver, faults } = guard({
      readState: async () => ({
        ok: false,
        error: { kind: "transport", message: "ECONNREFUSED", retryable: true },
      }),
    });
    const result = await driver.readState({ connectionId: "c1", key: "1" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("transport");
    expect(faults).toEqual([]);
  });

  it("keeps configSchema reachable", async () => {
    const { driver } = guard({ configSchema: { steps: [{ kind: "form" }] } });
    expect(driver.configSchema.steps).toHaveLength(1);
  });

  describe("turns every kind of misbehaviour into a ContractError", () => {
    const cases: readonly [string, Partial<Record<string, unknown>>, RegExp][] = [
      [
        "a synchronous throw",
        {
          readState: () => {
            throw new Error("kaboom");
          },
        },
        /threw instead of returning a Result: kaboom/,
      ],
      [
        "a rejected promise",
        { readState: async () => Promise.reject(new Error("async kaboom")) },
        /threw instead of returning a Result: async kaboom/,
      ],
      [
        "a non-Error throw",
        {
          readState: () => {
            throw "just a string";
          },
        },
        /just a string/,
      ],
      [
        "returning undefined",
        { readState: async () => undefined },
        /returned undefined/,
      ],
      ["returning a bare value", { readState: async () => STATE }, /not a Result/],
      [
        "an ok flag that is not a boolean",
        { readState: async () => ({ ok: "yes", value: STATE }) },
        /without a boolean `ok`/,
      ],
      [
        "an Err with no error object",
        { readState: async () => ({ ok: false }) },
        /without an `error` object/,
      ],
      [
        "an invented error kind",
        {
          readState: async () => ({ ok: false, error: { kind: "oops", message: "x" } }),
        },
        /not one of the five kinds/,
      ],
      [
        "an error with no message",
        { readState: async () => ({ ok: false, error: { kind: "device" } }) },
        /without a string `message`/,
      ],
      [
        "a payload that cannot cross the boundary",
        { readState: async () => ({ ok: true, value: { on: true, at: new Date() } }) },
        /cannot cross the plugin boundary/,
      ],
    ];

    it.each(cases)("%s", async (_label, overrides, expected) => {
      const { driver, faults } = guard(overrides);
      const result = await driver.readState({ connectionId: "c1", key: "1" });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("contract");
      expect(result.error.message).toMatch(expected);
      // Attribution: the message must name the plugin, driver and method, or a
      // ContractError in a log is unactionable.
      expect(result.error.message).toContain("hue/hue-lights.readState()");
      expect(faults).toHaveLength(1);
    });
  });

  it("names the path inside an unserialisable payload", async () => {
    const { driver } = guard({
      listDevices: async () => ({
        ok: true,
        value: [{ key: "a", supports: new Map() }],
      }),
    });
    const result = await driver.listDevices("c1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toMatch(/at result\.value\[0\]\.supports/);
    expect(result.error.detail?.path).toBe("result.value[0].supports");
  });

  it("never lets an exception escape, for any method", async () => {
    const boom = () => {
      throw new Error("x");
    };
    const { driver, faults } = guard({
      connect: boom,
      disconnect: boom,
      listDevices: boom,
      readState: boom,
      applyState: boom,
    });
    const outcomes = await Promise.all([
      driver.connect({}),
      driver.disconnect("c1"),
      driver.listDevices("c1"),
      driver.readState({ connectionId: "c1", key: "1" }),
      driver.applyState({ connectionId: "c1", key: "1" }, { on: false }),
    ]);
    expect(outcomes.every((outcome) => outcome.ok === false)).toBe(true);
    expect(faults).toHaveLength(5);
  });

  describe("attributes a fault to the right connection", () => {
    it("takes the id from the arguments for per-connection methods", async () => {
      const boom = () => {
        throw new Error("x");
      };
      const { driver, faults } = guard({
        disconnect: boom,
        listDevices: boom,
        readState: boom,
        applyState: boom,
      });
      await driver.disconnect("conn-a");
      await driver.listDevices("conn-b");
      await driver.readState({ connectionId: "conn-c", key: "1" });
      await driver.applyState({ connectionId: "conn-d", key: "1" }, {});
      expect(faults.map((fault) => fault.connectionId)).toEqual([
        "conn-a",
        "conn-b",
        "conn-c",
        "conn-d",
      ]);
    });

    it("takes the id from connect's own result", async () => {
      // connect is the one method whose connection id exists only in its return
      // value — so a bad payload on a *successful* connect still faults the
      // connection it just created.
      const { driver, faults } = guard({
        connect: async () => ({
          ok: true,
          value: { status: "connected", connectionId: "fresh", devices: [new Map()] },
        }),
      });
      await driver.connect({});
      expect(faults[0]?.connectionId).toBe("fresh");
    });

    it("leaves the connection unset when connect fails outright", async () => {
      const { driver, faults } = guard({
        connect: () => {
          throw new Error("bad ip");
        },
      });
      await driver.connect({});
      expect(faults[0]?.connectionId).toBeUndefined();
      expect(faults[0]?.method).toBe("connect");
    });

    it("does not fault a connection for a pending outcome", async () => {
      const { driver, faults } = guard({
        connect: async () => ({
          ok: true,
          value: { status: "pending", reason: "Waiting for link button" },
        }),
      });
      const result = await driver.connect({});
      expect(result.ok).toBe(true);
      expect(faults).toEqual([]);
    });
  });

  it("calls the underlying driver exactly once per call", async () => {
    const readState = vi.fn(async () => ({ ok: true as const, value: STATE }));
    const { driver } = guard({ readState });
    await driver.readState({ connectionId: "c1", key: "1" });
    expect(readState).toHaveBeenCalledTimes(1);
  });

  it("tolerates a missing fault sink", async () => {
    const driver = guardDriver(
      driverOf({
        readState: () => {
          throw new Error("x");
        },
      }),
      { pluginId: "hue", driverId: "hue-lights" },
    );
    await expect(
      driver.readState({ connectionId: "c1", key: "1" }),
    ).resolves.toMatchObject({ ok: false });
  });
});
