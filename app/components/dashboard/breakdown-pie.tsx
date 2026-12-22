import { type ReactNode, useState } from "react";
import { getAddress } from "viem";
import { mainnet } from "viem/chains";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { useFormatFiat } from "~/context/currency-provider";
import { ETH, USDC, WBTC } from "~/data/token-contracts";
import { type BreakdownBy, type BreakdownSlice, formatShare } from "~/lib/breakdown";
import { getChainName, getTokenIconUrl } from "~/lib/tokens";
import { formatAddress } from "~/lib/utils";

export const PIE_TITLES: Record<BreakdownBy, string> = { type: "By token", wallet: "By wallet", chain: "By chain" };

/** A well-known token stands for each type. "Other" has no icon. */
const TYPE_ICONS: Record<string, string> = {
  "ETH-like": getTokenIconUrl(mainnet.id, ETH[mainnet.id]),
  "BTC-like": getTokenIconUrl(mainnet.id, WBTC[mainnet.id]),
  "USD-like": getTokenIconUrl(mainnet.id, USDC[mainnet.id]),
};

function sliceName(by: BreakdownBy, { key, othersCount }: BreakdownSlice): string {
  if (othersCount !== undefined) return `${othersCount} others`;
  if (by === "wallet") return formatAddress(getAddress(key));
  if (by === "chain") return getChainName(Number(key));
  return key;
}

interface BreakdownPieProps {
  by: BreakdownBy;
  slices: readonly BreakdownSlice[];
}

/** A ring and the list of its slices. The list says everything the ring shows, so color is never the only cue. */
export function BreakdownPie({ by, slices }: BreakdownPieProps) {
  const formatFiat = useFormatFiat();
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const highlighted = hovered ?? focused;
  // A single slice has no others to fade, so highlighting it would do nothing.
  const canHighlight = slices.length > 1;

  const isFaded = (key: string) => (canHighlight && highlighted !== null && highlighted !== key ? "" : undefined);
  const hoverProps = (key: string) => ({
    "data-faded": isFaded(key),
    onMouseEnter: () => setHovered(key),
    onMouseLeave: () => setHovered(null),
  });

  const label = slices.map((s) => `${sliceName(by, s)} ${formatFiat(s.usd)} ${formatShare(s.share)}`).join(", ");
  let end = 0;

  return (
    <PieSection title={PIE_TITLES[by]}>
      <svg
        role="img"
        aria-label={`${PIE_TITLES[by]}: ${label}`}
        viewBox="0 0 80 80"
        className="size-20 shrink-0 *:transition-opacity *:data-faded:opacity-30"
      >
        {slices.map((slice) => {
          const start = end;
          end += slice.share;
          return canHighlight ? (
            // The stroke in the card's color leaves a gap of 2 px between two slices, at any size of the ring.
            <path
              key={slice.key}
              data-slot="pie-slice"
              d={arcPath(start, end)}
              fill={slice.color}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
              className="stroke-card"
              {...hoverProps(slice.key)}
            />
          ) : (
            <circle
              key={slice.key}
              data-slot="pie-slice"
              cx={40}
              cy={40}
              r={31.5}
              fill="none"
              stroke={slice.color}
              strokeWidth={13}
            />
          );
        })}
      </svg>
      <ul className="min-w-0 flex-1 text-[13px] leading-[18px]">
        {slices.map((slice) => (
          <li
            key={slice.key}
            // Focus highlights the slice, like hovering does
            tabIndex={canHighlight ? 0 : undefined}
            onFocus={() => setFocused(slice.key)}
            onBlur={() => setFocused(null)}
            {...hoverProps(slice.key)}
            className="-mx-1 flex items-center gap-1.5 rounded-sm px-1 py-0.5 outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-foreground data-faded:opacity-45"
          >
            <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: slice.color }} />
            <SliceLabel by={by} slice={slice} />
            <span className="ml-auto whitespace-nowrap tabular-nums">{formatFiat(slice.usd)}</span>
            <span className="min-w-7 shrink-0 text-right text-muted-foreground tabular-nums">
              {formatShare(slice.share)}
            </span>
          </li>
        ))}
      </ul>
    </PieSection>
  );
}

/** One pie's place in the breakdown; `children` are the ring and its list, or their placeholders. */
export function PieSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 border-t border-border/60 py-3.5">
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      <div data-slot="pie" className="flex items-center gap-3">
        {children}
      </div>
    </section>
  );
}

function SliceLabel({ by, slice }: { by: BreakdownBy; slice: BreakdownSlice }) {
  const name = sliceName(by, slice);
  if (by === "wallet" && slice.othersCount === undefined) {
    return (
      <AddressDisplayRoot address={getAddress(slice.key)} className="min-w-0 gap-1.5">
        <AddressDisplayAvatar className="size-3.5" />
        <AddressDisplayText />
      </AddressDisplayRoot>
    );
  }

  const typeIcon = by === "type" ? TYPE_ICONS[slice.key] : undefined;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {/* The name is right beside it. */}
      <span aria-hidden className="contents">
        {by === "chain" && slice.othersCount === undefined && <ChainIcon chain={name} className="size-3.5" />}
        {typeIcon && <TokenIcon token={name} iconUrl={typeIcon} className="size-3.5" />}
      </span>
      <span className="truncate" title={name}>
        {name}
      </span>
    </span>
  );
}

/** Ring segment between two fractions of the circle, clockwise from the top. */
function arcPath(from: number, to: number): string {
  const point = (fraction: number, radius: number) => {
    const angle = 2 * Math.PI * fraction;
    return `${(40 + radius * Math.sin(angle)).toFixed(2)} ${(40 - radius * Math.cos(angle)).toFixed(2)}`;
  };
  // In three parts: SVG draws nothing for one arc that ends where it starts, as that of an almost full ring does.
  const third = (to - from) / 3;
  const stops = [from + third, to - third, to];
  const outer = stops.map((stop) => `A39 39 0 0 1 ${point(stop, 39)}`).join("");
  const inner = [to - third, from + third, from].map((stop) => `A24 24 0 0 0 ${point(stop, 24)}`).join("");
  return `M${point(from, 39)}${outer}L${point(to, 24)}${inner}Z`;
}
