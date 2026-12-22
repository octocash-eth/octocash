// @vitest-environment node
import { parse, stringify } from "superjson";
import type { Address } from "viem";
import { zeroAddress } from "viem";
import { describe, expect, test } from "vitest";
import { priceKey, snapshotPrices, unfinishedSigners } from "./run-record";
import type { ConsolidationState, StepStatus, TokenAmount, TransactionStep, TransactionType } from "./types";

const A = "0x00000000000000000000000000000000000000a1" as Address;
const SAFE = "0x00000000000000000000000000000000000000b2" as Address;
const OWNER = "0x00000000000000000000000000000000000000c3" as Address;
const EXEC = "0x00000000000000000000000000000000000000d4" as Address;
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Address;
const USDC_ARB = "0xaf88d065e77c8cc2239327c5edb3a432268e5831" as Address;

const amount = (over: Partial<TokenAmount> = {}): TokenAmount => ({
  token: USDC_BASE,
  amount: 5_000_000n,
  chainId: 8453,
  walletAddress: A,
  symbol: "USDC",
  decimals: 6,
  ...over,
});

const step = (
  id: string,
  type: TransactionType,
  status: StepStatus,
  over: Partial<TransactionStep> = {},
): TransactionStep => ({
  id,
  type,
  status,
  chainId: 8453,
  inputTokens: [amount()],
  outputToken: amount(),
  ...over,
});

const state = (over: Partial<ConsolidationState> = {}): ConsolidationState => ({
  id: "run-1",
  plan: [],
  currentStepIndex: 0,
  status: "ready",
  results: {},
  sourceTokens: [amount()],
  destinationToken: { ...amount({ token: USDC_ARB, chainId: 42161 }) },
  createdAt: 1,
  updatedAt: 2,
  ...over,
});

describe("priceKey", () => {
  test("lowercases the token", () => {
    expect(priceKey({ chainId: 8453, token: "0xABCDEF0000000000000000000000000000000001" })).toBe(
      "8453:0xabcdef0000000000000000000000000000000001",
    );
  });
});

describe("snapshotPrices", () => {
  test("snapshot covers sources, destination and native coins of every chain in the plan; skips unpriced", () => {
    const s = state({
      plan: [step("s1", "swap", "pending", { chainId: 10 })],
    });
    const prices: Record<string, number> = {
      [`8453:${USDC_BASE}`]: 1,
      [`42161:${USDC_ARB}`]: 0.999,
      [`8453:${zeroAddress}`]: 3000,
      [`42161:${zeroAddress}`]: 3001,
      // chain 10 native has no price
    };
    const result = snapshotPrices(s, (t) => prices[priceKey(t)]);
    expect(result).toEqual(prices);
    expect(result).not.toHaveProperty(`10:${zeroAddress}`);
  });
});

describe("unfinishedSigners", () => {
  test("a claim that the first version saved without inputs: the wallet that gets the money", () => {
    const claim = step("claim", "claim", "pending", { inputTokens: [] as never });
    expect(unfinishedSigners(state({ plan: [claim] })).map((a) => a.toLowerCase())).toEqual([A]);
  });

  test("unfinishedSigners: EOA steps give the input wallet, Safe steps owner and executor, waits nothing, finished steps nothing", () => {
    const safeExec = {
      via: "safe" as const,
      safeAddress: SAFE,
      ownerAddress: OWNER,
      executorAddress: EXEC,
      threshold: 2,
      safeVersion: "1.4.1",
      batchId: "b1",
    };
    const s = state({
      plan: [
        step("done", "swap", "success", {
          inputTokens: [amount({ walletAddress: "0x00000000000000000000000000000000000000e5" })],
        }),
        step("skipped", "swap", "skipped", {
          inputTokens: [amount({ walletAddress: "0x00000000000000000000000000000000000000e6" })],
        }),
        step("eoa", "swap", "pending"),
        step("route", "route", "failed"),
        step("shield", "shield", "pending"),
        step("topup", "gas-topup", "pending"),
        step("safe", "swap", "pending", { inputTokens: [amount({ walletAddress: SAFE })], execution: safeExec }),
        step("claim", "claim", "pending", { inputTokens: [amount({ walletAddress: SAFE })] }),
        step("att", "attestation", "pending", {
          inputTokens: [amount({ walletAddress: "0x00000000000000000000000000000000000000f7" })],
        }),
        step("wait", "gas-topup-wait", "pending", {
          inputTokens: [amount({ walletAddress: "0x00000000000000000000000000000000000000f8" })],
        }),
        step("gwait", "gnosis-wait", "pending", {
          inputTokens: [amount({ walletAddress: "0x00000000000000000000000000000000000000f9" })],
        }),
        step("gclaim", "gnosis-claim", "pending", { inputTokens: [amount({ walletAddress: SAFE })] }),
      ],
      accounts: {
        [SAFE.toLowerCase()]: {
          kind: "safe",
          address: SAFE,
          ownerAddress: OWNER,
          deployments: {},
          fetchedAt: 0,
        },
      },
    });
    expect(
      unfinishedSigners(s)
        .map((a) => a.toLowerCase())
        .sort(),
    ).toEqual([A, OWNER, EXEC].map((a) => a.toLowerCase()).sort());
  });
});

describe("saved records", () => {
  test("a record saved by today's version survives superjson and has no new fields", () => {
    const saved = state({
      plan: [step("s1", "swap", "success", { transactionHash: "0xabc", executedAt: 5 })],
    });
    const loaded = parse<ConsolidationState>(stringify(saved));
    expect(loaded).toEqual(saved);
    expect(loaded.sourceTokens[0].amount).toBe(5_000_000n);
    expect(loaded.kind).toBeUndefined();
    expect(loaded.prices).toBeUndefined();
    expect(loaded.destinationIsOwn).toBeUndefined();
    expect(loaded.plan[0].attempt).toBeUndefined();
  });

  test("new fields keep bigint through superjson", () => {
    const saved = state({
      kind: "payment",
      prices: { "8453:0x1": 1 },
      destinationIsOwn: false,
      plan: [
        step("s1", "swap", "executing", {
          attempt: {
            nonce: 7,
            startedAt: 10,
            sent: [{ hash: "0xabc", isFinalCall: true, maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 5n }],
          },
        }),
      ],
    });
    const loaded = parse<ConsolidationState>(stringify(saved));
    expect(loaded).toEqual(saved);
    expect(loaded.plan[0].attempt?.sent[0].maxFeePerGas).toBe(10n ** 12n);
  });
});
