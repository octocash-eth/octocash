// @vitest-environment node
import { paidWithSkip } from "test/history-records";
import { makeState, makeStep, makeToken, WALLET } from "test/test-helpers";
import type { Address } from "viem";
import { describe, expect, test, vi } from "vitest";
import { type HistoryEntry, type HistoryStatus, STATUS_LABELS, toHistoryEntry } from "./history-entry";
import { countLine, filterHistory, groupHistory, NO_FILTERS, walletOptions } from "./history-filter";
import type { TokenAmount } from "./types";

const BASE = 8453;
const OP = 10;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const WETH_BASE = "0x4200000000000000000000000000000000000006" as Address;
const USDC_OP = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
const WALLET_2 = "0x7a3f000000000000000000000000000000000002" as Address;
const EXTERNAL = "0x9E21000000000000000000000000000000b7D4aa" as Address;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 19, 12);

const usdc = (units: number, over: { walletAddress?: Address; chainId?: number; token?: Address } = {}): TokenAmount =>
  makeToken(over.token ?? USDC_BASE, BigInt(Math.round(units * 1e6)), over.chainId ?? BASE, {
    walletAddress: over.walletAddress,
    name: "USD Coin",
  });
const weth = (amount: number): TokenAmount =>
  makeToken(WETH_BASE, BigInt(Math.round(amount * 1e18)), BASE, {
    symbol: "WETH",
    decimals: 18,
    name: "Wrapped Ether",
  });

/** A consolidation of 2000 USDC on Base into the same token; override what a test needs. */
function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  const sources = over.sources ?? [usdc(2000)];
  return {
    id: "run-1",
    kind: "consolidation",
    status: "completed",
    isUnfinished: false,
    needsAttention: false,
    statusLine: null,
    wait: null,
    sources,
    result: usdc(1990),
    resultIsActual: true,
    resultCertainty: "exact",
    totals: {},
    hasValues: false,
    owner: "own",
    recipient: WALLET,
    chainIds: [...new Set(sources.map((token) => token.chainId))],
    wallets: [...new Set(sources.map((token) => token.walletAddress))],
    finishedAt: NOW - DAY,
    state: makeState({
      sourceTokens: sources,
      destinationToken: usdc(0),
      plan: [
        makeStep({ id: "step-1", inputTokens: [usdc(2000)], outputToken: usdc(1990) }),
        makeStep({ id: "step-2", inputTokens: [usdc(2000)], outputToken: usdc(1990) }),
      ],
    }),
    ...over,
  };
}

const payment = (over: Partial<HistoryEntry> = {}) =>
  entry({
    id: "payment-9",
    kind: "payment",
    owner: "external",
    recipient: EXTERNAL,
    result: usdc(500, { walletAddress: EXTERNAL }),
    ...over,
  });

const ids = (entries: HistoryEntry[]) => entries.map((e) => e.id);
const search = (entries: HistoryEntry[], query: string) => filterHistory(entries, { ...NO_FILTERS, query }, NOW);

