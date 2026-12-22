import { type Address, getAddress, zeroAddress } from "viem";
import { chains } from "~/data/supported-chains";
import { type AccountsMap, stepGasPayer, toAccountsMap } from "./accounts";
import { deloraPriceKey } from "./api/delora";
import type { RunScope } from "./run-scope";
import type {
  ConsolidationState,
  DestinationToken,
  PaymentRecord,
  SourceToken,
  TokenAmount,
  TransactionType,
} from "./types";

/**
 * What is chosen on the dashboard: the one copy of it, which the fields show and the draft is made from. It stays while
 * the person reviews the plan, so that "Back" finds it again.
 */
export interface DashboardForm {
  /** Ids of the selected rows, see `getTokenId`. */
  selection: string[];
  /** The entered amount per row id. A selected row without one uses its whole balance. */
  amounts: Record<string, string>;
  /** What the person chose; the rest comes from the defaults. */
  destination: {
    walletAddress?: string;
    chainId?: number;
    tokenInfo?: { address: Address; decimals: number; symbol: string };
  };
  railgunBetaAccepted: boolean;
  /** The selected tokens are in Safes. */
  isFromSafes: boolean;
  /** The destination is one of the enabled Safes. */
  isToSafe: boolean;
  /** The panel has shown `destination`; from then on only the person changes it, or it empties when not allowed. */
  isDestinationShown?: boolean;
  /** Why a part of the destination became empty by itself. */
  destinationNote?: string;
  /** The person changed the destination; before that it is the defaults. */
  isDestinationChosen?: boolean;
  /** The defaults in `destination` are those of Safe tokens, or of an address's tokens. */
  destinationDefaultsFor?: "safes" | "addresses";
  /** The connected wallets and enabled Safes when the person last changed something here. */
  madeFor?: string;
  /** Which form the sidebar shows. Switching keeps both. */
  mode?: "consolidate" | "payment";
  /** The "Send exact amount" form, beside the consolidation. */
  payment?: PaymentFormState;
}

/** A token to pay in. */
export interface TokenOption {
  address: Address;
  decimals: number;
  symbol: string;
}

/** What the "Send exact amount" form holds. Amounts in token units, as decimal strings. */
export interface PaymentFormState {
  /** As typed: an address or an ENS name. */
  recipient: string;
  /** As typed. */
  amount: string;
  chainId: number;
  token: TokenOption;
  /** Amounts the person set with a slider or typed, per token id; "0" takes a token out. */
  locks: Record<string, string>;
  /**
   * Tokens the person ticked in the list, with where the picker puts them: in the place of the token they replaced.
   */
  ticked: Record<string, number>;
  /** Gathered on top of the amount, in its units: set when a review found the pick short. */
  extra?: string;
}

export const EMPTY_FORM: DashboardForm = {
  selection: [],
  amounts: {},
  destination: {},
  railgunBetaAccepted: false,
  isFromSafes: false,
  isToSafe: false,
};

/** Everything needed to start a run from its own page. */
export interface RunRequest {
  id: string;
  kind: "consolidation" | "payment";
  /** Whose money it uses. Planning refuses sources outside it. */
  scope: RunScope;
  sourceTokens: SourceToken[];
  destinationToken: DestinationToken;
  /** Every connected account and Safe, also those outside the scope: they sign, pay fees or receive. */
  accounts?: AccountsMap;
  form?: DashboardForm;
  // Only for a payment: `destinationToken.walletAddress` is then the holding wallet.
  payment?: PaymentRecord;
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
 * The tokens whose prices belong to a run: sources, the destination, what the steps produce on the way (a skipped step
 * can leave money there), and the native coin of every chain in the plan.
 */
export function involvedTokens({
  sourceTokens,
  destinationToken,
  plan,
}: Pick<ConsolidationState, "sourceTokens" | "destinationToken" | "plan">): TokenAmount[] {
  const tokens: TokenAmount[] = [...sourceTokens, { ...destinationToken, amount: 0n }];
  const chainIds = new Set(tokens.map((t) => t.chainId));
  for (const step of plan) {
    chainIds.add(step.chainId);
    tokens.push({ ...step.outputToken, amount: 0n });
  }
  return [...tokens, ...[...chainIds].map(nativeCoin)];
}

/** USD prices of the involved tokens at the start of a run. Tokens without a price are left out. */
export function snapshotPrices(
  state: ConsolidationState,
  priceFor: (t: TokenAmount) => number | undefined,
): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const token of involvedTokens(state)) {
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

/** The wallets that still have to sign but aren't connected. */
export function missingSigners(state: ConsolidationState, connected: readonly Address[]): Address[] {
  const present = new Set(connected.map((address) => address.toLowerCase()));
  return unfinishedSigners(state).filter((address) => !present.has(address.toLowerCase()));
}
