import useLocalStorageState from "use-local-storage-state";

const STORAGE_KEY = "octocash:enabled-safes";

/** The Safes the person turned on, lowercase, as stored. Every user of it sees a change at once. */
export function useEnabledSafes() {
  return useLocalStorageState<string[]>(STORAGE_KEY, { defaultValue: [] });
}