describe("search", () => {
  const opRun = entry({
    id: "op-run",
    sources: [usdc(80, { chainId: OP, token: USDC_OP })],
    result: usdc(79, { chainId: OP, token: USDC_OP }),
  });
  const run = entry({
    id: "consolidation-17",
    sources: [usdc(2000), weth(0.5)],
    wallets: [WALLET, WALLET_2],
    state: makeState({
      sourceTokens: [],
      destinationToken: usdc(0),
      plan: [makeStep({ id: "step-2", inputTokens: [usdc(1)], outputToken: usdc(1) })],
    }),
  });
  const external = payment();
  const notSent = payment({
    id: "late",
    status: "not-sent",
    result: usdc(0, { walletAddress: EXTERNAL }),
    state: makeState({
      sourceTokens: [],
      destinationToken: usdc(0),
      plan: [],
      payment: { recipient: EXTERNAL, amount: 750_000_000n },
    }),
  });
  const all = [run, opRun, external, notSent];

  test.each([
    ["usdc base", "consolidation-17"],
    ["base USDC", "consolidation-17"],
    ["2000", "consolidation-17"],
    ["2,000", "consolidation-17"],
    ["0x7a3f", "consolidation-17"],
    ["0xhash-step-2", "consolidation-17"],
    ["consolidation-17", "consolidation-17"],
    ["not sent", "late"],
    ["external", "payment-9"],
    ["payment", "payment-9"],
    ["optimism", "op-run"],
  ])("finds it by '%s'", (query, id) => {
    expect(ids(search(all, query))).toContain(id);
  });

  test("a blank query shows everything", () => {
    expect(ids(search(all, "  "))).toEqual(ids(all));
  });

  test("words from different records don't match", () => {
    // USDC on Optimism is in one record, WETH in another.
    expect(search(all, "weth optimism")).toEqual([]);
    expect(search(all, "external consolidation")).toEqual([]);
  });

  test("'external' only finds records that say so", () => {
    expect(ids(search([run, external, entry({ id: "u", owner: "unknown" })], "external"))).toEqual(["payment-9"]);
  });

  test("'not sent' finds only the payment that wasn't sent", () => {
    const others = [
      entry({ id: "u", status: "unsure" }),
      entry({ id: "c", status: "completed" }),
      entry({ id: "p", status: "partial" }),
    ];
    expect(ids(search([...others, ...all], "not sent"))).toEqual(["late"]);
  });

  test("it finds a status by the label a person sees", () => {
    const statuses = Object.keys(STATUS_LABELS) as HistoryStatus[];
    const entries = statuses.map((status) => entry({ id: status, status }));
    for (const status of statuses) expect(ids(search(entries, STATUS_LABELS[status].toLowerCase()))).toContain(status);
    expect(ids(search(entries, "not confirmed"))).toEqual(["unsure"]);
  });

  test("a payment that wasn't sent is found by the amount that was wanted", () => {
    expect(ids(search(all, "750"))).toEqual(["late"]);
  });

  test("an amount that isn't certain is not offered for the result", () => {
    const unsure = entry({ id: "unsure", result: usdc(7777), resultCertainty: "unknown" });
    expect(search([unsure], "7777")).toEqual([]);
    expect(search([{ ...unsure, resultCertainty: "exact" }], "7,777")).toHaveLength(1);
  });

  test("a payment nobody can confirm is found by the amount that was wanted", () => {
    const unsure = { ...notSent, id: "maybe", status: "unsure" as const, resultCertainty: "unknown" as const };
    expect(ids(search([run, unsure], "750"))).toEqual(["maybe"]);
  });

  test("what can be found in an entry is worked out once", () => {
    const reads = vi.fn();
    const base = entry();
    const watched = {
      ...base,
      get recipient() {
        reads();
        return WALLET;
      },
    };
    search([watched], "u");
    const first = reads.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    for (const query of ["us", "usd", "usdc", "usdc base"]) expect(search([watched], query)).toHaveLength(1);
    expect(reads).toHaveBeenCalledTimes(first);
    // Another entry of the same run is worked out again.
    expect(search([{ ...base, sources: [weth(3)], result: weth(3) }], "usdc")).toEqual([]);
  });

  test("a paid payment with a skipped step is found as completed, not as partial", () => {
    const paid = toHistoryEntry(paidWithSkip(), { connected: [], isRunning: () => false }) as HistoryEntry;
    expect(search([paid], "completed")).toHaveLength(1);
    expect(search([paid], "partial")).toHaveLength(0);
    expect(filterHistory([paid], { ...NO_FILTERS, statuses: ["completed"] }, NOW)).toHaveLength(1);
    expect(filterHistory([paid], { ...NO_FILTERS, statuses: ["partial"] }, NOW)).toHaveLength(0);
  });

  test("it finds an amount with decimals, with and without separators", () => {
    const e = entry({ sources: [usdc(1234.5)] });
    expect(search([e], "1234.5")).toHaveLength(1);
    expect(search([e], "1,234.5")).toHaveLength(1);
  });

  test("it finds the recipient and the shortened wallet", () => {
    expect(ids(search(all, "0x9e21"))).toEqual(["payment-9", "late"]);
  });

  test("a very old record without inputs doesn't throw", () => {
    const old = entry({
      state: {
        ...entry().state,
        plan: [{ id: "old", type: "attestation", status: "success", chainId: BASE } as never],
      },
    });
    expect(() => search([old], "anything")).not.toThrow();
    expect(search([old], "usdc")).toHaveLength(1);
  });
});

