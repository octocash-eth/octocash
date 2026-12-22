// @vitest-environment node
import { makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import type { Address } from "viem";
import { describe, expect, test } from "vitest";
import {
  type AccountsMap,
  type SafeAccount,
  type SmartAccount,
  toAccountsRecord,
  type WalletAccount,
} from "./accounts";
import { assertOneScope, holdersForScope, runScope } from "./run-scope";
import type { ConsolidationState } from "./types";

const SAFE_A = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" as Address;
const SAFE_B = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" as Address;
const OTHER_WALLET = "0x7A3f00000000000000000000000000000000C8E2" as Address;
const SMART = "0x4444444444444444444444444444444444444444" as Address;

const safe = (address: Address): SafeAccount => ({
  kind: "safe",
  address,
  ownerAddress: WALLET,
  deployments: {},
  fetchedAt: 0,
});
const smart: SmartAccount = { kind: "smart", address: SMART, deployments: {}, fetchedAt: 0 };
const accounts: AccountsMap = new Map<string, WalletAccount>([
  [SAFE_A.toLowerCase(), safe(SAFE_A)],
  [SAFE_B.toLowerCase(), safe(SAFE_B)],
  [SMART.toLowerCase(), smart],
]);

const from = (...wallets: Address[]) =>
  wallets.map((walletAddress) => makeToken(USDC_ETHEREUM, 5n, 1, { walletAddress }));
const run = (wallets: Address[], more: Partial<ConsolidationState> = {}): ConsolidationState => ({
  id: "run-1",
  plan: [],
  currentStepIndex: 0,
  status: "ready",
  results: {},
  sourceTokens: from(...wallets),
  destinationToken: makeToken(USDC_ETHEREUM, 0n, 1, { walletAddress: SAFE_B }),
  accounts: toAccountsRecord(accounts),
  createdAt: 1,
  updatedAt: 1,
  ...more,
});

describe("runScope", () => {
  test("runScope: accounts, one Safe, an old run with two, a record without accounts", () => {
    // The receiver doesn't count, only where the money comes from.
    expect(runScope(run([WALLET, SMART]))).toEqual({ kind: "accounts" });
    expect(runScope(run([SAFE_A, SAFE_A]))).toEqual({ kind: "safe", safe: SAFE_A });
    expect(runScope(run([SAFE_A.toLowerCase() as Address]))).toEqual({ kind: "safe", safe: SAFE_A });
    expect(runScope(run([SAFE_B, SAFE_A]))).toEqual({ kind: "safe", safe: SAFE_B });
    expect(runScope(run([SAFE_A], { accounts: undefined }))).toEqual({ kind: "accounts" });
  });
});

describe("holdersForScope", () => {
  const all = [WALLET, SAFE_A, SMART, SAFE_B, OTHER_WALLET];

  test("a run from accounts: every wallet except Safes", () => {
    expect(holdersForScope(all, accounts, { kind: "accounts" })).toEqual([WALLET, SMART, OTHER_WALLET]);
  });

  test("a run from a Safe: only that Safe", () => {
    expect(holdersForScope(all, accounts, { kind: "safe", safe: SAFE_A })).toEqual([SAFE_A]);
    expect(holdersForScope([WALLET, SAFE_B], accounts, { kind: "safe", safe: SAFE_A })).toEqual([]);
  });
});

describe("assertOneScope", () => {
  test("gives the scope of the sources, and refuses a mix or a scope they aren't in", () => {
    expect(assertOneScope(from(WALLET, SMART), accounts)).toEqual({ kind: "accounts" });
    expect(assertOneScope(from(SAFE_A, SAFE_A), accounts, { kind: "safe", safe: SAFE_A })).toEqual({
      kind: "safe",
      safe: SAFE_A,
    });
    expect(() => assertOneScope(from(SAFE_A, SAFE_B), accounts)).toThrow(/one Safe at a time/i);
    expect(() => assertOneScope(from(WALLET, SAFE_A), accounts)).toThrow(/PlanningError.*same run/);
    expect(() => assertOneScope(from(SAFE_A, WALLET), accounts)).toThrow(/PlanningError.*same run/);
    expect(() => assertOneScope(from(SAFE_A), accounts, { kind: "accounts" })).toThrow(/PlanningError/);
    expect(() => assertOneScope(from(WALLET), accounts, { kind: "safe", safe: SAFE_A })).toThrow(/PlanningError/);
    expect(() => assertOneScope(from(SAFE_B), accounts, { kind: "safe", safe: SAFE_A })).toThrow(/PlanningError/);
  });
});
