import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { type DashboardMode, ModeSwitch } from "./mode-switch";

function Page({ onChange }: { onChange?: (mode: DashboardMode) => void }) {
  const [mode, setMode] = useState<DashboardMode>("consolidate");
  return (
    <ModeSwitch
      mode={mode}
      onChange={(next) => {
        onChange?.(next);
        setMode(next);
      }}
    />
  );
}

const drop = () => document.querySelector<HTMLElement>("[data-slot=mode-drop]");
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => {
  Reflect.deleteProperty(document, "startViewTransition");
  vi.unstubAllGlobals();
});

test("one drop moves to the side that is selected, and is still when the page opens", async () => {
  render(<Page />);
  const before = drop();
  expect(before).toHaveAttribute("data-side", "left");
  expect(before).not.toHaveAttribute("data-moved");

  await userEvent.click(button("Send exact amount"));
  expect(drop()).toBe(before);
  expect(before).toHaveAttribute("data-side", "right");
  expect(before).toHaveAttribute("data-moved");
  expect(button("Send exact amount")).toHaveAttribute("aria-pressed", "true");
  expect(button("Consolidate")).toHaveAttribute("aria-pressed", "false");
});

test("the page fades: the new mode is there when the browser takes its picture", async () => {
  const seen: (string | undefined)[] = [];
  const start = vi.fn((update: () => void) => {
    update();
    seen.push(drop()?.dataset.side);
  });
  Object.assign(document, { startViewTransition: start });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const onChange = vi.fn();
  render(<Page onChange={onChange} />);

  await userEvent.click(button("Send exact amount"));
  expect(seen).toEqual(["right"]);

  // It is selected already.
  await userEvent.click(button("Send exact amount"));
  expect(start).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledTimes(1);
});

test("without a fade for who doesn't want motion", async () => {
  const start = vi.fn();
  Object.assign(document, { startViewTransition: start });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  render(<Page />);

  await userEvent.click(button("Send exact amount"));
  expect(start).not.toHaveBeenCalled();
  expect(drop()).toHaveAttribute("data-side", "right");
});
