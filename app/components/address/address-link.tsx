import { type Address, isAddress } from "viem";
import { useEnsName } from "wagmi";
import { supportedChains } from "~/data/supported-chains";
import { cn, formatAddress } from "~/lib/utils";
import AddressAvatar from "./address-avatar";

/** The page of an address on the explorer of a network. None for a private 0zk address. */
export function addressUrl(address: string, chainId: number): string | undefined {
  const explorer = supportedChains.find(({ id }) => id === chainId)?.explorerUrl;
  return explorer && isAddress(address, { strict: false }) ? `${explorer}/address/${address}` : undefined;
}

interface AddressLinkProps {
  address: string;
  /** Its explorer is where the link goes. */
  chainId: number;
  /** The ENS name that was typed for it. Without one its own name shows, or else the short address. */
  name?: string;
  /** The whole address instead. */
  isFull?: boolean;
  /** Without its picture, where that is shown already. */
  hasAvatar?: boolean;
  avatarClassName?: string;
  /** For the link as a whole, such as a larger area to tap. */
  className?: string;
}

/**
 * The picture of an address with its name, as a link to the explorer. The one way to show such a link: in the colour
 * of the text around it, and underlined on hover. Plain text where the explorer has no page for it.
 */
export function AddressLink({
  address,
  chainId,
  name,
  isFull = false,
  hasAvatar = true,
  avatarClassName = "size-4",
  className,
}: AddressLinkProps) {
  const { data: ownName } = useEnsName({
    address: address as Address,
    chainId: 1,
    query: { enabled: !name && !isFull && isAddress(address, { strict: false }) },
  });
  const shown = isFull ? address : name || ownName || formatAddress(address);
  const content = (
    <>
      {hasAvatar && (
        <span aria-hidden className={cn("inline-flex shrink-0", isFull ? "mt-0.5" : "mr-1 align-[-3px]")}>
          <AddressAvatar addressOrEns={address} className={avatarClassName} />
        </span>
      )}
      {/* The line is on the text itself: one of the link doesn't reach into a box that cuts long names. */}
      <span
        title={address}
        className={cn(
          "underline-offset-2 group-hover/address:underline group-focus-visible/address:underline",
          isFull
            ? "min-w-0 font-mono text-xs break-all text-foreground"
            : "inline-block max-w-[24ch] overflow-clip align-bottom text-ellipsis",
        )}
      >
        {shown}
      </span>
    </>
  );
  const url = addressUrl(address, chainId);
  const layout = cn(isFull ? "flex items-start gap-1.5" : "whitespace-nowrap", className);
  if (!url) return <span className={layout}>{content}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${shown} on the block explorer (opens in a new tab)`}
      className={cn("group/address rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", layout)}
    >
      {content}
    </a>
  );
}