describe("what a word can mean", () => {
  const two = entry({ id: "two", sources: [usdc(2000)], result: usdc(1990) });
  const found = (entries: HistoryEntry[], query: string) => ids(search(entries, query));

  test.each(["2,000.00", "2000.0", "2000", "2,000"])("trailing zeros: '%s' finds 2000", (query) => {
    expect(found([two], query)).toEqual(["two"]);
  });

  test("'0.50' finds 0.5 and 0.55 but not 10.5", () => {
    const half = entry({ id: "half", sources: [usdc(0.5)], result: usdc(0.45) });
    const more = entry({ id: "more", sources: [usdc(0.55)], result: usdc(0.45) });
    const ten = entry({ id: "ten", sources: [usdc(10.5)], result: usdc(0.45) });
    expect(found([half, more, ten], "0.50")).toEqual(["half", "more"]);
    expect(found([half, more, ten], "0.5")).toEqual(["half", "more"]);
  });

  test("the whole part must be equal: '200' doesn't find 2000, '2000' finds 2000.5", () => {
    expect(found([two], "200")).toEqual([]);
    expect(found([entry({ id: "x", sources: [usdc(2000.5)] })], "2000")).toEqual(["x"]);
  });

  test("it finds an amount as the page shows it", () => {
    const shown = entry({
      id: "shown",
      sources: [makeToken(USDC_BASE, 5_269_758_000n, BASE, { decimals: 6 })],
      result: usdc(1),
    });
    expect(found([shown], "5269.76")).toEqual(["shown"]);
    expect(found([shown], "5,269.76")).toEqual(["shown"]);
    expect(found([shown], "5269.758")).toEqual(["shown"]);
  });

  test("a number doesn't hit an address or a hash", () => {
    const wallet = "0x5000000000000000000000000000000000002026" as Address;
    const e = entry({ id: "addr", wallets: [wallet], recipient: wallet });
    expect(found([e], "500")).toEqual([]);
    expect(found([e], "2026")).toEqual([]);
    expect(found([e], "0x5000")).toEqual(["addr"]);
  });

  test("a word of four letters or more is found inside an address", () => {
    const wallet = "0x00000000000000000000000000000000dead0001" as Address;
    expect(found([entry({ id: "a", wallets: [wallet] })], "dead")).toEqual(["a"]);
  });

  test("a symbol is found by a part, a name by the start of a word", () => {
    const tether = entry({
      id: "t-1",
      sources: [makeToken(USDC_BASE, 5_000_000n, BASE, { symbol: "USDT", name: "Tether USD" })],
      result: makeToken(USDC_BASE, 5_000_000n, BASE, { symbol: "USDT", name: "Tether USD" }),
    });
    const wrapped = entry({ id: "w-1", sources: [weth(1)], result: weth(1) });
    const bridged = entry({
      id: "b-1",
      sources: [makeToken(USDC_BASE, 5_000_000n, BASE, { symbol: "USDC.e", name: "Bridged USDC" })],
      result: makeToken(USDC_BASE, 5_000_000n, BASE, { symbol: "USDC.e", name: "Bridged USDC" }),
    });
    expect(found([tether, wrapped, bridged], "eth")).toEqual(["w-1"]);
    expect(found([tether, wrapped, bridged], "tether")).toEqual(["t-1"]);
    expect(found([tether, wrapped, bridged], "usdc")).toEqual(["b-1"]);
    expect(found([tether, wrapped, bridged], "ether")).toEqual(["w-1"]);
  });

  test("it finds the hashes of sent attempts and of earlier tries", () => {
    const base = entry({ id: "tries" });
    const [first, second] = base.state.plan;
    const e: HistoryEntry = {
      ...base,
      state: {
        ...base.state,
        plan: [
          {
            ...first,
            attempt: {
              startedAt: 1,
              sent: [{ hash: "0xsentone", isFinalCall: true }],
              earlier: [{ hash: "0xearlierone", isFinalCall: false }],
            },
            earlierTries: [{ at: 1, hashes: ["0xasideone"], sameNonce: false }],
          },
          second,
        ],
        payment: { recipient: EXTERNAL, amount: 1n, earlierTries: [{ at: 1, hashes: ["0xtryone"], sameNonce: true }] },
      },
    };
    for (const hash of ["0xsentone", "0xearlierone", "0xasideone", "0xtryone"])
      expect(found([e], hash)).toEqual(["tries"]);
  });
});

