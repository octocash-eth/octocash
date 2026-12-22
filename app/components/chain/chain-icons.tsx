import { getChainName } from "~/lib/tokens";
import { cn } from "~/lib/utils";
import { ChainIcon } from "./chain-icon";

/** "on OP Mainnet and Base" */
export const onChains = (chainIds: readonly number[]): string =>
  `on ${new Intl.ListFormat("en").format(chainIds.map(getChainName))}`;

/** The networks something is on, read out as one sentence. */
export function ChainIcons({
  chainIds,
  className,
  iconClassName = "size-4",
}: {
  chainIds: readonly number[];
  className?: string;
  iconClassName?: string;
}) {
  return (
    <span role="img" aria-label={`O${onChains(chainIds).slice(1)}`} className={cn("inline-flex gap-1", className)}>
      {chainIds.map((chainId) => (
        <ChainIcon key={chainId} chain={getChainName(chainId)} className={iconClassName} />
      ))}
    </span>
  );
}
