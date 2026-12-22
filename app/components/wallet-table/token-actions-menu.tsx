import { Copy, ExternalLink, MoreHorizontal } from "lucide-react";
import { zeroAddress } from "viem";
import { addressUrl } from "~/components/address/address-link";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { supportedChains } from "~/data/supported-chains";
import type { TokenAmount } from "~/lib/types";

function getExplorerUrl(chainId: number, tokenAddress: string, walletAddress: string): string {
  if (tokenAddress === zeroAddress) return addressUrl(walletAddress, chainId) ?? "";
  const chain = supportedChains.find((c) => c.id === chainId);
  if (!chain) return "";
  return `${chain.explorerUrl}/token/${tokenAddress}?a=${walletAddress}`;
}

interface TokenActionsMenuProps {
  token: TokenAmount;
  /** Says which token the menu is for, such as "USDC on Base, 0x7A3f..C8E2". */
  tokenLabel: string;
  isSafe?: boolean;
}

/** The "⋯" menu of a token card. */
export function TokenActionsMenu({ token, tokenLabel, isSafe = false }: TokenActionsMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`Actions for ${tokenLabel}`}
          // A finger needs more room than the circle has.
          className="relative size-8 rounded-full bg-primary/10 p-0 text-pink-700 after:absolute after:-inset-1.5 hover:bg-primary/25 hover:text-pink-700 has-[>svg]:px-0 data-[state=open]:bg-primary/25 dark:bg-primary/15 dark:text-pink-400 dark:hover:bg-primary/30 dark:data-[state=open]:bg-primary/30"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {token.token !== zeroAddress && (
          <DropdownMenuItem onSelect={() => navigator.clipboard.writeText(token.token)}>
            <Copy />
            Copy token address
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => navigator.clipboard.writeText(token.walletAddress)}>
          <Copy />
          {isSafe ? "Copy Safe address" : "Copy wallet address"}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => window.open(getExplorerUrl(token.chainId, token.token, token.walletAddress), "_blank")}
        >
          <ExternalLink />
          View token on explorer
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
