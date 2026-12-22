import { formatUnits, parseUnits } from "viem";
import type { TokenAmount } from "./types";

/** What one whole token is worth in the chosen currency, and how many decimals that currency has. */
export interface FiatRate {
  perToken: number;
  decimals: number;
}

const isNumber = (text: string) => /^\d*\.?\d*$/.test(text) && /\d/.test(text);

/** Of an amount in tokens, what it is worth: "0.6142" is "2095.65". Text that isn't a number stays as it is. */
export function toFiatText(value: string, { perToken, decimals }: FiatRate): string {
  const text = value.trim();
  return isNumber(text) ? (Number(text) * perToken).toFixed(decimals) : value;
}

/**
 * How many tokens are worth `text`. What the whole balance is worth, as it is shown, is the exact balance: the cents
 * hide the rest, which would stay behind or be missing. Text that isn't a number stays as it is, so that it is still
 * an error.
 */
export function toTokenText(text: string, token: TokenAmount, rate: FiatRate): string {
  const trimmed = text.trim();
  if (!isNumber(trimmed)) return text;
  const fiat = Number(trimmed);
  if (fiat === 0) return "0";
  const balance = formatUnits(token.amount, token.decimals);
  if (fiat === Number(toFiatText(balance, rate))) return balance;
  const tokens = fiat / rate.perToken;
  // Twelve digits: more are only noise of the division.
  const decimals = Math.max(0, 11 - Math.floor(Math.log10(tokens)));
  const amount = tokens.toFixed(Math.min(decimals, token.decimals));
  return amount.includes(".") ? amount.replace(/\.?0+$/, "") : amount;
}

/** Whether `value` is a number of tokens above the balance. */
export function isOverBalance(value: string, token: TokenAmount): boolean {
  const text = value.trim();
  return isNumber(text) && parseUnits(text, token.decimals) > token.amount;
}
