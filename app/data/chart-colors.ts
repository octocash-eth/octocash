import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";

/** Color of "Other" and of the folded "N others" slice, also the fallback for anything without its own color. */
export const OTHER_COLOR = "#9c8ca6";

export const TYPE_COLORS = {
  "ETH-like": "#b940b9",
  "BTC-like": "#ffcd5b",
  "USD-like": "#80d2f7",
  Other: OTHER_COLOR,
} as const;

export const CHAIN_COLORS: Record<number, string> = {
  [mainnet.id]: "#b940b9",
  [arbitrum.id]: "#80d2f7",
  [base.id]: "#ffcd5b",
  [optimism.id]: "var(--slice-plum)",
  [polygon.id]: "var(--slice-mauve)",
  [gnosis.id]: "#ff70ac",
  [unichain.id]: "#b5507a",
  [linea.id]: "#5b95af",
};

/** Assigned in address order; a sixth or later wallet falls back to OTHER_COLOR. */
export const WALLET_COLORS = ["#ff70ac", "var(--slice-plum)", "#80d2f7", "#ffcd5b", "#b940b9"] as const;
