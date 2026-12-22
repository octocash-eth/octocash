import { useSyncExternalStore } from "react";

const subscribeToNothing = () => () => {};

/** False in the prerendered page and while React takes it over: until then neither the address nor the records are known. */
export function useIsHydrated() {
  return useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
}
