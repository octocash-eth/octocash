import { ShieldCheck } from "lucide-react";
import * as React from "react";
import { type Address, getAddress, isAddress } from "viem";
import { useAccount } from "wagmi";
import { AddressSelector } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { RailgunPoolWarning } from "~/components/railgun/railgun-pool-warning";
import { formatTokenValue, getDefaultTokenOptions, type TokenData, TokenSelector } from "~/components/token";
import { Checkbox } from "~/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { getRailgunTokenOptions, RAILGUN_SUPPORTED_CHAINS } from "~/data/railgun";
import { supportedChains } from "~/data/supported-chains";
import { type AccountsMap, accountFor, controlledOn } from "~/lib/accounts";
import { isRailgunAddress } from "~/lib/railgun";

export interface DestinationSelection {
  /** Public 0x address (checksummed) or Railgun 0zk address. */
  walletAddress?: string;
  chainId?: number;
  tokenInfo?: {
    address: Address;
    decimals: number;
    symbol: string;
  };
}

/**
 * The chains that can receive at `walletAddress`: Railgun is only deployed on a few, a Safe only where it is deployed
 * and controlled, and Safe tokens only where a Safe can take them in between (`allowedChainIds`).
 */
export function destinationChainIds(
  walletAddress: string | undefined,
  accounts: AccountsMap | undefined,
  allowedChainIds: number[] | undefined,
): number[] {
  const isRailgun = isRailgunAddress(walletAddress);
  const account = walletAddress && isAddress(walletAddress) ? accountFor(accounts, getAddress(walletAddress)) : null;
  const safe = account?.kind === "safe" ? account : undefined;
  return supportedChains
    .map((chain) => chain.id as number)
    .filter((chainId) => !isRailgun || RAILGUN_SUPPORTED_CHAINS.includes(chainId))
    .filter((chainId) => !safe || controlledOn(safe, chainId))
    .filter((chainId) => allowedChainIds === undefined || allowedChainIds.includes(chainId));
}

/** A field of the destination that became empty by itself, and why. */
export interface DestinationNote {
  field: "wallet" | "chain";
  message: string;
}

interface DestinationFieldsProps {
  value: DestinationSelection;
  onChange: (value: DestinationSelection) => void;
  /** Whether the person accepted the Railgun beta risk (only for 0zk destinations). */
  betaAccepted?: boolean;
  onBetaAcceptedChange?: (accepted: boolean) => void;
  /** Enabled Safes are offered too, on the chains where they are deployed. */
  accounts?: AccountsMap;
  /** When set (Safe tokens), only these chains are offered. See {@link destinationChainIds}. */
  allowedChainIds?: number[];
  /** The Railgun beta box is shown elsewhere, next to the button that waits for it. */
  hideBeta?: boolean;
  /** A field that became empty by itself: it is marked, and says why. */
  note?: DestinationNote | null;
  /** `value.walletAddress` is a Safe the person chose that is still being loaded. */
  isSafeLoading?: boolean;
  /** The Safe whose money it is: offered first, as "This Safe". */
  thisSafe?: Address;
}

const LABELS = { wallet: "Send to", chain: "Chain", token: "Token" };

