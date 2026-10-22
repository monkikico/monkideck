/**
 * The renderer, against the **real** schemas two plugins ship.
 *
 * # Why a test in `packages/ui` may import a plugin
 *
 * ESLint forbids `packages/ui/**` from importing a driver, and rightly: the UI
 * must render from `DeviceDescriptor.supports` and never branch on which plugin
 * produced something. The rule carries `ignores: ["**\/__tests__/**"]`, and this
 * is why.
 *
 * A copy of Hue's schema pasted in here would pass forever after Hue's real one
 * changed. Importing the shipped article is the only version of this test that
 * can fail when it should — and it is confined to a file that ships nothing.
 *
 * # Getting a schema out of a plugin needs a context
 *
 * `configSchema` is a static property of a driver, and a driver is built by
 * `activate(ctx)`. The context here is the two fields the contract makes
 * mandatory and nothing else, which is enough because building a driver does no
 * I/O — that is `connect`'s job, and the contract says so.
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ConfigSchema, PluginContext } from "@monkideck/plugin-api";
import { activate as activateFake } from "@monkideck/plugin-fake";
import { activate as activateHue } from "@monkideck/plugin-hue";

import { ConfigForm } from "../ConfigForm";
import type { SplitValues } from "../validate";

/* -------------------------------------------------------------------------- */
/* The real schemas                                                           */
/* -------------------------------------------------------------------------- */

/** The minimum a context must be. Building a driver does no I/O. */
const STUB_CONTEXT: PluginContext = {
  pluginId: "under-test",
  log: () => undefined,
};

function schemaOf(
  activate: (ctx: PluginContext) => unknown,
  driverId: string,
): ConfigSchema {
  const exports = activate(STUB_CONTEXT) as {
    drivers?: Record<string, { configSchema: ConfigSchema }>;
  };
  const driver = exports.drivers?.[driverId];
  if (!driver) throw new Error(`no driver ${driverId}`);
  return driver.configSchema;
}

const HUE_SCHEMA = schemaOf(activateHue, "hue-light");
const FAKE_SCHEMA = schemaOf(activateFake, "fake-lights");

/** A secret field, which no shipped plugin declares — see the note below. */
const SECRET_SCHEMA: ConfigSchema = {
  steps: [
    {
      kind: "form",
      title: "Sign in",
      fields: [
        { kind: "text", key: "user", label: "User name", required: true },
        { kind: "secret", key: "token", label: "API token", required: true },
      ],
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Rendering from a schema alone                                              */
/* -------------------------------------------------------------------------- */

describe("rendering Hue's schema", () => {
  it("renders the address step from the schema alone", () => {
    render(<ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />);

    // Label, help and placeholder all come from the plugin, as text.
    expect(screen.getByRole("textbox", { name: /IP address/ })).toBeInTheDocument();
    expect(screen.getByText(/port 9123|HTTPS/i)).toBeInTheDocument();
  });

  it("renders the link-button step with an instruction and a progress bar", () => {
    render(
      <ConfigForm
        schema={HUE_SCHEMA}
        stepIndex={1}
        awaitState={{
          status: "waiting",
          reason: "Waiting for the link button",
          elapsedMs: 0,
        }}
        onSubmitStep={() => {}}
      />,
    );

    expect(screen.getByText(/round button/i)).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: /time remaining/i }),
    ).toBeInTheDocument();
    // The driver's own `pending` reason, verbatim.
    expect(screen.getByText(/Waiting for the link button/)).toBeInTheDocument();
  });

  it("applies the plugin's own pattern message", async () => {
    const user = userEvent.setup();
    const onSubmitStep = vi.fn();
    render(
      <ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={onSubmitStep} />,
    );

    await user.type(
      screen.getByRole("textbox", { name: /IP address/ }),
      "bridge.local",
    );
    await user.click(screen.getByRole("button", { name: /continue/i }));

    // Hue's `patternMessage`, not a generic one.
    expect(screen.getByRole("alert")).toHaveTextContent(
      /four numbers separated by dots/i,
    );
    expect(onSubmitStep).not.toHaveBeenCalled();
  });

  it("submits a valid address", async () => {
    const user = userEvent.setup();
    const onSubmitStep = vi.fn<(split: SplitValues) => void>();
    render(
      <ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={onSubmitStep} />,
    );

    await user.type(screen.getByRole("textbox", { name: /IP address/ }), "192.0.2.20");
    await user.click(screen.getByRole("button", { name: /continue/i }));

    expect(onSubmitStep).toHaveBeenCalledTimes(1);
    expect(onSubmitStep.mock.calls[0]?.[0]).toEqual({
      values: { ip: "192.0.2.20" },
      secrets: {},
    });
  });
});

