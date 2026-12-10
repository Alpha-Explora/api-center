import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvironmentSwitch } from "@/components/patterns/environment-switch";

describe("EnvironmentSwitch (segmented radio group)", () => {
  afterEach(cleanup);

  it("is a named radio group with the current environment checked", () => {
    render(<EnvironmentSwitch value="test" onChange={() => undefined} />);
    expect(screen.getByRole("radiogroup", { name: "Environment" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Test" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Live" }).getAttribute("aria-checked")).toBe("false");
  });

  it("is one Tab stop, and the arrow keys move the choice", async () => {
    const onChange = vi.fn();
    render(<EnvironmentSwitch value="test" onChange={onChange} />);
    const test = screen.getByRole("radio", { name: "Test" });
    const live = screen.getByRole("radio", { name: "Live" });
    expect(test.tabIndex).toBe(0);
    expect(live.tabIndex).toBe(-1);

    await act(async () => test.focus());
    await act(async () => {
      fireEvent.keyDown(test, { key: "ArrowRight" });
    });

    expect(onChange).toHaveBeenCalledWith("live");
  });

  it("does not report a change when the chosen environment is clicked again", () => {
    const onChange = vi.fn();
    render(<EnvironmentSwitch value="live" onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Live" }));
    expect(onChange).not.toHaveBeenCalled();
  });
});
