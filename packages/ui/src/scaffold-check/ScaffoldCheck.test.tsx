import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ScaffoldCheck } from "./ScaffoldCheck";

describe("ScaffoldCheck", () => {
  it("mounts Radix primitives under React 19", () => {
    render(<ScaffoldCheck coreStatus="core 0.1.0 · ok" />);

    // Proves the unified `radix-ui` package resolves and its primitives mount
    // with correct ARIA roles — the scaffold's actual purpose.
    expect(screen.getByRole("switch")).toBeInTheDocument();
    expect(
      screen.getByRole("slider", { name: "Scaffold slider" }),
    ).toBeInTheDocument();
  });

  it("renders whatever core status it is handed, without interpreting it", () => {
    render(<ScaffoldCheck coreStatus="IPC failed: boom" />);
    expect(screen.getByText("IPC failed: boom")).toBeInTheDocument();
  });
});
