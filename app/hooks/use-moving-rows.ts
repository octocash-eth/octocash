import * as React from "react";

const TIMING: KeyframeAnimationOptions = { duration: 320, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };

/** How far an animation has the element from its place right now. */
function currentShift(element: HTMLElement): number {
  const { transform } = getComputedStyle(element);
  return transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : 0;
}

/**
 * Moves the children of a list to their new places when `cause` changes together with `ids`, one per child. Every other
 * change of the list, such as new data or another page, is just shown.
 */
export function useMovingRows<T extends HTMLElement>(ids: readonly string[], cause: string): React.RefObject<T | null> {
  const listRef = React.useRef<T | null>(null);
  const last = React.useRef<{ tops: Map<string, number>; order: string; width: number; cause: string }>(null);
  const running = React.useRef<Animation[]>([]);

  // After every render, because a card can also get taller while the order stays.
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const before = last.current;
    const cards = ids.map((id, index) => [id, list.children[index] as HTMLElement] as const);
    const tops = new Map(cards.map(([id, card]) => [id, card.offsetTop]));
    const order = ids.join();
    const width = list.offsetWidth;
    last.current = { tops, order, width, cause };
    if (!before || before.order === order) return;

    // Read everything before anything starts to move, also how far cards that still move have come.
    const moves = cards.flatMap(([id, card]) => {
      const top = before.tops.get(id);
      const by = top === undefined ? 0 : top + currentShift(card) - card.offsetTop;
      return Math.abs(by) < 1 ? [] : [{ card, by }];
    });
    for (const animation of running.current) animation.cancel();
    running.current = [];

    // With another width, or when it was hidden, the earlier places say nothing.
    if (before.cause === cause || before.width !== width) return;
    if (!list.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // The card that goes the farthest passes in front of the others, which only make room.
    const farthest = Math.max(...moves.map(({ by }) => Math.abs(by)));
    running.current = moves.map(({ card, by }) => {
      const zIndex = Math.abs(by) === farthest ? 2 : 1;
      return card.animate(
        [
          { transform: `translateY(${by}px)`, zIndex },
          { transform: "none", zIndex },
        ],
        TIMING,
      );
    });
  });

  return listRef;
}
