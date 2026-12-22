import useLocalStorageState from "use-local-storage-state";

const STORAGE_KEY = "octocash:enabled-safes";

/** What is stored at this moment: another tab can have saved something that this one didn't hear of yet. */
export function storedSafesNow(): string[] | null {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    return Array.isArray(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** The Safes the person turned on, lowercase, as stored. Every user of it sees a change at once. */
export function useEnabledSafes() {
  return useLocalStorageState<string[]>(STORAGE_KEY, { defaultValue: [] });
}
