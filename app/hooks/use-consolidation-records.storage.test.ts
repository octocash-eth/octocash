import { act, renderHook } from "@testing-library/react";
import { parse, stringify } from "superjson";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { findRecord, forgetUnsavedConsolidations, getSnapshot } from "~/lib/consolidation-store";
import { openSends } from "~/lib/open-sends";
import type { ConsolidationState } from "~/lib/types";
import { storeConsolidation, useConsolidationRecords } from "./use-consolidation-records";

// These tests use the real store, the real localStorage and the real superjson.
const KEY = "octocash:consolidations";

/** The record as the app reads it. */
const readRecord = (id: string) => findRecord(getSnapshot(), id);

const makeState = (overrides?: Partial<ConsolidationState>): ConsolidationState => ({
  id: "a",
  plan: [],
  currentStepIndex: 0,
  status: "ready",
  results: {},
  sourceTokens: [],
  destinationToken: {
    token: "0x1234567890123456789012345678901234567890",
    chainId: 1,
    walletAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
    symbol: "USDC",
    decimals: 6,
  },
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

// What another tab does: write straight to storage and fire the event that only other tabs get.
function otherTabWrites(map: Record<string, ConsolidationState>) {
  localStorage.setItem(KEY, stringify(map));
  window.dispatchEvent(new StorageEvent("storage", { key: KEY, storageArea: localStorage }));
}

function failWrites() {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  return () => {
    Storage.prototype.setItem = original;
  };
}

describe("direct storage access", () => {
  beforeEach(() => {
    localStorage.clear();
    forgetUnsavedConsolidations();
  });
  afterEach(() => localStorage.clear());

  test("what another tab wrote is read", () => {
    localStorage.setItem(KEY, stringify({ a: makeState({ updatedAt: 5 }) }));
    expect(readRecord("a")?.updatedAt).toBe(5);
    expect(readRecord("missing")).toBeUndefined();
  });

  test("a value that can't be parsed gives no records", () => {
    localStorage.setItem(KEY, "{not json");
    expect(readRecord("a")).toBeUndefined();
  });

  test("a record saved by the current version loads, with bigint and Date intact", () => {
    const state = makeState({
      results: { x: { amount: 5n, at: new Date(7) } },
    } as unknown as Partial<ConsolidationState>);
    localStorage.setItem(KEY, stringify({ a: state }));
    const read = readRecord("a") as unknown as { results: { x: { amount: bigint; at: Date } } };
    expect(read.results.x.amount).toBe(5n);
    expect(read.results.x.at).toEqual(new Date(7));
  });

  test("storeConsolidation writes only its own record and keeps the others", () => {
    localStorage.setItem(KEY, stringify({ b: makeState({ id: "b" }) }));
    expect(storeConsolidation(makeState({ id: "a" }))).toBe(true);
    const stored = parse(localStorage.getItem(KEY) ?? "") as Record<string, ConsolidationState>;
    expect(Object.keys(stored).sort()).toEqual(["a", "b"]);
  });

  test("storeConsolidation works when nothing is stored yet", () => {
    expect(storeConsolidation(makeState())).toBe(true);
    expect(readRecord("a")?.id).toBe("a");
  });

  test("storeConsolidation is false when setItem throws", () => {
    const restore = failWrites();
    try {
      expect(storeConsolidation(makeState())).toBe(false);
    } finally {
      restore();
    }
  });

  test("storeConsolidation doesn't wipe the other records when the stored value can't be parsed", () => {
    localStorage.setItem(KEY, "{not json");
    expect(storeConsolidation(makeState())).toBe(false);
    expect(localStorage.getItem(KEY)).toBe("{not json");
  });

  test("storeConsolidation is false when reading storage throws", () => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = () => {
      throw new Error("SecurityError");
    };
    try {
      expect(storeConsolidation(makeState())).toBe(false);
      expect(readRecord("a")).toBeUndefined();
    } finally {
      Storage.prototype.getItem = original;
    }
  });
});

describe("hooks and direct writes", () => {
  beforeEach(() => {
    localStorage.clear();
    forgetUnsavedConsolidations();
  });
  afterEach(() => localStorage.clear());

  test("a hook in this tab shows a record written by storeConsolidation", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    expect(result.current.consolidations).toEqual([]);
    act(() => {
      storeConsolidation(makeState({ status: "executing" }));
    });
    expect(result.current.getConsolidation("a")?.status).toBe("executing");
  });

  test("saveConsolidation keeps a record another tab added meanwhile", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    // Written behind the hook's back, with no event: the hook's copy is older than storage.
    localStorage.setItem(KEY, stringify({ a: makeState({ id: "a" }), b: makeState({ id: "b" }) }));
    act(() => result.current.saveConsolidation(makeState({ id: "a", status: "completed" })));
    const stored = parse(localStorage.getItem(KEY) ?? "") as Record<string, ConsolidationState>;
    expect(Object.keys(stored).sort()).toEqual(["a", "b"]);
    expect(stored.a.status).toBe("completed");
  });

  test("removeConsolidation doesn't bring back a record another tab removed", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => {
      result.current.saveConsolidation(makeState({ id: "a" }));
      result.current.saveConsolidation(makeState({ id: "b" }));
    });
    localStorage.setItem(KEY, stringify({ b: makeState({ id: "b" }), c: makeState({ id: "c" }) }));
    act(() => result.current.removeConsolidation("b"));
    const stored = parse(localStorage.getItem(KEY) ?? "") as Record<string, ConsolidationState>;
    expect(Object.keys(stored)).toEqual(["c"]);
  });

  test.each(["removeConsolidation", "clearAll"] as const)("%s keeps what an older run may still have out", (how) => {
    const token = { token: `0x${"1".repeat(40)}`, amount: 1n, chainId: 1, walletAddress: `0x${"2".repeat(40)}` };
    const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: `0x${"3".repeat(64)}`, isFinalCall: true }] };
    const step = { id: "swap", type: "swap", status: "skipped", chainId: 1, inputTokens: [token], outputToken: token };
    localStorage.setItem(KEY, stringify({ a: makeState({ plan: [{ ...step, attempt }] as never }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => (how === "clearAll" ? result.current.clearAll([]) : result.current.removeConsolidation("a")));
    expect(result.current.consolidations).toEqual([]);
    expect(openSends()).toMatchObject([{ runId: "a", nonce: 5 }]);
  });

  test("clearAll doesn't drop a record another tab added", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    localStorage.setItem(KEY, stringify({ a: makeState({ id: "a" }), z: makeState({ id: "z" }) }));
    act(() => result.current.clearAll([]));
    const stored = parse(localStorage.getItem(KEY) ?? "") as Record<string, ConsolidationState>;
    expect(Object.keys(stored)).toEqual(["z"]);
  });

  test("a hook shows a change from another tab", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => otherTabWrites({ q: makeState({ id: "q" }) }));
    expect(result.current.getConsolidation("q")).toBeDefined();
  });

  test("when storage is full the record is still shown, and the stored value wins once a save works", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    try {
      act(() => result.current.saveConsolidation(makeState({ id: "a", status: "paused", updatedAt: 1 })));
      expect(result.current.getConsolidation("a")?.status).toBe("paused");
    } finally {
      restore();
    }
    // Another tab stores a newer copy of the record.
    act(() => otherTabWrites({ a: makeState({ id: "a", status: "completed", updatedAt: 2 }) }));
    expect(result.current.getConsolidation("a")?.status).toBe("completed");
    act(() => result.current.saveConsolidation(makeState({ id: "b" })));
    expect(result.current.getConsolidation("a")?.status).toBe("completed");
  });
});

