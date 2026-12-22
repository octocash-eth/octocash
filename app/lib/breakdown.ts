import { CHAIN_COLORS, OTHER_COLOR, TYPE_COLORS, WALLET_COLORS } from "~/data/chart-colors";
import { type TokenKind, tokenKind } from "./token-kind";
import type { TokenAmount } from "./types";

const MAX_SLICES = 6;

export type BreakdownBy = "type" | "wallet" | "chain";

export interface BreakdownSlice {
  // type: "ETH-like" | "BTC-like" | "USD-like" | "Other"; wallet: lowercase address; chain: chain id as a string;
  // "others" for the folded slice in every grouping.
  key: string;
  usd: number;
  share: number; // 0..1
  color: string;
  othersCount?: number;
}

const TYPE_LABELS: Record<TokenKind, keyof typeof TYPE_COLORS> = {
  eth: "ETH-like",
  btc: "BTC-like",
  usd: "USD-like",
  other: "Other",
};

export function buildBreakdown(
  tokens: readonly TokenAmount[],
  usdOf: (t: TokenAmount) => number | undefined,
  by: BreakdownBy,
): BreakdownSlice[] {
  const wallets = [...new Set(tokens.map((t) => t.walletAddress.toLowerCase()))].sort();
  const colorOf = (key: string, t: TokenAmount): string => {
    if (by === "type") return TYPE_COLORS[key as keyof typeof TYPE_COLORS];
    if (by === "chain") return CHAIN_COLORS[t.chainId] ?? OTHER_COLOR;
    return WALLET_COLORS[wallets.indexOf(key)] ?? OTHER_COLOR;
  };

  const totals = new Map<string, { usd: number; color: string }>();
  for (const t of tokens) {
    const usd = usdOf(t);
    if (usd === undefined || !(usd > 0)) continue;
    const key =
      by === "type"
        ? TYPE_LABELS[tokenKind(t.symbol)]
        : by === "wallet"
          ? t.walletAddress.toLowerCase()
          : String(t.chainId);
    const entry = totals.get(key) ?? { usd: 0, color: colorOf(key, t) };
    entry.usd += usd;
    totals.set(key, entry);
  }

  const total = [...totals.values()].reduce((sum, e) => sum + e.usd, 0);
  if (total === 0) return [];

  // The largest first, but what has no type of its own always goes last.
  const sorted = [...totals.entries()]
    .map(([key, e]) => ({ key, usd: e.usd, share: e.usd / total, color: e.color }))
    .sort((a, b) => Number(a.key === TYPE_LABELS.other) - Number(b.key === TYPE_LABELS.other) || b.usd - a.usd);
  if (sorted.length <= MAX_SLICES) return sorted;

  const shown = sorted.slice(0, MAX_SLICES - 1);
  const rest = sorted.slice(MAX_SLICES - 1);
  const usd = rest.reduce((sum, s) => sum + s.usd, 0);
  return [...shown, { key: "others", usd, share: usd / total, color: OTHER_COLOR, othersCount: rest.length }];
}

export function formatShare(share: number): string {
  const percent = share * 100;
  return percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}
