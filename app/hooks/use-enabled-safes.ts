import useLocalStorageState from "use-local-storage-state";
import { SAFES_ENABLED } from "~/data/features";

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

const NONE: string[] = [];

/**
 * The Safes the person turned on, lowercase, as stored. Every user of it sees a change at once. With Safes off there
 * are none, and what is stored stays for when they are on again.
 */
export function useEnabledSafes() {
  const [stored, ...rest] = useLocalStorageState<string[]>(STORAGE_KEY, { defaultValue: [] });
  return [SAFES_ENABLED ? stored : NONE, ...rest] as const;
}