describe("filters", () => {
  const a = entry({ id: "a", sources: [usdc(10)], finishedAt: NOW - 2 * DAY });
  const b = payment({
    id: "b",
    sources: [weth(1)],
    wallets: [WALLET_2],
    status: "not-sent",
    finishedAt: NOW - 20 * DAY,
  });
  const c = entry({
    id: "c",
    sources: [usdc(5, { chainId: OP, token: USDC_OP })],
    status: "partial",
    finishedAt: NOW - 200 * DAY,
  });
  const all = [a, b, c];
  const apply = (filters: Partial<typeof NO_FILTERS>) => ids(filterHistory(all, { ...NO_FILTERS, ...filters }, NOW));

  test("no filters keep everything in order", () => {
    expect(apply({})).toEqual(["a", "b", "c"]);
  });

  test("filters combine, choices within one are alternatives", () => {
    expect(apply({ kinds: ["payment"] })).toEqual(["b"]);
    expect(apply({ statuses: ["partial", "not-sent"] })).toEqual(["b", "c"]);
    expect(apply({ statuses: ["partial", "not-sent"], kinds: ["payment"] })).toEqual(["b"]);
    expect(apply({ symbols: ["WETH", "USDC"], chainIds: [OP] })).toEqual(["c"]);
    expect(apply({ chainIds: [BASE, OP] })).toEqual(["a", "b", "c"]);
    expect(apply({ wallets: [WALLET_2.toUpperCase().replace("0X", "0x")] })).toEqual(["b"]);
    expect(apply({ days: 30 })).toEqual(["a", "b"]);
    expect(apply({ days: 7, kinds: ["payment"] })).toEqual([]);
    expect(apply({ days: 365 })).toEqual(["a", "b", "c"]);
  });

  test("the chain and token filters also cover the result, the wallet filter the recipient", () => {
    const toOp = entry({ id: "d", result: usdc(9, { chainId: OP, token: USDC_OP }), recipient: WALLET_2 });
    const filtered = (f: Partial<typeof NO_FILTERS>) => ids(filterHistory([toOp], { ...NO_FILTERS, ...f }, NOW));
    expect(filtered({ chainIds: [OP] })).toEqual(["d"]);
    expect(filtered({ symbols: ["USDC"] })).toEqual(["d"]);
    expect(filtered({ wallets: [WALLET_2] })).toEqual(["d"]);
    expect(filtered({ wallets: [EXTERNAL] })).toEqual([]);
  });

  test("the search combines with the filters", () => {
    expect(apply({ query: "weth", kinds: ["consolidation"] })).toEqual([]);
    expect(apply({ query: "weth", kinds: ["payment"] })).toEqual(["b"]);
  });
});

