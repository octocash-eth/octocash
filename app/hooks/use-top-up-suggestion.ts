import * as React from "react";
import { zeroAddress } from "viem";
import { usePriceMap, useRegisterPrices } from "~/context/token-price-provider";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { useWalletTokens } from "~/hooks/use-wallet-tokens";
import { toAccountsMap } from "~/lib/accounts";
import { paymentStep } from "~/lib/payment";
import { feeReserve } from "~/lib/payment-picker";
import { suggestTopUp } from "~/lib/payment-topup";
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
 * What to offer a payment that paused because too little arrived. From the balances of now (a run that changed
 * something makes the ones read before it old) and native coin only above what the network's fees of now need.
 */
export function useTopUpSuggestion(state: ConsolidationState): TopUpSuggestion {
  const connected = useConnectedAddresses();
  const accounts = React.useMemo(() => toAccountsMap(state.accounts), [state.accounts]);
  // A Safe's payment only gets money from that Safe.
  const addresses = React.useMemo(() => {
    const scope = runScope(state);
    return scope.kind === "safe" ? [scope.safe] : connected;
  }, [state, connected]);
  const { tokens, usdOf, isTotalReady, isRefreshing } = useWalletTokens({ addresses, accounts });

  // The payment's token needs a price to compare the others with.
  const pay = paymentStep(state);
  const target = React.useMemo(() => (pay ? [pay.outputToken] : []), [pay]);
  useRegisterPrices(target);

  // "No price" is only said once its lookup has finished. The price context knows only "no price, and a request is
  // running", which is false just before the first request: so the lookup counts as asked once registered (the
  // effect after it), and as answered once no request is left after that.
  const { isPending } = usePriceMap();
  const targetKey = pay ? `${pay.outputToken.chainId}:${pay.outputToken.token.toLowerCase()}` : "";
  const [lookup, setLookup] = React.useState<{ key: string; status: "asked" | "answered" } | null>(null);
  const lookupStatus = lookup?.key === targetKey ? lookup.status : undefined;
  React.useEffect(() => {
    if (!pay || lookupStatus === "answered") return;
    if (!lookupStatus) setLookup({ key: targetKey, status: "asked" });
    else if (!isPending(pay.outputToken)) setLookup({ key: targetKey, status: "answered" });
  }, [pay, targetKey, lookupStatus, isPending]);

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
    pay !== undefined && usdOf({ ...pay.outputToken, amount: 10n ** BigInt(pay.outputToken.decimals) }) !== undefined;
  const isLoading =
    !isTotalReady ||
    isRefreshing ||
    nativeChains.some((chainId) => !reserves.has(chainId)) ||
    (!isTargetPriced && lookupStatus !== "answered");
  const suggestion = React.useMemo(
    () => (isLoading ? null : suggestTopUp(state, tokens, usdOf, (chainId) => reserves.get(chainId) ?? undefined)),
    [isLoading, state, tokens, usdOf, reserves],
  );
  return { suggestion, isLoading, isTargetPriced, usdOf };
}
