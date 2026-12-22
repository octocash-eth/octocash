import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Helper function to format addresses as 0xaaaa..bbbb
export function formatAddress(address: string): string {
  if (!address || address.length < 10) return address;
  const prefix = address.slice(0, 6);
  const suffix = address.slice(-4);
  return `${prefix}..${suffix}`;
}

export async function tryCatch<T>(fn: Promise<T>): Promise<[T | null, Error | null]> {
  try {
    const value = await fn;
    return [value, null];
  } catch (err) {
    return [null, err as Error];
  }
}

/** "Dec 17, 10:42 AM", with the year when it isn't this one. */
export function dateText(time: number): string {
  const date = new Date(time);
  const isThisYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(isThisYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}