describe("rendering plugin-fake's schema", () => {
  it("renders number fields with their declared bounds", () => {
    render(<ConfigForm schema={FAKE_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />);

    const devices = screen.getByRole("spinbutton", {
      name: /Devices in this connection/,
    });
    expect(devices).toHaveAttribute("min", "1");
    expect(devices).toHaveAttribute("max", "3");
  });

  it("rejects a number outside the plugin's range", async () => {
    const user = userEvent.setup();
    const onSubmitStep = vi.fn();
    render(
      <ConfigForm schema={FAKE_SCHEMA} stepIndex={0} onSubmitStep={onSubmitStep} />,
    );

    await user.type(
      screen.getByRole("spinbutton", { name: /Devices in this connection/ }),
      "9",
    );
    await user.click(screen.getByRole("button", { name: /continue/i }));

    expect(screen.getByRole("alert")).toHaveTextContent(/at most 3/);
    expect(onSubmitStep).not.toHaveBeenCalled();
  });

  it("renders both of its steps", () => {
    // A form step and an awaitAction step in one schema — the shape the
    // renderer has to handle without knowing which plugin it came from.
    const { rerender } = render(
      <ConfigForm schema={FAKE_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />,
    );
    expect(screen.getByRole("button", { name: /continue/i })).toBeInTheDocument();

    rerender(
      <ConfigForm
        schema={FAKE_SCHEMA}
        stepIndex={1}
        awaitState={{ status: "waiting", elapsedMs: 0 }}
        onSubmitStep={() => {}}
      />,
    );
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });
});

/* -------------------------------------------------------------------------- */
/* Secrets                                                                    */
/* -------------------------------------------------------------------------- */

describe("secret fields", () => {
  // Worth stating plainly: **no shipped plugin declares one.** Hue's application
  // key is issued by pairing rather than typed, and Elgato has no credential at
  // all. So this is the most speculative surface in the contract, and therefore
  // the part most likely to be wrong when something finally needs it.

  it("masks the value", () => {
    render(<ConfigForm schema={SECRET_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />);

    const token = screen.getByLabelText(/API token/);
    expect(token).toHaveAttribute("type", "password");
    // `off` is widely ignored on password inputs; `new-password` is what
    // actually stops a manager offering a saved credential.
    expect(token).toHaveAttribute("autocomplete", "new-password");
    expect(token).toHaveAttribute("spellcheck", "false");
  });

  it("hands the secret out separately from the config", async () => {
    const user = userEvent.setup();
    const onSubmitStep = vi.fn<(split: SplitValues) => void>();
    render(
      <ConfigForm schema={SECRET_SCHEMA} stepIndex={0} onSubmitStep={onSubmitStep} />,
    );

    await user.type(screen.getByRole("textbox", { name: /User name/ }), "someone");
    await user.type(screen.getByLabelText(/API token/), "s3cr3t-value");
    await user.click(screen.getByRole("button", { name: /continue/i }));

    const split = onSubmitStep.mock.calls[0]?.[0];
    expect(split?.values).toEqual({ user: "someone" });
    expect(split?.secrets).toEqual({ token: "s3cr3t-value" });
    // The config object is what gets persisted; the secret must not be in it.
    expect(JSON.stringify(split?.values)).not.toContain("s3cr3t-value");
  });

  it("never seeds a secret from initialValues", async () => {
    // Going back a step must not re-display a credential, and a caller that
    // offers one is refused rather than trusted.
    render(
      <ConfigForm
        schema={SECRET_SCHEMA}
        stepIndex={0}
        initialValues={{ user: "someone", token: "should-not-appear" }}
        onSubmitStep={() => {}}
      />,
    );

    expect(screen.getByRole("textbox", { name: /User name/ })).toHaveValue("someone");
    expect(screen.getByLabelText(/API token/)).toHaveValue("");
  });
});

/* -------------------------------------------------------------------------- */
/* Errors and state                                                           */
/* -------------------------------------------------------------------------- */

describe("errors", () => {
  it("shows a step-level error alongside the fields", () => {
    render(
      <ConfigForm
        schema={HUE_SCHEMA}
        stepIndex={0}
        stepError="192.0.2.20 is bridge AAAA, but this connection was paired with BBBB."
        onSubmitStep={() => {}}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/paired with BBBB/);
  });

  it("wires a field error to its input for assistive technology", async () => {
    const user = userEvent.setup();
    render(<ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />);

    await user.click(screen.getByRole("button", { name: /continue/i }));

    const input = screen.getByRole("textbox", { name: /IP address/ });
    expect(input).toHaveAttribute("aria-invalid", "true");
    // Both the help text and the error, in that order — a screen reader should
    // get the explanation and the problem, not one at the expense of the other.
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(describedBy.split(" ")).toHaveLength(2);
  });

  it("clears a field error as the user fixes it", async () => {
    const user = userEvent.setup();
    render(<ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={() => {}} />);

    await user.click(screen.getByRole("button", { name: /continue/i }));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    await user.type(screen.getByRole("textbox", { name: /IP address/ }), "1");
    // Still invalid, but shouting about it mid-edit is hostile.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reports an out-of-range step instead of rendering a blank panel", () => {
    render(<ConfigForm schema={HUE_SCHEMA} stepIndex={9} onSubmitStep={() => {}} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/no step 10/);
  });

  it("counts down the clamped timeout, not the one the plugin asked for", () => {
    // Neither shipped schema declares an out-of-range timing, so nothing else
    // here can see the clamp — and a renderer counting to eleven days while the
    // coordinator gives up at five minutes is worse than no countdown at all.
    const absurd: ConfigSchema = {
      steps: [
        {
          kind: "awaitAction",
          title: "Confirm",
          instruction: "Press the button.",
          pollIntervalMs: 1,
          timeoutMs: 999_999_999,
        },
      ],
    };
    render(
      <ConfigForm
        schema={absurd}
        stepIndex={0}
        awaitState={{ status: "waiting", elapsedMs: 0 }}
        onSubmitStep={() => {}}
      />,
    );

    // MAX_AWAIT_TIMEOUT_MS is five minutes.
    expect(screen.getByText(/300s left/)).toBeInTheDocument();
  });

  it("says nothing was changed when the wait times out", () => {
    render(
      <ConfigForm
        schema={HUE_SCHEMA}
        stepIndex={1}
        awaitState={{ status: "timedOut", elapsedMs: 60_000 }}
        onSubmitStep={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/Nothing was changed/i);
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
    // No progress bar once it has stopped: a bar that has stopped moving reads
    // as a hung app.
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("disables the controls while a connect is in flight", () => {
    render(
      <ConfigForm schema={HUE_SCHEMA} stepIndex={0} busy onSubmitStep={() => {}} />,
    );
    expect(screen.getByRole("textbox", { name: /IP address/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /connecting/i })).toBeDisabled();
  });
});

describe("the form as a form", () => {
  it("submits on Enter, which is what anyone typing an address expects", async () => {
    const user = userEvent.setup();
    const onSubmitStep = vi.fn();
    render(
      <ConfigForm schema={HUE_SCHEMA} stepIndex={0} onSubmitStep={onSubmitStep} />,
    );

    await user.type(
      screen.getByRole("textbox", { name: /IP address/ }),
      "192.0.2.20{Enter}",
    );
    expect(onSubmitStep).toHaveBeenCalledTimes(1);
  });

  it("gives two forms on one screen distinct element ids", () => {
    render(
      <>
        <ConfigForm
          schema={HUE_SCHEMA}
          stepIndex={0}
          idPrefix="first"
          onSubmitStep={() => {}}
        />
        <ConfigForm
          schema={HUE_SCHEMA}
          stepIndex={0}
          idPrefix="second"
          onSubmitStep={() => {}}
        />
      </>,
    );

    const inputs = screen.getAllByRole("textbox", { name: /IP address/ });
    expect(inputs).toHaveLength(2);
    // Duplicate ids would make a label point at the wrong input, which is the
    // sort of thing that only shows up once two connections are being added.
    expect(inputs[0]?.id).not.toBe(inputs[1]?.id);
  });
});
