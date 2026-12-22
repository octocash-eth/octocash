import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useMovingRows } from "./use-moving-rows";

function List({ ids, ticked = [], picked = ticked }: { ids: string[]; ticked?: string[]; picked?: string[] }) {
  const ref = useMovingRows<HTMLDivElement>(ids, ticked, new Set(picked), () => covered);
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
let scrolled = 0;
let covered = 0;

beforeEach(() => {
  moved = {};
  isReduced = false;
  width = 400;
  scrolled = 0;
  covered = 0;
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.offsetTop - scrolled, width, 50);
  });
  // Each card is 50 px high.
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return [...(this.parentElement?.children ?? [])].indexOf(this) * 50;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => width);
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    moved[this.textContent ?? ""] = `${frames[0].transform}${frames.length > 2 ? " in front" : ""}`;
    return { cancel: () => {} } as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: isReduced }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

/** The card that stands out has more frames than those that make room. */
const PICKED = " in front";

test("a ticked card flies to its place, and the others make room", () => {
  const view = render(<List ids={["a", "b", "c"]} />);
  expect(moved).toEqual({});
  view.rerender(<List ids={["c", "a", "b"]} ticked={["c"]} />);
  expect(moved).toEqual({
    c: `translateY(100px) scale(1)${PICKED}`,
    a: "translateY(-50px)",
    b: "translateY(-50px)",
  });
});

test("one that is already in its place stands out too, but not when the app ticks it", () => {
  const view = render(<List ids={["a", "b"]} />);
  view.rerender(<List ids={["a", "b"]} ticked={["a"]} picked={[]} />);
  expect(moved).toEqual({});
  view.rerender(<List ids={["a", "b"]} ticked={["a", "b"]} picked={["b"]} />);
  expect(moved).toEqual({ b: `translateY(0px) scale(1)${PICKED}` });
});

test("an unticked card is just gone: nothing moves, and nothing scrolls while it was on the screen", () => {
  const view = render(<List ids={["b", "c", "a", "d"]} ticked={["b", "c"]} picked={[]} />);
  view.rerender(<List ids={["c", "a", "b", "d"]} ticked={["c"]} picked={[]} />);
  expect(moved).toEqual({});
  expect(window.scrollBy).not.toHaveBeenCalled();
});

test("when it was above the screen, what is on the screen stays where it is", () => {
  const view = render(<List ids={["x", "y", "a", "b", "c"]} ticked={["x", "y"]} picked={[]} />);
  scrolled = 120; // "b" is the first that is fully shown
  view.rerender(<List ids={["a", "b", "c"]} />);
  expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: -100, behavior: "instant" });
  expect(moved).toEqual({});
});

test("a card that starts behind the header is above the screen too", () => {
  const view = render(<List ids={["x", "a", "b"]} ticked={["x"]} picked={[]} />);
  covered = 40;
  scrolled = 10;
  view.rerender(<List ids={["a", "b"]} />);
  expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: -50, behavior: "instant" });
});

test("another order or other cards for any other reason don't move", () => {
  const view = render(<List ids={["a", "b", "c"]} />);
  view.rerender(<List ids={["c", "b", "a"]} />);
  view.rerender(<List ids={["c", "new", "b", "a"]} />);
  view.rerender(<List ids={["d", "e"]} />);
  expect(moved).toEqual({});
  expect(window.scrollBy).not.toHaveBeenCalled();
});

test("nothing moves with another width, or when motion is reduced", () => {
  const view = render(<List ids={["a", "b"]} />);
  width = 300;
  view.rerender(<List ids={["b", "a"]} ticked={["b"]} />);
  isReduced = true;
  view.rerender(<List ids={["a", "b"]} ticked={["b", "a"]} />);
  expect(moved).toEqual({});
});
