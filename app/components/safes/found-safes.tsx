import { ShieldCheck, TriangleAlert } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { Address } from "viem";
import { AddressDisplayAvatar, AddressDisplayRoot } from "~/components/address";
import { ChainIcons, onChains } from "~/components/chain/chain-icons";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Skeleton } from "~/components/ui/skeleton";
import { useFormatFiat } from "~/context/currency-provider";
import type { SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { balanceText, useSafeBalances } from "~/hooks/use-safe-balances";
import type { SafeSearch } from "~/hooks/use-safe-search";
import type { SafesChange } from "~/hooks/use-spendable-accounts";
import { controlledChainIds, type SafeAccount } from "~/lib/accounts";
import { lookalikes } from "~/lib/safe-ownership";
import type { SafeTodo } from "~/lib/safe-todo";
import { cn, formatAddress } from "~/lib/utils";
import { CheckAgain } from "./check-again";
import { CANT_SIGN, CHECKING, COULDNT_CHECK, SAME_SHORT, signersText } from "./safe-text";

interface FoundSafesProps {
  found: SafeSearch;
  /** The Safes that are in Octocash now. */
  enabledSafes: readonly Address[];
  /** What is known of them, for one that the search missed, and which of them weren't read on every network. */
  knownSafes: readonly SafeAccount[];
  partlyReadSafes: ReadonlySet<string>;
  safeChecks: ReadonlyMap<string, SafeCheck>;
  todos: ReadonlyMap<string, SafeTodo>;
  isSearching: boolean;
  onSearchAgain: () => void;
  /** Gets only what changes, because another tab can have saved meanwhile. */
  onSave: (change: SafesChange) => void;
  onClose: () => void;
}

interface Row {
  address: Address;
  /** Missing for one that was added before, when nothing is known of it now. */
  safe?: SafeAccount;
  unreadChainIds: number[];
  /** How far an added one got that the search missed. */
  check?: SafeCheck;
}

const sameSafe = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function titleOf({ safes, isComplete }: SafeSearch): string {
  if (safes.length > 0) return `We found ${safes.length} ${safes.length === 1 ? "Safe" : "Safes"} you can sign for`;
  return isComplete ? "We found no Safes you can sign for" : "We couldn't finish looking for Safes";
}

/** Which Safes to use in Octocash, out of those that were found and those that were added before. */
export function FoundSafes({
  found,
  enabledSafes,
  knownSafes,
  partlyReadSafes,
  safeChecks,
  todos,
  isSearching,
  onSearchAgain,
  onSave,
  onClose,
}: FoundSafesProps) {
  const titleId = useId();
  // What the person changed. Without a change, what was added when the box opened is ticked, and what is only theirs.
  // Not what another tab adds meanwhile: a tick only changes when somebody looks.
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [addedBefore] = useState(enabledSafes);
  const isFirst = addedBefore.length === 0;
  const wasAdded = (address: string) => addedBefore.some((safe) => sameSafe(safe, address));
  const isAdded = (address: string) => enabledSafes.some((safe) => sameSafe(safe, address));
  const startsTicked = (address: string) =>
    wasAdded(address) || found.safes.some((one) => one.startsTicked && sameSafe(one.safe.address, address));
  const isTicked = (address: string) => choices.get(address.toLowerCase()) ?? startsTicked(address);

  const rows = useMemo<Row[]>(
    () => [
      ...found.safes.map(({ safe, unreadChainIds }) => ({ address: safe.address, safe, unreadChainIds })),
      ...addedBefore
        .filter((address) => !found.safes.some(({ safe }) => sameSafe(safe.address, address)))
        .map((address) => ({
          address,
          safe: knownSafes.find((safe) => sameSafe(safe.address, address)),
          unreadChainIds: [],
          check: safeChecks.get(address.toLowerCase()),
        })),
    ],
    [found, addedBefore, knownSafes, safeChecks],
  );
  const ticked = rows.map(({ address }) => address).filter(isTicked);
  const alike = lookalikes(rows.map(({ address }) => address));
  const readable = useMemo(
    () => rows.flatMap(({ safe }) => (safe && controlledChainIds(safe).length > 0 ? [safe] : [])),
    [rows],
  );
  const partlyRead = new Set([
    ...partlyReadSafes,
    ...found.safes.filter(({ isPartlyRead }) => isPartlyRead).map(({ safe }) => safe.address.toLowerCase()),
  ]);
  const balanceOf = useSafeBalances({ safes: readable, partlyRead, added: enabledSafes });
  const formatFiat = useFormatFiat();
  const textOf = (address: Address) => {
    const balance = balanceOf(address);
    return balance && balanceText(balance, formatFiat);
  };

  const save = () => {
    // Not what the person left as it was: another tab can have added or removed it.
    onSave({
      add: ticked.filter((address) => !wasAdded(address)),
      remove: rows.map(({ address }) => address).filter((address) => startsTicked(address) && !isTicked(address)),
    });
  };
  const saveText = !isFirst
    ? "Save"
    : ticked.length === 0
      ? "Continue without Safes"
      : `Add ${ticked.length} ${ticked.length === 1 ? "Safe" : "Safes"}`;

  return (
    <section
      aria-labelledby={titleId}
      className="mb-4 rounded-xl border border-secondary/40 bg-card px-5 py-[18px] text-card-foreground max-md:p-4"
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck aria-hidden className="mt-[3px] size-[18px] shrink-0 text-pink-700 dark:text-pink-400" />
        <div>
          <h2 id={titleId} className="text-base leading-6 font-semibold">
            {titleOf(found)}
          </h2>
          {rows.length > 0 && (
            <p className="mt-0.5 text-sm text-muted-foreground">
              {isFirst ? "They stay separate from your wallets." : "Choose which ones to use in Octocash."} Anyone can
              make a Safe with you as an owner, so only tick Safes you know.
            </p>
          )}
        </div>
      </div>
      {!found.isComplete && <CheckAgain isChecking={isSearching} onClick={onSearchAgain} className="mt-3" />}
      {rows.length > 0 && (
        <ul className="my-3.5 space-y-2">
          {rows.map((row) => (
            <li key={row.address.toLowerCase()}>
              <SafeRow
                row={row}
                isTicked={isTicked(row.address)}
                onChange={(next) => setChoices(new Map(choices).set(row.address.toLowerCase(), next))}
                isLookalike={alike.has(row.address.toLowerCase())}
                balance={textOf(row.address)}
                removing={
                  isAdded(row.address) && !isTicked(row.address) ? todos.get(row.address.toLowerCase()) : undefined
                }
              />
            </li>
          ))}
        </ul>
      )}
      {readable.some(({ address }) => textOf(address)?.startsWith("~")) && (
        <p className="-mt-1 mb-3.5 text-[13px] leading-[18px] text-muted-foreground">
          An amount with ~ can miss some tokens.
        </p>
      )}
      <div className={cn("flex flex-wrap items-center gap-2", rows.length === 0 && "mt-3.5")}>
        {rows.length > 0 && (
          <Button size="lg" className="px-5 max-md:h-11" onClick={save}>
            {saveText}
          </Button>
        )}
        <Button
          variant="ghost"
          size="lg"
          className="px-3.5 text-pink-700 max-md:h-11 dark:text-pink-400"
          onClick={onClose}
        >
          {rows.length === 0 ? "Close" : isFirst ? "Not now" : "Cancel"}
        </Button>
      </div>
    </section>
  );
}

interface SafeRowProps {
  row: Row;
  isTicked: boolean;
  onChange: (next: boolean) => void;
  isLookalike: boolean;
  /** Null while it is being read. */
  balance: string | null;
  /** The unfinished runs of a Safe that is about to be removed. */
  removing: SafeTodo | undefined;
}

function noteOf({ safe, unreadChainIds, check }: Row): string {
  if (safe && controlledChainIds(safe).length > 0) {
    if (unreadChainIds.length === 0) return signersText(safe);
    const read = controlledChainIds(safe);
    return `${signersText(safe)} ${onChains(read)}. We couldn't check who signs ${onChains(unreadChainIds)}.`;
  }
  if (safe && unreadChainIds.length > 0) return "We couldn't check who signs";
  if (check?.status === "loading") return CHECKING;
  return check?.status === "read" && check.failedChainIds.length === 0 ? CANT_SIGN : COULDNT_CHECK;
}

function SafeRow({ row, isTicked, onChange, isLookalike, balance, removing }: SafeRowProps) {
  const id = useId();
  const { address, safe, unreadChainIds } = row;
  const controlled = safe ? controlledChainIds(safe) : [];
  const chainIds = [...new Set([...controlled, ...unreadChainIds])].sort((a, b) => a - b);
  const parts = { warning: isLookalike, note: true, balance: controlled.length > 0, chains: chainIds.length > 0 };
  const described = Object.entries({ ...parts, removing: removing !== undefined }).filter(([, isShown]) => isShown);
  return (
    <>
      <label
        htmlFor={id}
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors",
          isTicked ? "border-primary bg-card-selected" : "border-border bg-card hover:border-ring",
        )}
      >
        <Checkbox
          id={id}
          checked={isTicked}
          onCheckedChange={(checked) => onChange(checked === true)}
          className="mt-2"
          aria-label={`Safe ${address}`}
          aria-describedby={described.map(([part]) => `${id}-${part}`).join(" ")}
        />
        <AddressDisplayRoot address={address} className="shrink-0">
          <AddressDisplayAvatar className="size-8 rounded-md" />
        </AddressDisplayRoot>
        <span className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <span className="min-w-0 max-sm:basis-full">
            <span className="block text-sm leading-5 font-semibold">{formatAddress(address)}</span>
            <span className="block font-mono text-xs leading-[18px] break-all">{address}</span>
            <span id={`${id}-note`} className="block text-[13px] leading-[18px] text-muted-foreground">
              {noteOf(row)}
            </span>
            {isLookalike && (
              <span id={`${id}-warning`} className="mt-1 flex gap-1.5 text-[13px] leading-[18px]">
                <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-pink-700 dark:text-pink-400" />
                {SAME_SHORT}
              </span>
            )}
          </span>
          {chainIds.length > 0 && (
            <span className="flex shrink-0 flex-col items-end gap-[3px] max-sm:w-full max-sm:flex-row max-sm:items-center max-sm:justify-between">
              {controlled.length > 0 && (
                <span id={`${id}-balance`} className="text-sm leading-5 font-semibold tabular-nums">
                  {balance ?? (
                    <>
                      <Skeleton className="my-0.5 h-4 w-16" />
                      <span className="sr-only">Loading balance</span>
                    </>
                  )}
                </span>
              )}
              <span id={`${id}-chains`} hidden>
                {onChains(chainIds)}
              </span>
              <ChainIcons chainIds={chainIds} iconClassName="size-3.5" />
            </span>
          )}
        </span>
      </label>
      {removing && (
        <p id={`${id}-removing`} className="mt-1.5 px-3 pb-1 text-sm">
          {removing.unfinished === 1
            ? "This Safe has an unfinished run."
            : `This Safe has ${removing.unfinished} unfinished runs.`}{" "}
          Its history comes back when you add the Safe again.
          {removing.request === "waits" &&
            " A request still waits in the Safe. Removing the Safe here doesn't withdraw it."}
          {removing.request === "maybe" &&
            " If a request still waits in the Safe, removing the Safe here doesn't withdraw it."}
        </p>
      )}
    </>
  );
}
