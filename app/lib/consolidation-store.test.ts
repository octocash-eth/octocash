import * as superjson from "superjson";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearConsolidationRecords,
  forgetUnsavedConsolidations,
  getSnapshot,
  removeConsolidationRecord,
  saveConsolidationRecord,
  storeConsolidation,
} from "./consolidation-store";
import type { ConsolidationState } from "./types";

vi.mock("superjson", async (importOriginal) => {
  const actual = await importOriginal<typeof import("superjson")>();
  return { ...actual, parse: vi.fn(actual.parse), stringify: actual.stringify };
});

const KEY = "octocash:consolidations";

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

const seed = (records: Record<string, ConsolidationState>) => localStorage.setItem(KEY, superjson.stringify(records));
const stored = () =>
  superjson.parse<Record<string, ConsolidationState>>(localStorage.getItem(KEY) ?? superjson.stringify({}));

// Storage that refuses a value longer than `limit` characters (or everything when limit is 0).
function limitStorage(limit: number) {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key: string, value: string) {
    if (value.length > limit) throw new Error("QuotaExceededError");
    return original.call(this, key, value);
  };
  return () => {
    Storage.prototype.setItem = original;
  };
}

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedConsolidations();
});

describe("a removal that couldn't be written", () => {
  test("U1: a removal that failed doesn't delete a newer record another tab stored later", () => {
    seed({ a: makeState({ id: "a", status: "paused", updatedAt: 1 }), b: makeState({ id: "b" }) });
    const restore = limitStorage(0);
    saveConsolidationRecord(makeState({ id: "m", updatedAt: 2 }));
    removeConsolidationRecord("a");
    restore();
    expect(getSnapshot().a).toBeUndefined();
    // Another tab resumed a and stored it with new sends.
    seed({ a: makeState({ id: "a", status: "executing", updatedAt: 9 }), b: makeState({ id: "b" }) });
    expect(getSnapshot().a?.updatedAt).toBe(9);
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(stored().a?.updatedAt).toBe(9);
    expect(stored().m).toBeDefined();
  });

  test("U1: the same after a clearAll that failed", () => {
    seed({ a: makeState({ id: "a", status: "paused", updatedAt: 1 }), b: makeState({ id: "b" }) });
    const restore = limitStorage(0);
    clearConsolidationRecords(["a", "b"], []);
    restore();
    expect(Object.keys(getSnapshot())).toEqual([]);
    seed({ a: makeState({ id: "a", status: "executing", updatedAt: 9 }), b: makeState({ id: "b" }) });
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(["a", "z"]);
    expect(stored().a.updatedAt).toBe(9);
  });

  test("U1: a removal still works when the stored record is not newer", () => {
    seed({ a: makeState({ id: "a", updatedAt: 1 }), b: makeState({ id: "b" }) });
    const restore = limitStorage(0);
    removeConsolidationRecord("a");
    restore();
    expect(getSnapshot().a).toBeUndefined();
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(["b", "z"]);
  });

  test("U1: a removal of a record kept only in memory leaves nothing behind", () => {
    const restore = limitStorage(0);
    saveConsolidationRecord(makeState({ id: "m", updatedAt: 3 }));
    removeConsolidationRecord("m");
    restore();
    expect(getSnapshot().m).toBeUndefined();
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(stored())).toEqual(["z"]);
  });
});

describe("U2: a large unsaved record doesn't block a small write", () => {
  test("the small record is stored, the large one stays unsaved, shown, and is written once there is room", () => {
    const big = makeState({ id: "big", updatedAt: 2, plan: Array.from({ length: 200 }, () => "x") as never });
    const small = makeState({ id: "small" });
    const smallSize = superjson.stringify({ small }).length;
    const bigSize = superjson.stringify({ big }).length;
    expect(bigSize).toBeGreaterThan(smallSize * 2);

    const restore = limitStorage(smallSize + 10);
    saveConsolidationRecord(big);
    expect(stored().big).toBeUndefined();
    expect(storeConsolidation(small)).toBe(true);
    expect(Object.keys(stored())).toEqual(["small"]);
    expect(getSnapshot().big).toBeDefined();
    restore();

    expect(storeConsolidation(makeState({ id: "next" }))).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(["big", "next", "small"]);
  });

  test("an older unsaved change for the same id is dropped when the small write goes through alone", () => {
    const big = makeState({ id: "big", updatedAt: 2, plan: Array.from({ length: 200 }, () => "x") as never });
    const smallOld = makeState({ id: "s", status: "paused", updatedAt: 1 });
    const smallNew = makeState({ id: "s", status: "completed", updatedAt: 3 });
    const limit = superjson.stringify({ s: smallNew }).length + 10;
    const restore = limitStorage(limit);
    saveConsolidationRecord(big);
    expect(saveConsolidationRecord(smallOld)).toBeUndefined();
    expect(storeConsolidation(smallNew)).toBe(true);
    restore();
    expect(getSnapshot().s.status).toBe("completed");
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(stored().s.status).toBe("completed");
    expect(stored().big).toBeDefined();
  });
});

