const LOCK_NAME = "octocash:run";
/** localStorage key with the id of the active run; other tabs get a "storage" event for it. */
export const ACTIVE_RUN_KEY = "octocash:active-run";

// Whether this tab holds the lock. Without navigator.locks (older browsers) this is the whole lock, so
// two tabs can still run at once; with it, it is what we know when query() fails.
let heldInThisTab = false;

function storeActiveRun(id: string) {
  try {
    localStorage.setItem(ACTIVE_RUN_KEY, id);
  } catch {
    // The lock itself doesn't depend on localStorage. Don't leave an older id next to the held lock.
    try {
      localStorage.removeItem(ACTIVE_RUN_KEY);
    } catch {
      // Nothing more to do.
    }
  }
}

function clearActiveRun(id: string) {
  try {
    if (localStorage.getItem(ACTIVE_RUN_KEY) === id) {
      localStorage.removeItem(ACTIVE_RUN_KEY);
    }
  } catch {
    // Nothing to clean up if storage is unavailable.
  }
}

function makeRelease(id: string, unlock: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearActiveRun(id);
    heldInThisTab = false;
    unlock();
  };
}

// Takes the one-run-at-a-time lock. Null when another run holds it (this tab or another).
export async function acquireRunLock(id: string): Promise<(() => void) | null> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) {
    if (heldInThisTab) return null;
    heldInThisTab = true;
    storeActiveRun(id);
    return makeRelease(id, () => {});
  }

  return new Promise((resolve) => {
    let unlock: () => void = () => {};
    const held = new Promise<void>((done) => {
      unlock = done;
    });
    locks
      .request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        heldInThisTab = true;
        storeActiveRun(id);
        resolve(makeRelease(id, unlock));
        await held;
      })
      .catch(() => resolve(null));
  });
}

// id is whatever the last run stored, held says whether anyone still holds the lock right now.
export async function currentRunLock(): Promise<{ id: string | null; held: boolean }> {
  let id: string | null = null;
  try {
    id = localStorage.getItem(ACTIVE_RUN_KEY);
  } catch {
    // Unreadable storage: no id.
  }

  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return { id, held: heldInThisTab };
  try {
    const { held } = await locks.query();
    return { id, held: (held ?? []).some((lock) => lock.name === LOCK_NAME) };
  } catch {
    return { id, held: heldInThisTab };
  }
}
