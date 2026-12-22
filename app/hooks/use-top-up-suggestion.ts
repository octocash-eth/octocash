import * as React from "react";
import { zeroAddress } from "viem";
import { usePriceMap, useRegisterPrices } from "~/context/token-price-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { useWalletTokens } from "~/hooks/use-wallet-tokens";
import { toAccountsMap } from "~/lib/accounts";
import { paymentStep } from "~/lib/payment";
import { feeReserve } from "~/lib/payment-picker";
import { suggestMore, suggestTopUp } from "~/lib/payment-topup";
import type { DashboardForm } from "~/lib/run-record";
import { runScope } from "~/lib/run-scope";
import type { ConsolidationState, TokenAmount } from "~/lib/types";

export interface TopUpSuggestion {
  /** The cheapest single token that covers what the payment lacks; null when none does, or while it is looked up. */
  suggestion: { token: TokenAmount; amount: bigint } | null;
  /** The balances or fees of now, or the payment token's price, aren't in yet. */
  isLoading: boolean;
  /** The payment's token has a price; without one no other token can be compared with it. */
  isTargetPriced: boolean;
  usdOf: (token: TokenAmount) => number | undefined;
}

/**
 * What a payment could still use. From the balances of now (a run that changed something makes the ones read before it
 * old) and with what the network's fees of now need of a native coin.
 */
function useSpareMoney(state: ConsolidationState, payToken: Omit<TokenAmount, "amount"> | undefined) {
  const connected = useConnectedAddresses();
  const accounts = React.useMemo(() => toAccountsMap(state.accounts), [state.accounts]);
  // A Safe's payment only gets money from that Safe.
  const addresses = React.useMemo(() => {
    const scope = runScope(state);
    return scope.kind === "safe" ? [scope.safe] : connected;
  }, [state, connected]);
  const { tokens, usdOf, isTotalReady, isRefreshing } = useWalletTokens({ addresses, accounts });

  // The payment's token needs a price to compare the others with.
  const target = React.useMemo(() => (payToken ? [payToken] : []), [payToken]);
  useRegisterPrices(target);

  // "No price" is only said once its lookup has finished. The price context knows only "no price, and a request is
  // running", which is false just before the first request: so the lookup counts as asked once registered (the
  // effect after it), and as answered once no request is left after that.
  const { isPending } = usePriceMap();
  const targetKey = payToken ? `${payToken.chainId}:${payToken.token.toLowerCase()}` : "";
  const [lookup, setLookup] = React.useState<{ key: string; status: "asked" | "answered" } | null>(null);
  const lookupStatus = lookup?.key === targetKey ? lookup.status : undefined;
  React.useEffect(() => {
    if (!payToken || lookupStatus === "answered") return;
    if (!lookupStatus) setLookup({ key: targetKey, status: "asked" });
    else if (!isPending(payToken)) setLookup({ key: targetKey, status: "answered" });
  }, [payToken, targetKey, lookupStatus, isPending]);

  const nativeChains = [
    ...new Set(tokens.filter((t) => t.token === zeroAddress && t.amount > 0n).map((t) => t.chainId)),
  ].sort((a, b) => a - b);
  const chainsKey = nativeChains.join(",");
  // Null when it couldn't be read: then that coin isn't offered.
  const [reserves, setReserves] = React.useState<ReadonlyMap<number, bigint | null>>(new Map());
  React.useEffect(() => {
    let isCurrent = true;
    for (const chainId of chainsKey ? chainsKey.split(",").map(Number) : []) {
      feeReserve(chainId).then(
        (wei) => isCurrent && setReserves((known) => new Map(known).set(chainId, wei)),
        () => isCurrent && setReserves((known) => new Map(known).set(chainId, null)),
      );
    }
    return () => {
      isCurrent = false;
    };
  }, [chainsKey]);

  const isTargetPriced =
    payToken !== undefined && usdOf({ ...payToken, amount: 10n ** BigInt(payToken.decimals) }) !== undefined;
  const isLoading =
    !isTotalReady ||
    isRefreshing ||
    nativeChains.some((chainId) => !reserves.has(chainId)) ||
    (!isTargetPriced && lookupStatus !== "answered");
  const reserveOf = React.useCallback((chainId: number) => reserves.get(chainId) ?? undefined, [reserves]);
  return { tokens, usdOf, reserveOf, isLoading, isTargetPriced };
}

/** What to offer a payment that paused because too little arrived. */
export function useTopUpSuggestion(state: ConsolidationState): TopUpSuggestion {
  const { tokens, usdOf, reserveOf, isLoading, isTargetPriced } = useSpareMoney(state, paymentStep(state)?.outputToken);
  const suggestion = React.useMemo(
    () => (isLoading ? null : suggestTopUp(state, tokens, usdOf, reserveOf)),
    [isLoading, state, tokens, usdOf, reserveOf],
  );
  return { suggestion, isLoading, isTargetPriced, usdOf };
}

/** What to add to a payment under review that is `missing` short. `form`: what the person chose for it. */
export function useMoreForPayment(state: ConsolidationState, missing: bigint, form: DashboardForm | undefined) {
  const { tokens, usdOf, reserveOf, isLoading } = useSpareMoney(state, state.destinationToken);
  // The amounts that the person entered stay as they are.
  const amounts = form?.amounts;
  const more = React.useMemo(
    () => (isLoading ? [] : suggestMore(state, missing, tokens, usdOf, reserveOf, new Set(Object.keys(amounts ?? {})))),
    [isLoading, state, missing, tokens, usdOf, reserveOf, amounts],
  );
  return { more, isLoading, usdOf };
}
