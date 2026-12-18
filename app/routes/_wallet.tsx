import { Outlet } from "react-router";
import { RunBar } from "~/components/run/run-bar";
import { SupportWidget } from "~/components/site/support-widget";
import { CurrencyProvider } from "~/context/currency-provider";
import { RunProvider } from "~/context/run-provider";
import { TokenPriceProvider } from "~/context/token-price-provider";
import { WalletProvider } from "~/context/wallet-provider";

/**
 * Pathless layout route that wraps wallet-dependent pages with WalletProvider.
 * This isolates heavy wallet dependencies (Wagmi, query clients, wallet UI) from the homepage.
 */
export default function WalletLayout() {
  return (
    <WalletProvider>
      <TokenPriceProvider>
        <CurrencyProvider>
          <RunProvider>
            <Outlet />
            <RunBar />
          </RunProvider>
          <SupportWidget />
        </CurrencyProvider>
      </TokenPriceProvider>
    </WalletProvider>
  );
}
