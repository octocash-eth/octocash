import { flushSync } from "react-dom";

/** Fades from the page before `update` to the page after it, where the browser can and the person wants motion. */
export function withViewTransition(update: () => void) {
  const canFade =
    typeof document.startViewTransition === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!canFade) {
    update();
    return;
  }
  // The browser takes its picture of the new page when the callback ends, so React has to be done by then.
  document.startViewTransition(() => flushSync(update));
}