/** Where the money goes: wallet, chain and token. */
export function DestinationFields({
  value,
  onChange,
  betaAccepted = false,
  onBetaAcceptedChange,
  accounts,
  allowedChainIds,
  hideBeta = false,
  note = null,
  isSafeLoading = false,
  thisSafe,
}: DestinationFieldsProps) {
  // A wallet can be chosen after an ENS answer, when the other fields may have changed since this render.
  const latest = React.useRef(value);
  latest.current = value;
  const id = React.useId();
  const ids = {
    walletLabel: `${id}-wallet-label`,
    wallet: `${id}-wallet`,
    chain: `${id}-chain`,
    tokenLabel: `${id}-token-label`,
    token: `${id}-token`,
    note: `${id}-note`,
  };
  const noteFor = (field: DestinationNote["field"]) =>
    note?.field === field
      ? { "aria-invalid": true, "aria-describedby": ids.note }
      : { "aria-invalid": undefined, "aria-describedby": undefined };
  const noteText = (field: DestinationNote["field"]) =>
    note?.field === field && (
      <p id={ids.note} className="text-xs text-destructive">
        {note.message}
      </p>
    );
  const { addresses = [] as readonly Address[] } = useAccount();

  const isRailgun = isRailgunAddress(value.walletAddress);
  const isPublic = !!value.walletAddress && isAddress(value.walletAddress);

  // A Safe destination only offers chains where that Safe is deployed AND controlled by the connected owner: anywhere
  // else the funds would be stranded, or go to a deployment with other owners.
  const selectedAccount = isPublic ? accountFor(accounts, value.walletAddress as Address) : undefined;
  const selectedSafe = selectedAccount?.kind === "safe" ? selectedAccount : undefined;

  const safeAddresses = React.useMemo(
    () => Array.from(accounts?.values() ?? []).flatMap((account) => (account.kind === "safe" ? [account] : [])),
    [accounts],
  );
  const isThisSafe = (address: string) => thisSafe?.toLowerCase() === address.toLowerCase();
  const otherSafes = safeAddresses.filter((safe) => !isThisSafe(safe.address));
  const addressOptions = [
    ...(thisSafe ? [{ value: getAddress(thisSafe), keywords: "This Safe" }] : []),
    ...addresses.map((address) => ({ value: address })),
    ...otherSafes.map((safe) => ({ value: safe.address })),
  ];
  const nameOf = (address: string, shown: React.ReactNode): React.ReactNode =>
    isThisSafe(address) ? (
      "This Safe"
    ) : otherSafes.some((safe) => safe.address.toLowerCase() === address.toLowerCase()) ? (
      <>{shown} (Safe)</>
    ) : (
      shown
    );
  const isOwn =
    isSafeLoading ||
    (isPublic &&
      [...addresses, ...safeAddresses.map((safe) => safe.address)].some(
        (address) => address.toLowerCase() === value.walletAddress?.toLowerCase(),
      ));

  // Where a Safe that is still loading is deployed isn't known yet: only its chosen chain is shown, until it is.
  const chainIds = isSafeLoading
    ? value.chainId !== undefined
      ? [value.chainId]
      : []
    : destinationChainIds(value.walletAddress, accounts, allowedChainIds);
  // One that is kept although the Safe couldn't be checked there.
  if (note?.field === "chain" && value.chainId !== undefined && !chainIds.includes(value.chainId)) {
    chainIds.push(value.chainId);
  }
  const availableChains = chainIds.map((chainId) => ({
    chainId,
    name: supportedChains.find((chain) => chain.id === chainId)?.name ?? `Chain-${chainId}`,
  }));

  const destinationChain = value.chainId ? value.chainId.toString() : "";

  const tokenOptions = React.useMemo(() => {
    if (!value.chainId) return [];
    if (isRailgun) {
      // Only ERC20s can be shielded (no native ETH), so offer WETH/USDC/WBTC.
      return getRailgunTokenOptions(value.chainId).map((token) => ({
        value: formatTokenValue(value.chainId as number, token.address, token.decimals, token.symbol, token.name),
      }));
    }
    return getDefaultTokenOptions(value.chainId);
  }, [value.chainId, isRailgun]);

  const handleWalletChange = (walletAddress: string) => {
    const value = latest.current;
    if (isRailgunAddress(walletAddress)) {
      // Drop a chain Railgun isn't deployed on.
      const chainSupported = value.chainId !== undefined && RAILGUN_SUPPORTED_CHAINS.includes(value.chainId);
      onChange({
        ...value,
        walletAddress,
        chainId: chainSupported ? value.chainId : undefined,
        tokenInfo: chainSupported ? value.tokenInfo : undefined,
      });
      return;
    }
    // Drop a chain the newly picked Safe isn't deployed on.
    if (isAddress(walletAddress)) {
      const account = accountFor(accounts, walletAddress as Address);
      if (account.kind === "safe") {
        const chainSupported = value.chainId !== undefined && controlledOn(account, value.chainId);
        onChange({
          ...value,
          walletAddress: getAddress(walletAddress),
          chainId: chainSupported ? value.chainId : undefined,
          tokenInfo: chainSupported ? value.tokenInfo : undefined,
        });
        return;
      }
    }
    onChange({ ...value, walletAddress: isAddress(walletAddress) ? getAddress(walletAddress) : undefined });
  };

  const handleChainChange = (chainId: string) => {
    onChange({ ...value, chainId: Number(chainId), tokenInfo: undefined });
  };

  const handleTokenChange = (tokenData: TokenData) => {
    onChange({
      ...value,
      tokenInfo: { address: tokenData.address, decimals: tokenData.decimals, symbol: tokenData.symbol },
    });
  };

  const selectedChainName = availableChains.find((chain) => chain.chainId === value.chainId)?.name;
  const labelClass = "text-sm font-medium";

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <label id={ids.walletLabel} htmlFor={ids.wallet} className={labelClass}>
          {LABELS.wallet}
        </label>
        <AddressSelector
          id={ids.wallet}
          aria-labelledby={`${ids.walletLabel} ${ids.wallet}`}
          options={addressOptions}
          nameOf={nameOf}
          value={value.walletAddress ?? ""}
          onChange={handleWalletChange}
          chainId={value.chainId}
          searchPlaceholder="Another address, ENS or 0zk"
          allowRailgun
          {...noteFor("wallet")}
        />
        {noteText("wallet")}
        {isSafeLoading && <p className="text-xs text-muted-foreground">Loading your Safe…</p>}
        {isPublic && !isOwn && (
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="rounded border border-amber-600/40 bg-amber-50 px-1.5 py-px font-medium text-amber-800 dark:border-amber-400/40 dark:bg-amber-950/40 dark:text-amber-300">
              External
            </span>
            <span className="min-w-0 font-mono break-all">{value.walletAddress}</span>
          </p>
        )}
        {isRailgun && (
          <p className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Railgun private address</span>{" "}
            <span className="font-mono break-all">{value.walletAddress}</span>
          </p>
        )}
        {selectedSafe &&
          !isThisSafe(selectedSafe.address) &&
          value.chainId &&
          selectedSafe.deployments[value.chainId] && (
            <p className="text-xs text-muted-foreground">
              Safe on this chain: {selectedSafe.deployments[value.chainId].threshold} of{" "}
              {selectedSafe.deployments[value.chainId].owners.length} owners must sign (v
              {selectedSafe.deployments[value.chainId].version}).
            </p>
          )}
      </div>

      <div className={"grid grid-cols-2 gap-2.5"}>
        <div className="min-w-0 space-y-2">
          <label htmlFor={ids.chain} className={labelClass}>
            {LABELS.chain}
          </label>
          <Select value={destinationChain} onValueChange={handleChainChange} required disabled={isSafeLoading}>
            <SelectTrigger id={ids.chain} className="w-full" {...noteFor("chain")}>
              <SelectValue placeholder="Select chain" />
            </SelectTrigger>
            <SelectContent>
              {availableChains.map((chain) => (
                <SelectItem key={chain.chainId} value={chain.chainId.toString()}>
                  <div className="flex items-center gap-2">
                    <ChainIcon chain={chain.name} className="size-4" />
                    {chain.name}
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {noteText("chain")}
        </div>

        <div className="min-w-0 space-y-2">
          <label id={ids.tokenLabel} htmlFor={ids.token} className={labelClass}>
            {LABELS.token}
          </label>
          <TokenSelector
            id={ids.token}
            aria-labelledby={`${ids.tokenLabel} ${ids.token}`}
            chainId={value.chainId ?? 1}
            value={value.tokenInfo?.address || ""}
            onChange={handleTokenChange}
            disabled={!value.chainId || isSafeLoading}
            options={tokenOptions}
            placeholder="Select"
          />
        </div>
      </div>

      {isRailgun && value.chainId && value.tokenInfo && selectedChainName && (
        <RailgunPoolWarning
          chainId={value.chainId}
          token={value.tokenInfo.address}
          symbol={value.tokenInfo.symbol}
          decimals={value.tokenInfo.decimals}
          chainName={selectedChainName}
        />
      )}

      {isRailgun && (
        <p className="flex gap-2 text-xs leading-5 text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            Shielded funds go through Railgun's Private Proof of Innocence screening, which takes about 1 hour. Until it
            completes, they show as pending in your Railgun wallet.
          </span>
        </p>
      )}

      {isRailgun && !hideBeta && <RailgunBetaBox checked={betaAccepted} onCheckedChange={onBetaAcceptedChange} />}
    </div>
  );
}

/** "I understand the Railgun integration is in beta…": a 0zk destination waits for it. */
export function RailgunBetaBox({
  checked,
  onCheckedChange,
}: {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
}) {
  const id = React.useId();
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border/70 bg-muted/40 p-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(state) => onCheckedChange?.(state === true)}
        className="mt-0.5"
      />
      <label htmlFor={id} className="cursor-pointer text-sm leading-relaxed">
        I understand the Railgun integration is in beta and that I use it at my own risk.
      </label>
    </div>
  );
}