describe("groups", () => {
  const NEW_YORK = "America/New_York";

  test("running and what needs attention first, newest first; the rest by month", () => {
    const run = entry({ id: "run", status: "running", finishedAt: Date.UTC(2026, 11, 10, 15) });
    const paused = entry({
      id: "paused",
      status: "paused",
      needsAttention: true,
      finishedAt: Date.UTC(2026, 11, 12, 15),
    });
    const done = entry({ id: "done", finishedAt: Date.UTC(2026, 11, 1, 15) });
    const older = entry({ id: "older", finishedAt: Date.UTC(2026, 10, 3, 15) });
    const groups = groupHistory([older, run, done, paused], NEW_YORK);
    expect(ids(groups.attention)).toEqual(["paused", "run"]);
    expect(groups.months.map((m) => [m.label, ids(m.entries)])).toEqual([
      ["December 2026", ["done"]],
      ["November 2026", ["older"]],
    ]);
  });

  test("one that is only paused goes by month", () => {
    const groups = groupHistory([entry({ id: "paused", status: "paused", isUnfinished: true })]);
    expect(groups.attention).toEqual([]);
    expect(groups.months.flatMap((month) => ids(month.entries))).toEqual(["paused"]);
  });

  test("whatever needs attention is in that group, also with a status that usually doesn't", () => {
    const groups = groupHistory([entry({ id: "new", status: "partial", needsAttention: true }), entry({ id: "done" })]);
    expect(ids(groups.attention)).toEqual(["new"]);
    expect(groups.months.flatMap((month) => ids(month.entries))).toEqual(["done"]);
  });

  test("December 2026 and December 2025 are separate, in local time", () => {
    const groups = groupHistory(
      [
        entry({ id: "old", finishedAt: Date.UTC(2025, 11, 15, 15) }),
        entry({ id: "new", finishedAt: Date.UTC(2026, 11, 15, 15) }),
      ],
      NEW_YORK,
    );
    expect(groups.months.map((m) => m.label)).toEqual(["December 2026", "December 2025"]);
  });

  test("a run around midnight at a month's end belongs to the person's month", () => {
    // 2026-12-01 03:00 UTC is 22:00 on 30 November in New York.
    const late = entry({ id: "late", finishedAt: Date.UTC(2026, 11, 1, 3) });
    const early = entry({ id: "early", finishedAt: Date.UTC(2026, 11, 1, 6) });
    const groups = groupHistory([early, late], NEW_YORK);
    expect(groups.months.map((m) => [m.label, ids(m.entries)])).toEqual([
      ["December 2026", ["early"]],
      ["November 2026", ["late"]],
    ]);
    expect(groupHistory([early, late], "Asia/Tokyo").months.map((m) => m.label)).toEqual(["December 2026"]);
  });

  test("entries in a month are newest first whatever the input order", () => {
    const first = entry({ id: "1", finishedAt: Date.UTC(2026, 11, 3, 15) });
    const second = entry({ id: "2", finishedAt: Date.UTC(2026, 11, 5, 15) });
    expect(ids(groupHistory([first, second], NEW_YORK).months[0].entries)).toEqual(["2", "1"]);
  });

  test("no records, no groups", () => {
    expect(groupHistory([])).toEqual({ attention: [], months: [] });
  });
});

describe("walletOptions", () => {
  test("source wallets and own recipients are yours, external recipients are not", () => {
    const options = walletOptions([entry({ wallets: [WALLET, WALLET_2] }), payment({ wallets: [WALLET] })]);
    expect(options).toEqual({ own: [WALLET, WALLET_2], external: [EXTERNAL] });
  });

  test("an address appears once, ignoring case, and is yours if it is yours anywhere", () => {
    const options = walletOptions([
      payment({ wallets: [WALLET], recipient: WALLET_2.toUpperCase().replace("0X", "0x") }),
      entry({ wallets: [WALLET_2] }),
    ]);
    expect(options.own).toEqual([WALLET, WALLET_2]);
    expect(options.external).toEqual([]);
  });

  test("wallets of unknown owner are in neither group but stay searchable", () => {
    const unknown = entry({ id: "u", owner: "unknown", recipient: EXTERNAL, wallets: [WALLET] });
    expect(walletOptions([unknown])).toEqual({ own: [WALLET], external: [] });
    expect(ids(search([unknown], "0x9e21"))).toEqual(["u"]);
    expect(ids(filterHistory([unknown], { ...NO_FILTERS, wallets: [EXTERNAL] }, NOW))).toEqual(["u"]);
  });
});

describe("countLine", () => {
  const c = (n: number) => Array.from({ length: n }, (_, i) => entry({ id: `c${i}` }));
  const p = (n: number) => Array.from({ length: n }, (_, i) => payment({ id: `p${i}` }));

  test("singular, plural, only one kind, filtered", () => {
    expect(countLine([...c(12), ...p(3)], [...c(12), ...p(3)])).toBe("12 consolidations, 3 payments");
    expect(countLine([...c(1), ...p(1)], [...c(1), ...p(1)])).toBe("1 consolidation, 1 payment");
    expect(countLine(p(3), p(3))).toBe("3 payments");
    expect(countLine(c(1), c(1))).toBe("1 consolidation");
    expect(countLine([...c(10), ...p(5)], c(4))).toBe("4 of 15 results");
    expect(countLine([...c(10), ...p(5)], [])).toBe("0 of 15 results");
    expect(countLine([], [])).toBe("");
  });
});
