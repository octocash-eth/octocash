import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { acquireRunLock, currentRunLock } from "./run-lock";

const ACTIVE_KEY = "octocash:active-run";

// A minimal navigator.locks: exclusive locks by name, ifAvailable, and query().
function installFakeLocks(options: { rejectRequest?: boolean; rejectQuery?: boolean } = {}) {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, opts: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<void>) => {
      if (options.rejectRequest) throw new Error("denied");
      if (held.has(name)) {
        if (opts.ifAvailable) return callback(null);
        throw new Error("not supported by the fake");
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
    query: async () => {
      if (options.rejectQuery) throw new Error("query failed");
      return { held: [...held].map((name) => ({ name })), pending: [] };
    },
  };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return { held };
}

// The lock is given up a few microtasks after release(), as it is for the real thing.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function removeLocks() {
  Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
}

describe("run lock with navigator.locks", () => {
  beforeEach(() => {
    localStorage.clear();
    installFakeLocks();
  });
  afterEach(() => {
    removeLocks();
    localStorage.clear();
  });

  test("the second acquire gets null until the first is released", async () => {
    const release = await acquireRunLock("a");
    expect(release).toBeTypeOf("function");
    expect(await acquireRunLock("b")).toBeNull();
    release?.();
    await settle();
    const again = await acquireRunLock("b");
    expect(again).toBeTypeOf("function");
    again?.();
  });

  test("the same id held by this tab or by another tab is not acquired twice", async () => {
    const release = await acquireRunLock("same");
    expect(await acquireRunLock("same")).toBeNull();
    release?.();
  });

  test("a lock held by another tab (not taken through this module) blocks acquire and shows in currentRunLock", async () => {
    const { held } = installFakeLocks();
    held.add("octocash:run");
    localStorage.setItem(ACTIVE_KEY, "other-tab-run");
    expect(await acquireRunLock("mine")).toBeNull();
    expect(await currentRunLock()).toEqual({ id: "other-tab-run", held: true });
  });

  test("the id is stored while held and removed on release", async () => {
    const release = await acquireRunLock("run-1");
    expect(localStorage.getItem(ACTIVE_KEY)).toBe("run-1");
    expect(await currentRunLock()).toEqual({ id: "run-1", held: true });
    release?.();
    expect(localStorage.getItem(ACTIVE_KEY)).toBeNull();
  });

  test("release only removes the stored id when it is still ours", async () => {
    const release = await acquireRunLock("run-1");
    localStorage.setItem(ACTIVE_KEY, "someone-else");
    release?.();
    expect(localStorage.getItem(ACTIVE_KEY)).toBe("someone-else");
  });

  test("releasing twice is harmless and does not release a later holder", async () => {
    const first = await acquireRunLock("a");
    first?.();
    await settle();
    const second = await acquireRunLock("b");
    first?.();
    expect(localStorage.getItem(ACTIVE_KEY)).toBe("b");
    expect(await acquireRunLock("c")).toBeNull();
    second?.();
  });

  test("a lock that is gone doesn't count as held, even with a stored id", async () => {
    localStorage.setItem(ACTIVE_KEY, "closed-tab-run");
    expect(await currentRunLock()).toEqual({ id: "closed-tab-run", held: false });
  });

  test("currentRunLock without any id is null and not held", async () => {
    expect(await currentRunLock()).toEqual({ id: null, held: false });
  });

  test("a rejected locks.request means not acquired instead of hanging", async () => {
    installFakeLocks({ rejectRequest: true });
    expect(await acquireRunLock("a")).toBeNull();
  });

  test("8: when the id can't be stored, an old id doesn't stay next to the held lock", async () => {
    localStorage.setItem(ACTIVE_KEY, "old-run");
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("full");
    };
    try {
      const release = await acquireRunLock("new-run");
      expect(release).toBeTypeOf("function");
      expect(localStorage.getItem(ACTIVE_KEY)).toBeNull();
      release?.();
    } finally {
      Storage.prototype.setItem = original;
    }
  });

  test("9: when query() fails, a lock this tab holds still counts as held", async () => {
    const release = await acquireRunLock("a");
    installFakeLocks({ rejectQuery: true });
    expect((await currentRunLock()).held).toBe(true);
    release?.();
    expect((await currentRunLock()).held).toBe(false);
  });

  test("a failing localStorage doesn't break the lock", async () => {
    const original = Storage.prototype.setItem;
    const originalRemove = Storage.prototype.removeItem;
    Storage.prototype.setItem = () => {
      throw new Error("full");
    };
    Storage.prototype.removeItem = () => {
      throw new Error("blocked");
    };
    try {
      const release = await acquireRunLock("a");
      expect(release).toBeTypeOf("function");
      expect(await acquireRunLock("b")).toBeNull();
      expect(() => release?.()).not.toThrow();
      await settle();
      const next = await acquireRunLock("b");
      expect(next).toBeTypeOf("function");
      next?.();
    } finally {
      Storage.prototype.setItem = original;
      Storage.prototype.removeItem = originalRemove;
    }
  });
});

describe("run lock without navigator.locks", () => {
  beforeEach(() => {
    localStorage.clear();
    removeLocks();
  });
  afterEach(() => localStorage.clear());

  test("without navigator.locks it works within the tab", async () => {
    const release = await acquireRunLock("a");
    expect(release).toBeTypeOf("function");
    expect(await acquireRunLock("b")).toBeNull();
    expect(await acquireRunLock("a")).toBeNull();
    expect(await currentRunLock()).toEqual({ id: "a", held: true });
    release?.();
    expect(await currentRunLock()).toEqual({ id: null, held: false });
    const again = await acquireRunLock("b");
    expect(again).toBeTypeOf("function");
    again?.();
  });

  test("releasing twice is harmless", async () => {
    const first = await acquireRunLock("a");
    first?.();
    const second = await acquireRunLock("b");
    first?.();
    expect(await acquireRunLock("c")).toBeNull();
    second?.();
  });
});
