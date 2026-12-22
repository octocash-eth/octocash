import { type Address, isAddressEqual } from "viem";
import { type AccountsMap, accountFor, isSafeAccount, toAccountsMap } from "./accounts";
import type { ConsolidationState, SourceToken } from "./types";

/** Whose money a run uses: that of the person's accounts, which can be mixed, or that of one Safe. */
export type RunScope = { kind: "accounts" } | { kind: "safe"; safe: Address };

/** The scope of the dashboard. */
export const ACCOUNTS: RunScope = { kind: "accounts" };

/** The same for the same scope, whatever the case of the Safe's address. */
export const scopeKey = (scope: RunScope): string => (scope.kind === "safe" ? scope.safe.toLowerCase() : "accounts");

/** The scope the sources are in. Only the first Safe counts: planning refuses a mix, but old runs can have one. */
export function scopeOfSources(sourceTokens: readonly SourceToken[], accounts: AccountsMap | undefined): RunScope {
  for (const { walletAddress } of sourceTokens) {
    const account = accountFor(accounts, walletAddress);
    if (account.kind === "safe") return { kind: "safe", safe: account.address };
  }
  return { kind: "accounts" };
}

/** The scope of a run, from its sources and saved accounts. An old run with two Safes belongs to the first. */
export function runScope(state: ConsolidationState): RunScope {
  return scopeOfSources(state.sourceTokens, toAccountsMap(state.accounts));
}

/** What holds the money at an address, as a word. Records of the first versions only name a Safe in their steps. */
export function holderWord(state: Pick<ConsolidationState, "accounts" | "plan">, address: Address): "Safe" | "wallet" {
  const isSafe =
    isSafeAccount(toAccountsMap(state.accounts), address) ||
    state.plan.some(
      ({ execution }) => execution?.via === "safe" && execution.safeAddress.toLowerCase() === address.toLowerCase(),
    );
  return isSafe ? "Safe" : "wallet";
}

/**
 * The wallets that may be a source or hold money on the way: in a run from a Safe only that Safe, in a run from
 * accounts every wallet except Safes.
 */
export function holdersForScope(
  wallets: readonly Address[],
  accounts: AccountsMap | undefined,
  scope: RunScope,
): Address[] {
  return wallets.filter((wallet) =>
    scope.kind === "safe" ? isAddressEqual(wallet, scope.safe) : !isSafeAccount(accounts, wallet),
  );
}

/** The scope of a new run. Refuses sources that don't belong together, or that aren't in the `expected` scope. */
export function assertOneScope(
  sourceTokens: readonly SourceToken[],
  accounts: AccountsMap | undefined,
  expected?: RunScope,
): RunScope {
  const scope = scopeOfSources(sourceTokens, accounts);
  const wallets = sourceTokens.map((t) => t.walletAddress);
  if (holdersForScope(wallets, accounts, scope).length < wallets.length) {
    throw new Error(
      wallets.every((wallet) => isSafeAccount(accounts, wallet))
        ? "PlanningError: You can only use one Safe at a time. Choose tokens from a single Safe."
        : "PlanningError: A Safe and your wallets can't be used in the same run. Choose tokens from one or the other.",
    );
  }
  if (expected && holdersForScope(wallets, accounts, expected).length < wallets.length) {
    throw new Error(
      expected.kind === "safe"
        ? `PlanningError: This run can only use tokens in Safe ${expected.safe}.`
        : "PlanningError: This run can only use tokens in your wallets, not in a Safe.",
    );
  }
  return scope;
}
