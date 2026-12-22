import { ChevronRight, PencilLine, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import type { Address } from "viem";
import { AddressDisplayAvatar, AddressDisplayRoot } from "~/components/address";
import { ChainIcons } from "~/components/chain/chain-icons";
import { safePage } from "~/components/run/run-layout";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import { balanceText, type SafeBalance } from "~/hooks/use-safe-balances";
import { controlledChainIds, type SafeAccount } from "~/lib/accounts";
import { formatAddress } from "~/lib/utils";
import { CANT_SIGN, CHECKING, COULDNT_CHECK, SAME_SHORT, signersText } from "./safe-text";

interface SafeCardProps {
  address: Address;
  /** Missing while it is being read, when it couldn't be, and when nobody connected can sign for it. */
  safe: SafeAccount | undefined;
  /** Why there is no `safe`. */
  missing: "loading" | "unread" | "not-yours";
  /** Another added Safe has the same short address. */
  isLookalike: boolean;
  balance: SafeBalance;
  /** What its runs need, if anything. */
  todo: string | null | undefined;
}

/** One added Safe. The whole card is a link to its page. */
export function SafeCard({ address, safe, missing, isLookalike, balance, todo }: SafeCardProps) {
  return (
    <article className="relative flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground transition-colors focus-within:border-ring hover:border-ring">
      <div className="flex items-center gap-3 bg-safe px-4 py-3.5 text-violet-500">
        <AddressDisplayRoot address={address} className="shrink-0">
          <AddressDisplayAvatar className="size-9 rounded-[7px] ring-2 ring-white" />
        </AddressDisplayRoot>
        <div className="min-w-0 flex-1">
          <h2 className="text-base leading-6 font-bold">
            <Link
              to={safePage(address)}
              aria-label={`Open Safe ${formatAddress(address)}`}
              title={address}
              className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-[3px] focus-visible:after:ring-violet-500 focus-visible:after:ring-inset"
            >
              Safe {formatAddress(address)}
            </Link>
          </h2>
          {safe && <p className="text-[13px] leading-[18px]">{signersText(safe)}</p>}
          {!safe && missing === "loading" && <p className="text-[13px] leading-[18px]">{CHECKING}</p>}
        </div>
        <ChevronRight aria-hidden className="size-[18px] shrink-0" />
      </div>
      {isLookalike && (
        <div className="px-4 pt-3.5 text-[13px] leading-[18px]">
          <p className="flex gap-1.5">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-pink-700 dark:text-pink-400" />
            {SAME_SHORT}
          </p>
          <p className="mt-1 font-mono text-xs break-all">{address}</p>
        </div>
      )}
      {safe || missing === "loading" ? (
        <div className="flex items-end justify-between gap-3 px-4 py-3.5">
          <Balance balance={safe ? balance : null} />
          {safe && (
            <ChainIcons
              chainIds={controlledChainIds(safe)}
              className="shrink-0 gap-[5px] pb-[7px]"
              iconClassName="size-[18px]"
            />
          )}
        </div>
      ) : (
        <p className="px-4 py-3.5 text-sm">{missing === "unread" ? COULDNT_CHECK : CANT_SIGN}</p>
      )}
      {todo && (
        <p className="mt-auto flex items-center gap-2 border-t border-border bg-purple-50 px-4 py-2.5 text-sm leading-5 dark:bg-purple-400/10">
          <PencilLine aria-hidden className="size-3.5 shrink-0 text-pink-700 dark:text-pink-400" />
          {todo}
        </p>
      )}
    </article>
  );
}

function Balance({ balance }: { balance: SafeBalance }) {
  const formatFiat = useFormatFiat();
  return (
    <div className="min-w-0">
      <p className="text-[13px] leading-[18px] text-muted-foreground">Balance in this Safe</p>
      {balance ? (
        <>
          <p className="text-2xl leading-8 font-bold break-words tabular-nums">{balanceText(balance, formatFiat)}</p>
          {balance.isStillLoading && (
            <p className="text-[13px] leading-[18px] text-muted-foreground">Still looking for more.</p>
          )}
          {balance.isPartlyRead && (
            <p className="text-[13px] leading-[18px] text-muted-foreground">
              {balance.pricedCount > 0
                ? "We couldn't read every balance, so this amount may be wrong."
                : "We couldn't read every balance."}
            </p>
          )}
          {balance.unpricedCount > 0 && (
            <p className="text-[13px] leading-[18px] text-muted-foreground">
              {balance.unpricedCount === 1
                ? "1 token has no price and isn't counted"
                : `${balance.unpricedCount} tokens have no price and aren't counted`}
            </p>
          )}
        </>
      ) : (
        <>
          <Skeleton className="my-1 h-6 w-32" />
          <span className="sr-only">Loading balance</span>
        </>
      )}
    </div>
  );
}
