import { type Address, getAddress, zeroAddress } from "viem";
import { chains } from "~/data/supported-chains";
import { type AccountsMap, stepGasPayer, toAccountsMap } from "./accounts";
import { deloraPriceKey } from "./api/delora";
import type { ConsolidationState, DestinationToken, SourceToken, TokenAmount, TransactionType } from "./types";

/** Everything needed to start a run from its own page. */
export interface RunRequest {
  id: string;
  kind: "consolidation" | "payment";
  sourceTokens: SourceToken[];
  destinationToken: DestinationToken;
  accounts?: AccountsMap;
}

/** Key for `ConsolidationState.prices`: `${chainId}:${token.toLowerCase()}`. */
export function priceKey(t: { chainId: number; token: Address }): string {
  return deloraPriceKey(t.chainId, t.token);
}

function nativeCoin(chainId: number): TokenAmount {
  const native = chains[chainId as keyof typeof chains]?.nativeCurrency;
  return {
    token: zeroAddress,
    amount: 0n,
    chainId,
    walletAddress: zeroAddress,
    symbol: native?.symbol ?? "ETH",
    decimals: native?.decimals ?? 18,
  };
}

/**
 * USD prices at the start of a run for the tokens involved: sources, the
 * destination, and the native coin of every chain the plan touches. Tokens
 * without a price are left out.
 */
export function snapshotPrices(
  state: ConsolidationState,
  priceFor: (t: TokenAmount) => number | undefined,
): Record<string, number> {
  const tokens: TokenAmount[] = [...state.sourceTokens, { ...state.destinationToken, amount: 0n }];
  const chainIds = new Set<number>(tokens.map((t) => t.chainId));
  for (const step of state.plan) chainIds.add(step.chainId);
  for (const chainId of chainIds) tokens.push(nativeCoin(chainId));

  const prices: Record<string, number> = {};
  for (const token of tokens) {
    const price = priceFor(token);
    if (price !== undefined) prices[priceKey(token)] = price;
  }
  return prices;
}

/** Steps that only wait send nothing, so nobody has to sign for them. */
export const WAIT_STEPS = new Set<TransactionType>(["attestation", "gas-topup-wait", "gnosis-wait"]);

/**
 * Wallets that still have to sign for the unfinished steps. A Safe step needs
 * its owner (signs) and its executor (sends); every other step needs whoever
 * pays its gas, which is the input wallet for an EOA or smart wallet.
 */
export function unfinishedSigners(state: ConsolidationState): Address[] {
  const accounts = toAccountsMap(state.accounts);
  const signers = new Map<string, Address>();
  const add = (address: Address) => signers.set(address.toLowerCase(), getAddress(address));
  for (const step of state.plan) {
    if (step.status === "success" || step.status === "skipped") continue;
    if (WAIT_STEPS.has(step.type)) continue;
    add(stepGasPayer(step, accounts));
    if (step.execution?.via === "safe") add(step.execution.ownerAddress);
  }
  return [...signers.values()];
}
