import * as React from "react";

/** The cards that make room wait until the ticked one is off the list. */
const ROOM: KeyframeAnimationOptions = {
  duration: 380,
  delay: 140,
  fill: "backwards",
  easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
};
const PICK_MS = 900;

/** Lifts off, flies to its place in front of the others, and lands with a ring that spreads. `by` can be 0. */
function pickFrames(by: number): Keyframe[] {
  const glow = "0 18px 40px -6px color-mix(in srgb, var(--primary) 65%, transparent)";
  const ring = (size: number, strength: number) =>
    `0 0 0 ${size}px color-mix(in srgb, var(--primary) ${strength}%, transparent)`;
  const none = "0 0 0 0 transparent";
  return [
    { offset: 0, transform: `translateY(${by}px) scale(1)`, boxShadow: `${ring(0, 0)}, ${none}`, zIndex: 3 },
    {
      offset: 0.2,
      transform: `translateY(${by}px) scale(1.05)`,
      boxShadow: `${ring(3, 100)}, ${glow}`,
      zIndex: 3,
      easing: "cubic-bezier(0.5, 0, 0.15, 1)",
    },
    { offset: 0.62, transform: "translateY(0px) scale(1.05)", boxShadow: `${ring(3, 100)}, ${glow}`, zIndex: 3 },
    { offset: 0.76, transform: "translateY(0px) scale(0.985)", boxShadow: `${ring(6, 70)}, ${none}`, zIndex: 3 },
    { offset: 1, transform: "translateY(0px) scale(1)", boxShadow: `${ring(18, 0)}, ${none}`, zIndex: 3 },
  ];
}

/** How far an animation has the element from its place right now. */
function currentShift(element: HTMLElement): number {
  const { transform } = getComputedStyle(element);
  return transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : 0;
}

interface Layout {
  ids: readonly string[];
  tops: Map<string, number>;
  width: number;
  ticked: readonly string[];
}

/**
 * When what was taken out is all above the screen, scrolls along with what is on it, so that it stays where it is. The
 * browser doesn't scroll by itself here (see `overflow-anchor` in the list).
 */
function holdInPlace(
  before: Layout,
  removed: readonly string[],
  cards: ReadonlyMap<string, HTMLElement>,
  screenTop: number,
) {
  const shiftOf = (id: string, card: HTMLElement) => card.offsetTop - (before.tops.get(id) ?? card.offsetTop);
  const last = Math.max(...removed.map((id) => before.ids.indexOf(id)));
  const anchor = before.ids.findIndex((id) => {
    const card = cards.get(id);
    return card !== undefined && card.getBoundingClientRect().top - shiftOf(id, card) >= screenTop;
  });
  if (anchor <= last) return;
  const id = before.ids[anchor];
  const card = cards.get(id);
  const shift = card ? shiftOf(id, card) : 0;
  if (shift !== 0) window.scrollBy({ top: shift, behavior: "instant" });
}

/**
 * Shows in a list, with one child per id, that a card is ticked: it flies to its place among the ticked ones, and the
 * others make room. One that is unticked is just gone from there, and nothing moves. Neither does any other change of
 * the list, such as new data or another page.
 * @param picked The ones that the person ticked, not the app. Only these stand out.
 * @param screenTop Down to where the list is covered, by a header that stays in place.
 */
export function useMovingRows<T extends HTMLElement>(
  ids: readonly string[],
  ticked: readonly string[],
  picked: ReadonlySet<string>,
  screenTop: () => number = () => 0,
): React.RefObject<T | null> {
  const listRef = React.useRef<T | null>(null);
  const last = React.useRef<Layout>(null);
  const running = React.useRef<Animation[]>([]);

  // After every render, because a card can also get taller while the order stays.
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const before = last.current;
    const cards = new Map(ids.map((id, index) => [id, list.children[index] as HTMLElement]));
    const tops = new Map([...cards].map(([id, card]) => [id, card.offsetTop]));
    const width = list.offsetWidth;
    last.current = { ids, tops, width, ticked };
    if (!before) return;
    const added = ticked.filter((id) => !before.ticked.includes(id));
    const removed = before.ticked.filter((id) => !ticked.includes(id));
    if (before.ids.join() === ids.join() && !added.some((id) => picked.has(id))) return;

    // Read everything before anything starts to move, also how far cards that still move have come.
    const moves = [...cards].flatMap(([id, card]) => {
      const top = before.tops.get(id);
      const by = top === undefined ? 0 : top + currentShift(card) - card.offsetTop;
      const isPicked = added.includes(id) && picked.has(id);
      return (Math.abs(by) < 1 && !isPicked) || removed.includes(id) ? [] : [{ card, by, isPicked }];
    });
    for (const animation of running.current) animation.cancel();
    running.current = [];

    // With another width, or when it was hidden, the earlier places say nothing.
    if (before.width !== width) return;
    if (added.length === 0) {
      if (removed.length > 0) holdInPlace(before, removed, cards, screenTop());
      return;
    }
    if (!list.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    running.current = moves.map(({ card, by, isPicked }) =>
      isPicked
        ? card.animate(pickFrames(by), { duration: PICK_MS, easing: "ease-out" })
        : card.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], ROOM),
    );
  });

  return listRef;
}
