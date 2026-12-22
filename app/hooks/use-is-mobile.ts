import { useSyncExternalStore } from "react";

/** Tailwind's `md` breakpoint, 768 px. */
const DESKTOP_QUERY = "(min-width: 48rem)";

function subscribe(onChange: () => void) {
  const query = window.matchMedia(DESKTOP_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * True below Tailwind's `md` breakpoint. For layouts that behave differently, not just look different; use `md:`
 * classes otherwise. Prerendered markup gets the desktop layout.
 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => !window.matchMedia(DESKTOP_QUERY).matches,
    () => false,
  );
}