const read = () => parse<Record<string, ConsolidationState>>(localStorage.getItem(KEY) ?? stringify({}));

describe("after a failed save", () => {
  beforeEach(() => {
    localStorage.clear();
    forgetUnsavedConsolidations();
  });
  afterEach(() => localStorage.clear());

  test("1: a later save that works doesn't overwrite what another tab stored or bring back what it removed", () => {
    localStorage.setItem(KEY, stringify({ x: makeState({ id: "x" }), y: makeState({ id: "y" }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.saveConsolidation(makeState({ id: "a", updatedAt: 5 })));
    restore();
    // Another tab removes x and changes y.
    act(() => otherTabWrites({ y: makeState({ id: "y", status: "completed" }) }));
    act(() => result.current.saveConsolidation(makeState({ id: "b" })));
    const stored = read();
    expect(Object.keys(stored).sort()).toEqual(["a", "b", "y"]);
    expect(stored.y.status).toBe("completed");
  });

  test("2: storeConsolidation after a failure with no hook mounted, then a hook mounted later, shows the stored record", () => {
    const first = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => first.result.current.saveConsolidation(makeState({ id: "a", status: "paused", updatedAt: 1 })));
    first.unmount();
    restore();
    expect(storeConsolidation(makeState({ id: "a", status: "completed", updatedAt: 2 }))).toBe(true);
    const later = renderHook(() => useConsolidationRecords());
    expect(later.result.current.getConsolidation("a")?.status).toBe("completed");
    act(() => later.result.current.saveConsolidation(makeState({ id: "b" })));
    expect(read().a.status).toBe("completed");
  });

  test("2: a failed storeConsolidation with no hook mounted leaves no phantom record for a hook mounted later", () => {
    const restore = failWrites();
    act(() => {
      expect(storeConsolidation(makeState({ id: "a" }))).toBe(false);
    });
    restore();
    expect(read()).toEqual({});
    const later = renderHook(() => useConsolidationRecords());
    expect(later.result.current.getConsolidation("a")).toBeUndefined();
  });

  test("3: a saveConsolidation captured before the failure still keeps a and b", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const save = result.current.saveConsolidation;
    const restore = failWrites();
    try {
      act(() => save(makeState({ id: "a" })));
      act(() => save(makeState({ id: "b" })));
      expect(result.current.consolidations.map((c) => c.id).sort()).toEqual(["a", "b"]);
    } finally {
      restore();
    }
  });

  test("3: a save captured before storage came back is written together with the records kept in memory", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const save = result.current.saveConsolidation;
    const restore = failWrites();
    act(() => save(makeState({ id: "a" })));
    restore();
    act(() => save(makeState({ id: "b" })));
    expect(Object.keys(read()).sort()).toEqual(["a", "b"]);
  });

  test("4: clearAll with blocked storage empties the screen", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    try {
      act(() => result.current.saveConsolidation(makeState({ id: "a" })));
      act(() => result.current.clearAll([]));
      expect(result.current.consolidations).toEqual([]);
    } finally {
      restore();
    }
  });

  test("4: clearAll with blocked storage hides stored records too, and keeps the next save", () => {
    localStorage.setItem(KEY, stringify({ s: makeState({ id: "s" }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.clearAll([]));
    expect(result.current.consolidations).toEqual([]);
    restore();
    act(() => result.current.saveConsolidation(makeState({ id: "n" })));
    expect(Object.keys(read())).toEqual(["n"]);
  });

  test("5: records that exist only in memory reach storage with the next write that works", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.saveConsolidation(makeState({ id: "m", updatedAt: 3 })));
    restore();
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(read()).sort()).toEqual(["m", "z"]);
  });

  test("a record kept in memory gives way to a stored one with a newer updatedAt", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.saveConsolidation(makeState({ id: "a", status: "paused", updatedAt: 1 })));
    restore();
    act(() => otherTabWrites({ a: makeState({ id: "a", status: "completed", updatedAt: 9 }) }));
    expect(result.current.getConsolidation("a")?.status).toBe("completed");
  });

  test("a removal that couldn't be written stays hidden, and is written later", () => {
    localStorage.setItem(KEY, stringify({ a: makeState({ id: "a" }), b: makeState({ id: "b" }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.removeConsolidation("a"));
    expect(result.current.getConsolidation("a")).toBeUndefined();
    restore();
    act(() => result.current.saveConsolidation(makeState({ id: "c" })));
    expect(Object.keys(read()).sort()).toEqual(["b", "c"]);
  });

  test("storeConsolidation that fails leaves what was kept in memory as it was", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    expect(storeConsolidation(makeState({ id: "q" }))).toBe(false);
    restore();
    expect(result.current.consolidations.map((c) => c.id)).toEqual(["a"]);
  });

  test("two hooks mounted at once show the same records and both see a change", () => {
    const one = renderHook(() => useConsolidationRecords());
    const two = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    act(() => one.result.current.saveConsolidation(makeState({ id: "a" })));
    restore();
    expect(two.result.current.getConsolidation("a")).toBeDefined();
    act(() => two.result.current.saveConsolidation(makeState({ id: "b" })));
    expect(one.result.current.consolidations.map((c) => c.id).sort()).toEqual(["a", "b"]);
    expect(Object.keys(read()).sort()).toEqual(["a", "b"]);
  });

  test("blocked storage the whole time: saves, removals and reads still work in memory", () => {
    const originalGet = Storage.prototype.getItem;
    Storage.prototype.getItem = () => {
      throw new Error("SecurityError");
    };
    const restore = failWrites();
    try {
      const { result } = renderHook(() => useConsolidationRecords());
      act(() => result.current.saveConsolidation(makeState({ id: "a" })));
      act(() => result.current.saveConsolidation(makeState({ id: "b" })));
      act(() => result.current.removeConsolidation("a"));
      expect(result.current.consolidations.map((c) => c.id)).toEqual(["b"]);
    } finally {
      restore();
      Storage.prototype.getItem = originalGet;
    }
  });

  test("7: a missing key means no records, not the old copy", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    localStorage.removeItem(KEY);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage }));
    });
    expect(result.current.consolidations).toEqual([]);
    act(() => result.current.saveConsolidation(makeState({ id: "b" })));
    expect(Object.keys(read())).toEqual(["b"]);
  });

  test("6: a value that can't be parsed is not wiped by a save or a removal, and the record is still shown", () => {
    localStorage.setItem(KEY, "{not json");
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    act(() => result.current.removeConsolidation("zzz"));
    expect(localStorage.getItem(KEY)).toBe("{not json");
    expect(result.current.getConsolidation("a")).toBeDefined();
  });

  test("6: clearAll may replace a value that can't be parsed", () => {
    localStorage.setItem(KEY, "{not json");
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.clearAll([]));
    expect(read()).toEqual({});
  });

  test("clearAll keeps the given runs", () => {
    localStorage.setItem(KEY, stringify({ a: makeState({ id: "a" }), b: makeState({ id: "b" }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.clearAll(["b"]));
    expect(Object.keys(read())).toEqual(["b"]);
  });

  test("clearAll keeps the given runs when nothing can be written", () => {
    localStorage.setItem(KEY, stringify({ a: makeState({ id: "a" }) }));
    const { result } = renderHook(() => useConsolidationRecords());
    const restore = failWrites();
    try {
      act(() => result.current.saveConsolidation(makeState({ id: "b" })));
      act(() => result.current.clearAll(["b"]));
      expect(result.current.consolidations.map((c) => c.id)).toEqual(["b"]);
    } finally {
      restore();
    }
  });

  test("clearAll keeps the given runs when what is stored can't be parsed", () => {
    localStorage.setItem(KEY, "{not json");
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => result.current.saveConsolidation(makeState({ id: "a" })));
    act(() => result.current.saveConsolidation(makeState({ id: "b", updatedAt: 7 })));
    act(() => result.current.clearAll(["b"]));
    expect(Object.keys(read())).toEqual(["b"]);
    expect(result.current.getConsolidation("b")?.updatedAt).toBe(7);
  });

  test("clearAll keeps the given runs when storage can't be read or written", () => {
    const originalGet = Storage.prototype.getItem;
    Storage.prototype.getItem = () => {
      throw new Error("SecurityError");
    };
    const restore = failWrites();
    try {
      const { result } = renderHook(() => useConsolidationRecords());
      act(() => result.current.saveConsolidation(makeState({ id: "a" })));
      act(() => result.current.saveConsolidation(makeState({ id: "b" })));
      act(() => result.current.clearAll(["b"]));
      expect(result.current.consolidations.map((c) => c.id)).toEqual(["b"]);
    } finally {
      restore();
      Storage.prototype.getItem = originalGet;
    }
  });

  test("a change by another tab is shown", () => {
    const { result } = renderHook(() => useConsolidationRecords());
    act(() => otherTabWrites({ q: makeState({ id: "q" }) }));
    expect(result.current.consolidations.map((c) => c.id)).toEqual(["q"]);
  });
});
