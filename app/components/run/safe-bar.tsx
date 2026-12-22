import { ChevronLeft, ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { AddressDisplayAvatar, AddressDisplayRoot } from "~/components/address";
import { ChainIcons } from "~/components/chain/chain-icons";
import { SAFES_ENABLED } from "~/data/features";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import { accountFor, type SafeChainDeployment, toAccountsMap } from "~/lib/accounts";
import { runScope } from "~/lib/run-scope";
import { ownersText } from "~/lib/safe-rounds";
import type { SafeWait, safeRequestOf } from "~/lib/safe-wait";
import type { ConsolidationState } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { safePage } from "./run-layout";

/** What the bar needs to know of a network: how many owners there are and how many must sign. */
export interface SafeOnChain {
  chainId: number;
  owners: number;
  threshold: number;
  /** Whether a connected wallet is one of the owners. Only then can "you" be the one who signs. */
  isYours?: boolean;
}

interface SafeBarProps {
  address: string;
  networks: SafeOnChain[];
  /** The part of the Safe this page belongs to. None for a run, which is neither. */
  tab: "tokens" | "history" | null;
  /** The name of the Safe is the heading of the page. */
  isPageTitle?: boolean;
}

/** On top of every page of a Safe. Turquoise is only for Safes. */
export function SafeBar({ address, networks, tab, isPageTitle = false }: SafeBarProps) {
  const Name = isPageTitle ? "h1" : "p";
  const groups = new Map<string, number[]>();
  for (const { chainId, owners, threshold, isYours } of networks) {
    const text = ownersText(threshold, owners, isYours);
    groups.set(text, [...(groups.get(text) ?? []), chainId]);
  }
  const page = safePage(address);
  return (
    <section
      aria-label="Safe"
      className="border-b border-safe-strong bg-safe px-4 pt-2.5 pb-4 text-violet-500 max-md:pt-1 max-md:pb-3.5 [--ring:var(--color-violet-500)]"
    >
      <div className="mx-auto w-full max-w-7xl">
        {SAFES_ENABLED && (
          <Link
            to="/safes"
            className="-ml-1 inline-flex h-8 items-center max-md:h-11 gap-1 text-sm font-medium hover:underline"
          >
            <ChevronLeft aria-hidden className="size-[18px]" />
            All Safes
          </Link>
        )}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3.5">
          <div className="flex min-w-0 flex-[1_1_260px] items-center gap-5 max-md:gap-3.5">
            <AddressDisplayRoot address={address} className="shrink-0">
              <AddressDisplayAvatar className="size-11 rounded-lg ring-2 ring-white" />
            </AddressDisplayRoot>
            <div className="min-w-0">
              <Name title={address} className="flex items-center gap-2 text-xl leading-7 font-bold">
                <ShieldCheck aria-hidden className="size-[18px] shrink-0" />
                Safe {formatAddress(address)}
              </Name>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-sm">
                {[...groups].map(([text, chainIds]) => (
                  <span key={text} className="flex items-center gap-2.5">
                    {text}
                    <ChainIcons chainIds={chainIds} />
                  </span>
                ))}
              </div>
            </div>
          </div>
          {SAFES_ENABLED && (
            <nav aria-label="In this Safe" className="flex gap-1 rounded-full bg-safe-strong p-1 max-md:w-full">
              <Tab to={page} isActive={tab === "tokens"}>
                Tokens
              </Tab>
              <Tab to={`${page}&tab=history`} isActive={tab === "history"}>
                History
              </Tab>
            </nav>
          )}
        </div>
      </div>
    </section>
  );
}

function Tab({ to, isActive, children }: { to: string; isActive: boolean; children: string }) {
  return (
    <Link
      to={to}
      aria-current={isActive ? "true" : undefined}
      className={cn(
        "inline-flex h-9 items-center justify-center rounded-full px-[18px] text-sm max-md:h-11 max-md:flex-1",
        isActive ? "bg-white font-semibold" : "font-medium hover:bg-white/30",
      )}
    >
      {children}
    </Link>
  );
}

const toNetwork = ({ chainId, owners, threshold }: SafeChainDeployment, connected: readonly string[]): SafeOnChain => ({
  chainId,
  owners: owners.length,
  threshold,
  isYours: owners.some((owner) => connected.includes(owner.toLowerCase())),
});

/**
 * The bar above a run from a Safe, and nothing above any other run. The run has saved who signs; while it waits, the
 * owners of now are known for one network.
 */
export function RunSafeBar({
  state,
  wait,
  request,
}: {
  state: ConsolidationState | null;
  wait: SafeWait | null;
  request: ReturnType<typeof safeRequestOf>;
}) {
  const connected = useConnectedAddresses();
  const scope = state && runScope(state);
  if (!state || scope?.kind !== "safe") return null;
  const account = accountFor(toAccountsMap(state.accounts), scope.safe);
  const saved = account.kind === "safe" ? Object.values(account.deployments).filter((on) => on.controlled) : [];
  const you = connected.map((address) => address.toLowerCase());
  const networks = saved
    .map((on) => toNetwork(on, you))
    .map((network) => {
      if (wait?.kind !== "waiting" || network.chainId !== request?.record.chainId) return network;
      const signed = wait.owners.filter((owner) => owner.signed).length;
      return { ...network, owners: wait.owners.length, threshold: signed + wait.missing };
    });
  return <SafeBar address={scope.safe} networks={networks} tab={null} />;
}