describe("U3: parsing is cached by the raw string", () => {
  test("two snapshots without a change parse once, and a change by another tab is seen", () => {
    seed({ a: makeState({ id: "a" }) });
    const parse = vi.mocked(superjson.parse);
    parse.mockClear();
    const first = getSnapshot();
    const second = getSnapshot();
    expect(second).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);

    seed({ a: makeState({ id: "a" }), c: makeState({ id: "c" }) });
    expect(Object.keys(getSnapshot()).sort()).toEqual(["a", "c"]);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});

describe("V1: an unsaved change that a newer stored record replaced doesn't come back", () => {
  test("an outdated unsaved record stays gone after the newer stored one is removed (snapshot in between)", () => {
    const restore = limitStorage(0);
    saveConsolidationRecord(makeState({ id: "a", status: "paused", updatedAt: 2 }));
    restore();
    seed({ a: makeState({ id: "a", status: "completed", updatedAt: 9 }) });
    expect(getSnapshot().a?.status).toBe("completed");
    seed({});
    expect(getSnapshot().a).toBeUndefined();
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(stored())).toEqual(["z"]);
  });

  test("the same with a write that works in between", () => {
    const big = makeState({ id: "big", updatedAt: 2, plan: Array.from({ length: 200 }, () => "x") as never });
    const paused = makeState({ id: "a", status: "paused", updatedAt: 2 });
    const newer = makeState({ id: "a", status: "completed", updatedAt: 9 });
    const y = makeState({ id: "y" });
    const block = limitStorage(0);
    saveConsolidationRecord(paused);
    saveConsolidationRecord(big);
    block();
    seed({ a: newer });

    // Room for the small records only, so the write goes through without the unsaved ones.
    const restore = limitStorage(superjson.stringify({ a: newer, y }).length + 10);
    expect(storeConsolidation(y)).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(["a", "y"]);
    expect(stored().a.status).toBe("completed");
    expect(getSnapshot().big).toBeDefined();
    restore();

    seed({});
    expect(getSnapshot().a).toBeUndefined();
    expect(storeConsolidation(makeState({ id: "z" }))).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(["big", "z"]);
  });

  test("an outdated unsaved record that a failed write dropped isn't shown from the cached snapshot", () => {
    const block = limitStorage(0);
    saveConsolidationRecord(makeState({ id: "a", status: "paused", updatedAt: 2 }));
    expect(getSnapshot().a?.status).toBe("paused"); // cached for the empty storage
    block();
    seed({ a: makeState({ id: "a", status: "completed", updatedAt: 9 }) });
    const blockAgain = limitStorage(0);
    expect(storeConsolidation(makeState({ id: "y" }))).toBe(false);
    blockAgain();

    localStorage.removeItem(KEY); // the raw value is the cached one again
    expect(getSnapshot().a).toBeUndefined();
    expect(getSnapshot()).toBe(getSnapshot());
  });

  test("a removal mark that gave way to a newer record doesn't apply again later", () => {
    seed({ a: makeState({ id: "a", updatedAt: 5 }) });
    const restore = limitStorage(0);
    removeConsolidationRecord("a");
    restore();
    seed({ a: makeState({ id: "a", updatedAt: 9 }) });
    expect(getSnapshot().a?.updatedAt).toBe(9);
    seed({ a: makeState({ id: "a", updatedAt: 5 }) });
    expect(getSnapshot().a?.updatedAt).toBe(5);
  });
});
