import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useMovingRows } from "./use-moving-rows";

function List({ ids, cause }: { ids: string[]; cause: string }) {
  const ref = useMovingRows<HTMLDivElement>(ids, cause);
  return (
    <div ref={ref}>
      {ids.map((id) => (
        <p key={id}>{id}</p>
      ))}
    </div>
  );
}

/** What was animated, by card: from how far. */
let moved: Record<string, string> = {};
let isReduced = false;
let width = 400;

beforeEach(() => {
  moved = {};
  isReduced = false;
  width = 400;
  // Each card is 50 px high.
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return [...(this.parentElement?.children ?? [])].indexOf(this) * 50;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => width);
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    moved[this.textContent ?? ""] = String(frames[0].transform);
    return { cancel: () => {} } as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: isReduced }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

test("a changed cause moves the cards that change place, and new ones are just there", () => {
  const view = render(<List ids={["a", "b", "c"]} cause="" />);
  expect(moved).toEqual({});
  view.rerender(<List ids={["c", "a", "b"]} cause="c" />);
  expect(moved).toEqual({ c: "translateY(100px)", a: "translateY(-50px)", b: "translateY(-50px)" });
  moved = {};
  view.rerender(<List ids={["new", "c", "a"]} cause="c, new" />);
  expect(moved).toEqual({ c: "translateY(-50px)", a: "translateY(-50px)" });
});

test("another order or other cards for any other reason don't move", () => {
  const view = render(<List ids={["a", "b", "c"]} cause="" />);
  view.rerender(<List ids={["c", "b", "a"]} cause="" />);
  view.rerender(<List ids={["c", "new", "b", "a"]} cause="" />);
  view.rerender(<List ids={["d", "e"]} cause="" />);
  expect(moved).toEqual({});
});

test("nothing moves with the same order, another width, or when motion is reduced", () => {
  const view = render(<List ids={["a", "b"]} cause="1" />);
  view.rerender(<List ids={["a", "b"]} cause="2" />);
  width = 300;
  view.rerender(<List ids={["b", "a"]} cause="3" />);
  isReduced = true;
  view.rerender(<List ids={["a", "b"]} cause="4" />);
  expect(moved).toEqual({});
});
