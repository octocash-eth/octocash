import { formatUnits } from "viem";

/**
 * An amount for a message: "2,000", "0.0497", "0.0000087". Rounded up when it is what is needed, and down when it is
 * what there is. Small amounts keep two digits, so they never read as 0.
 */
export function shortAmount(raw: bigint, decimals: number, round: "up" | "down"): string {
  const digits = raw.toString().length;
  const wholeDigits = digits - decimals;
  // Of 0.0000087, the zeros after the dot and two more.
  const places = wholeDigits > 3 ? 2 : wholeDigits > 0 ? 4 : 2 - wholeDigits;
  let value = raw;
  if (places < decimals) {
    const unit = 10n ** BigInt(decimals - places);
    value = ((round === "up" ? raw + unit - 1n : raw) / unit) * unit;
  }
  const [whole, fraction] = formatUnits(value, decimals).split(".");
  const grouped = BigInt(whole).toLocaleString("en-US");
  return fraction ? `${grouped}.${fraction}` : grouped;
}
