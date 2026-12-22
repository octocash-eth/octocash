import type { RowSelectionState } from "@tanstack/react-table";
import * as React from "react";
import { type Address, formatUnits, getAddress, isAddress, parseUnits, zeroAddress } from "viem";
import {
  type DestinationNote,
  type DestinationSelection,
  destinationChainIds,
} from "~/components/dashboard/destination-fields";
import { useDashboardForm } from "~/context/run-provider";
import { getRailgunTokenOptions } from "~/data/railgun";
import { supportedChains } from "~/data/supported-chains";
import { USDC } from "~/data/token-contracts";
import { useConnectedAddresses } from "~/hooks/use-connected-addresses";
import type { SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { useEnabledSafes } from "~/hooks/use-enabled-safes";
import { type AccountsMap, accountFor, controlledOn, type WalletAccount } from "~/lib/accounts";
import { isRailgunAddress } from "~/lib/railgun";
import type { DashboardForm, RunRequest } from "~/lib/run-record";
import { scopeOfSources } from "~/lib/run-scope";
import { capToBalance, getTokenId } from "~/lib/tokens";
import type { DestinationToken, SourceToken, TokenAmount } from "~/lib/types";

const BASE = 8453;

export interface ConsolidationForm {
  /** What the field of each selected token shows, also when nothing was entered there. */
  amounts: Record<string, string>;
  setAmount(tokenId: string, value: string): void;
  /** Why the amount of a selected token can't be used; null when it can. */
  amountError(tokenId: string): string | null;
  /** Some selected token has an amount that can't be used. */
  hasAmountError: boolean;
  /** Some selected token has an amount above 0. */
  hasAmount: boolean;
  /** What the destination fields show: the person's choice, and the defaults for the rest. */
  destination: DestinationSelection;
  /** Also takes an update of what is shown, so that a late answer changes only its own part. */
  setDestination(destination: DestinationSelection | ((current: DestinationSelection) => DestinationSelection)): void;
  /** With Safe tokens selected, the chains where a Safe can receive them. */
  allowedChainIds?: number[];
  betaAccepted: boolean;
  setBetaAccepted(accepted: boolean): void;
  /** USD value of the amounts in the fields, of the tokens with a price. */
  selectedUsd: number;
  /** The selected tokens with the amounts in their fields; 0 where a field is empty or can't be used. */
  planned: TokenAmount[];
  /** Exactly what the fields show; null until everything is valid. */
  request: RunRequest | null;
  /** A field of the destination that became empty by itself, and why; null when none did. */
  destinationNote: DestinationNote | null;
  /** The destination is a Safe the person chose, and it is still being loaded: there is no request until it is. */
  isSafeLoading: boolean;
  /** Why there is no request, in the order the person would fix it; null when there is one. */
  blockedReason: string | null;
  /** Why the amounts can't be sent yet; null when they can. */
  amountReason: string | null;
}

interface Options {
  /** The tokens on the dashboard. */
  tokens: TokenAmount[];
  /** Which of them are selected. */
  rowSelection: RowSelectionState;
  accounts?: AccountsMap;
  /** How far each enabled Safe in `accounts` got, by lowercase address. One that isn't in it counts as read. */
  safeChecks?: ReadonlyMap<string, SafeCheck>;
  usdOf: (token: TokenAmount) => number | undefined;
}

/** The form with this selection. An amount lasts as long as its token is selected. */
export function withSelection(form: DashboardForm, ids: string[]): DashboardForm {
  const selected = new Set(ids);
  const amounts = Object.fromEntries(Object.entries(form.amounts).filter(([id]) => selected.has(id)));
  return { ...form, selection: ids, amounts };
}

/** Why `value` can't be sent of `token`; null when it can. An empty field is 0 and leaves the token out. */
export function checkAmount(value: string, token: TokenAmount): string | null {
  const text = value.trim();
  if (text === "") return null;
  if (/^\d*,\d*$/.test(text) && text !== ",") return "Use a dot for decimals, like 1.5";
  if (!/^\d*\.?\d*$/.test(text) || text === ".") return "Enter a number";
  const decimals = text.split(".")[1]?.length ?? 0;
  if (decimals > token.decimals) {
    return token.decimals === 0
      ? `${token.symbol} has no decimals`
      : `${token.symbol} has at most ${token.decimals} decimals`;
  }
  const units = parseUnits(text, token.decimals);
  if (units === 0n) return "Enter an amount above 0";
  if (units > token.amount) {
    return `More than your balance of ${formatUnits(token.amount, token.decimals)} ${token.symbol}`;
  }
  return null;
}

function isSafe(accounts: AccountsMap | undefined, address: string | undefined): boolean {
  return !!address && isAddress(address) && accountFor(accounts, getAddress(address)).kind === "safe";
}

function usdcOn(chainId: number | undefined, isRailgun: boolean): DestinationSelection["tokenInfo"] {
  if (chainId === undefined) return undefined;
  const address = USDC[chainId];
  if (!address) return undefined;
  if (isRailgun && !getRailgunTokenOptions(chainId).some((option) => option.address === address)) return undefined;
  return { address, decimals: 6, symbol: "USDC" };
}

/**
 * Amounts per selected token and the destination, as the dashboard shows them, and the request that is made of exactly
 * that. Everything lives in the tab's one dashboard form, so it is still there after "Back" from the review.
 */
export function useConsolidationForm({
  tokens,
  rowSelection,
  accounts,
  safeChecks,
  usdOf,
}: Options): ConsolidationForm {
  const [form, updateForm] = useDashboardForm();
  const connected = useConnectedAddresses();

  const selected = React.useMemo(
    () => tokens.filter((token) => rowSelection[getTokenId(token)]),
    [tokens, rowSelection],
  );

  const amounts = React.useMemo(
    () => Object.fromEntries(selected.map((token) => [getTokenId(token), shownAmount(form.amounts, token)])),
    [selected, form.amounts],
  );
  const errors = React.useMemo(
    () => new Map(selected.map((token) => [getTokenId(token), checkAmount(amounts[getTokenId(token)], token)])),
    [selected, amounts],
  );

  // Safe mode: every selected token is in a Safe (the Addresses / Safes tabs never mix them). Planning then only
  // accepts the source Safe in between. This still offers the chains of the destination Safe too; planning refuses one
  // where the source Safe isn't.
  const safeMode = selected.length > 0 && selected.every((token) => isSafe(accounts, token.walletAddress));

  const [enabledSafes] = useEnabledSafes();
  const hasSelection = selected.length > 0;
  // Defaults the person never changed follow the tokens: those of Safe tokens differ from those of an address's.
  const mode = safeMode ? "safes" : "addresses";
  const isDefaultFor = React.useRef<(f: DashboardForm) => boolean>(() => false);
  isDefaultFor.current = (f) => !f.isDestinationChosen && hasSelection && f.destinationDefaultsFor !== mode;
  const isShown = form.isDestinationShown === true && !isDefaultFor.current(form);
  const chosen = form.destination;

  // Tokens of a Safe also show where it couldn't be checked again, but nothing is planned with them there.
  const uncheckedToken = selected.find(
    ({ walletAddress, chainId }) =>
      safeChecks?.get(walletAddress.toLowerCase())?.failedChainIds.includes(chainId) &&
      !controlledOn(accountFor(accounts, walletAddress), chainId),
  );

  // Until the panel has shown a destination, the defaults; after that, what is stored, emptied where not allowed.
  let walletAddress = isShown ? chosen.walletAddress : connected[0] ? getAddress(connected[0]) : undefined;
  let note = isShown ? (form.destinationNote ?? null) : null;
  // A destination chosen as a Safe is never sent to as a plain address: it waits for the Safe, or empties.
  let isSafeLoading = false;
  if (isShown && walletAddress && isChosenSafe(form, enabledSafes, walletAddress) && !isSafe(accounts, walletAddress)) {
    const check = safeChecks?.get(walletAddress.toLowerCase());
    const reason = !enabledSafes.includes(walletAddress.toLowerCase())
      ? SAFE_TURNED_OFF
      : check?.status === "loading"
        ? null
        : check?.status === "unread" || check?.failedChainIds.length
          ? SAFE_NOT_LOADED
          : SAFE_NOT_CONTROLLED;
    if (reason) {
      walletAddress = undefined;
      note = reason;
    } else {
      isSafeLoading = true;
    }
  }

  /** Whether `chainId` would be allowed if every network that didn't answer for the Safes of this run had. */
  const isUnchecked = (chainId: number): boolean => {
    const didFail = (address: string | undefined) =>
      !!address && !!safeChecks?.get(address.toLowerCase())?.failedChainIds.includes(chainId);
    const isToSafe = isSafe(accounts, walletAddress);
    if (isToSafe && !didFail(walletAddress) && !controlledOn(accountFor(accounts, walletAddress as Address), chainId)) {
      return false;
    }
    return (isToSafe && didFail(walletAddress)) || (safeMode && selected.some((t) => didFail(t.walletAddress)));
  };

  const allowedChainIds = React.useMemo(() => {
    if (!safeMode) return undefined;
    const chainIds = new Set<number>();
    const addControlledChains = (account: WalletAccount) => {
      if (account.kind !== "safe") return;
      for (const deployment of Object.values(account.deployments)) {
        if (deployment.controlled) chainIds.add(deployment.chainId);
      }
    };
    for (const token of selected) addControlledChains(accountFor(accounts, token.walletAddress));
    if (walletAddress && isAddress(walletAddress)) addControlledChains(accountFor(accounts, getAddress(walletAddress)));
    return [...chainIds];
  }, [safeMode, selected, accounts, walletAddress]);

  const chainIds = destinationChainIds(walletAddress, accounts, allowedChainIds);
  // Not stored with the destination: it passes when the Safe is checked again.
  let uncheckedNote: string | null = null;
  let chainId: number | undefined;
  let tokenInfo: DestinationSelection["tokenInfo"];
  if (!isShown) {
    chainId = chainIds.includes(BASE) ? BASE : undefined;
    tokenInfo = usdcOn(chainId, isRailgunAddress(walletAddress));
  } else if (isSafeLoading || walletAddress === undefined) {
    // Nothing is known yet of where that Safe is; and without a wallet, where it was is kept.
    chainId = chosen.chainId;
    tokenInfo = chosen.tokenInfo;
  } else if (chosen.chainId !== undefined && !chainIds.includes(chosen.chainId) && isUnchecked(chosen.chainId)) {
    chainId = chosen.chainId;
    tokenInfo = chosen.tokenInfo;
    uncheckedNote = `We couldn't check your Safe on ${chainName(chosen.chainId)}. Try again, or choose another chain.`;
  } else if (chosen.chainId !== undefined && !chainIds.includes(chosen.chainId)) {
    note = `${chainName(chosen.chainId)} can't receive these tokens any more. Choose another chain.`;
  } else {
    chainId = chosen.chainId;
    tokenInfo = chosen.tokenInfo;
  }
  const destination = useStable({ walletAddress, chainId, tokenInfo });

  // From the moment the panel shows a destination it is stored, and what became empty stays empty.
  React.useEffect(() => {
    if (!isShown && !hasSelection) return;
    if (isShown && sameDestination(chosen, destination) && (form.destinationNote ?? null) === note) return;
    updateForm(
      (f) => ({
        ...f,
        destination,
        isDestinationShown: true,
        destinationNote: note ?? undefined,
        ...(isShown ? {} : { destinationDefaultsFor: mode }),
      }),
      { isAutomatic: true },
    );
  }, [isShown, hasSelection, chosen, destination, note, form.destinationNote, updateForm, mode]);

  const latestDestination = React.useRef(destination);
  latestDestination.current = destination;

  const sources = React.useMemo(
    () =>
      selected.flatMap((token) => {
        const value = amounts[getTokenId(token)].trim();
        if (value === "" || errors.get(getTokenId(token))) return [];
        return [{ token, amount: parseUnits(value, token.decimals) }];
      }),
    [selected, amounts, errors],
  );
  const hasAmountError = [...errors.values()].some((error) => error !== null);
  const betaAccepted = form.railgunBetaAccepted;

  const planned = React.useMemo(
    () =>
      selected.map((token) => ({
        ...token,
        amount: sources.find((source) => source.token === token)?.amount ?? 0n,
      })),
    [selected, sources],
  );
  const selectedUsd = sources.reduce((sum, { token, amount }) => sum + (usdOf({ ...token, amount }) ?? 0), 0);

  const isBlocked = uncheckedNote !== null || uncheckedToken !== undefined;
  const request = React.useMemo<RunRequest | null>(() => {
    const { walletAddress: wallet = "", chainId, tokenInfo } = destination;
    const isRailgun = isRailgunAddress(wallet);
    if (hasAmountError || sources.length === 0 || !chainId || !tokenInfo) return null;
    if (!isRailgun && !isAddress(wallet)) return null;
    if (isRailgun && !betaAccepted) return null;
    if (isSafeLoading || isBlocked) return null;
    if (!isRailgun && isChosenSafe(form, enabledSafes, wallet) && !isSafe(accounts, wallet)) return null;

    const sourceTokens: SourceToken[] = sources.map(({ token, amount }) => ({
      amount,
      chainId: token.chainId,
      token: token.token,
      walletAddress: token.walletAddress,
      symbol: token.symbol,
      decimals: token.decimals,
      name: token.name,
    }));
    const destinationToken: DestinationToken = {
      token: getAddress(tokenInfo.address),
      chainId,
      // For Railgun the public holder is found while planning (a connected wallet in between shields); zeroAddress
      // stands in for it.
      walletAddress: isRailgun ? zeroAddress : getAddress(wallet as Address),
      symbol: tokenInfo.symbol,
      decimals: tokenInfo.decimals,
      ...(isRailgun ? { railgunAddress: wallet } : {}),
    };
    return {
      id: `consolidation-${Date.now()}`,
      kind: "consolidation",
      scope: scopeOfSources(sourceTokens, accounts),
      sourceTokens,
      destinationToken,
      accounts,
      form: { ...form, isFromSafes: safeMode, isToSafe: !isRailgun && isSafe(accounts, wallet) },
    };
  }, [
    destination,
    hasAmountError,
    sources,
    betaAccepted,
    accounts,
    form,
    safeMode,
    isSafeLoading,
    isBlocked,
    enabledSafes,
  ]);

  const setAmount = React.useCallback(
    (tokenId: string, value: string) => updateForm((f) => ({ ...f, amounts: { ...f.amounts, [tokenId]: value } })),
    [updateForm],
  );
  const setDestination = React.useCallback(
    (next: DestinationSelection | ((current: DestinationSelection) => DestinationSelection)) =>
      updateForm((f) => {
        const current = f.isDestinationShown && !isDefaultFor.current(f) ? f.destination : latestDestination.current;
        let chosen = typeof next === "function" ? next(current) : next;
        const isRailgun = isRailgunAddress(chosen.walletAddress);
        // A new chain gets USDC there; a 0zk address only takes the tokens Railgun shields.
        if (
          chosen.chainId !== undefined &&
          (!chosen.tokenInfo || (isRailgun && !shields(chosen.chainId, chosen.tokenInfo)))
        ) {
          chosen = { ...chosen, tokenInfo: usdcOn(chosen.chainId, isRailgun) };
        }
        return {
          ...f,
          destination: chosen,
          isDestinationShown: true,
          destinationNote: undefined,
          isDestinationChosen: true,
          isToSafe:
            isSafe(accounts, chosen.walletAddress) || enabledSafes.includes(chosen.walletAddress?.toLowerCase() ?? ""),
          railgunBetaAccepted: isRailgun && f.railgunBetaAccepted,
        };
      }),
    [updateForm, accounts, enabledSafes],
  );
  const setBetaAccepted = React.useCallback(
    (accepted: boolean) => updateForm((f) => ({ ...f, railgunBetaAccepted: accepted })),
    [updateForm],
  );
  const amountError = React.useCallback((tokenId: string) => errors.get(tokenId) ?? null, [errors]);

  const amountReason = hasAmountError
    ? "Fix the amounts marked in red."
    : sources.length === 0
      ? "Enter an amount to send."
      : null;
  const blockedReason = request
    ? null
    : (amountReason ??
      (uncheckedToken
        ? `We couldn't check your Safe on ${chainName(uncheckedToken.chainId)}. Try again, or leave out its tokens there.`
        : isSafeLoading
          ? SAFE_LOADING
          : (uncheckedNote ?? destinationReason(destination, betaAccepted, note))));
  const destinationNote = useStableNote(uncheckedNote ?? note, walletAddress === undefined ? "wallet" : "chain");

  return {
    blockedReason,
    amountReason,
    amounts,
    setAmount,
    amountError,
    hasAmountError,
    hasAmount: sources.length > 0,
    destination,
    setDestination,
    destinationNote,
    isSafeLoading,
    allowedChainIds,
    betaAccepted,
    setBetaAccepted,
    selectedUsd,
    planned,
    request,
  };
}

const SAFE_TURNED_OFF = "The Safe you chose was turned off. Choose where to send it.";
const SAFE_NOT_LOADED = "Your Safe couldn't be loaded. Choose where to send it.";
const SAFE_NOT_CONTROLLED = "You no longer control the Safe you chose on any chain. Choose where to send it.";
const SAFE_LOADING = "Loading your Safe…";

/** The person chose `address` as a Safe, or it is one of the Safes they enabled. */
function isChosenSafe(form: DashboardForm, enabledSafes: readonly string[], address: string): boolean {
  return (
    isAddress(address) &&
    ((form.isToSafe && form.destination.walletAddress?.toLowerCase() === address.toLowerCase()) ||
      enabledSafes.includes(address.toLowerCase()))
  );
}

function useStableNote(message: string | null, field: DestinationNote["field"]): DestinationNote | null {
  return React.useMemo(() => (message ? { field, message } : null), [message, field]);
}

function chainName(chainId: number): string {
  return supportedChains.find((chain) => chain.id === chainId)?.name ?? `Chain ${chainId}`;
}

function shields(chainId: number, token: NonNullable<DestinationSelection["tokenInfo"]>): boolean {
  return getRailgunTokenOptions(chainId).some((option) => option.address.toLowerCase() === token.address.toLowerCase());
}

function sameDestination(a: DestinationSelection, b: DestinationSelection): boolean {
  return (
    a.walletAddress === b.walletAddress &&
    a.chainId === b.chainId &&
    a.tokenInfo?.address === b.tokenInfo?.address &&
    a.tokenInfo?.symbol === b.tokenInfo?.symbol &&
    a.tokenInfo?.decimals === b.tokenInfo?.decimals
  );
}

/** The same object as long as nothing in it changed. */
function useStable(destination: DestinationSelection): DestinationSelection {
  const last = React.useRef(destination);
  if (!sameDestination(last.current, destination)) last.current = destination;
  return last.current;
}

function destinationReason(destination: DestinationSelection, betaAccepted: boolean, note: string | null): string {
  const { walletAddress, chainId, tokenInfo } = destination;
  const isRailgun = isRailgunAddress(walletAddress);
  if (!isRailgun && !isAddress(walletAddress ?? "")) return note ?? "Choose where to send it.";
  if (!chainId || !tokenInfo) return note ?? "Choose a chain and a token.";
  if (isRailgun && !betaAccepted) return "Confirm the Railgun beta notice.";
  return note ?? "Choose where to send it.";
}

/** The entered amount, or the whole balance when nothing was entered. */
function shownAmount(entered: Record<string, string>, token: TokenAmount): string {
  const id = getTokenId(token);
  return Object.hasOwn(entered, id) ? entered[id] : capToBalance(undefined, token);
}
