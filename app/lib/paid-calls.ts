import type { Address, Call, Hex } from "viem";
import type { TokenAmount } from "./types";

/**
 * Continuing a list of calls that was sent one by one. The list is built again
 * on a retry and can differ: an approval that went through isn't needed
 * anymore, and one that was used up is needed again. Calls that move money are
 * always there, in the same order, so those tell how far an earlier try got.
 */

const APPROVE_SELECTOR = "0x095ea7b3";

/** Contract and function of a call; amounts and quotes change when it is built again. */
export function callKey(call: { to?: Address | null; data?: Hex }): string {
  return `${call.to ?? ""}:${(call.data ?? "0x").slice(0, 10)}`.toLowerCase();
}

/**
 * The keys of a whole list. Two swaps can go through the same contract and
 * function, so each key also has the tokens the step spends: without one of
 * them the list is another one, even when it is as long.
 */
export function callKeys(calls: Call[], inputs: TokenAmount[] = []): string[] {
  const tokens = new Set(inputs.filter((input) => input.amount > 0n).map((input) => input.token.toLowerCase()));
  const suffix = tokens.size > 0 ? `:${[...tokens].join(",")}` : "";
  return calls.map((call) => callKey(call) + suffix);
}

/** Anything but an approval. Approving twice is harmless, so approvals are never skipped. */
export const pays = (key: string): boolean => key.split(":")[1] !== APPROVE_SELECTOR;

/**
 * Index of the first call to send after the calls in `sent` went through, or
 * null when that can't be told. `keys` is the new list and `total` the whole
 * list `sent` was the start of; both must have the same payments.
 */
export function indexAfterPaid(keys: string[], sent: string[], total: string[] | undefined): number | null {
  const paid = sent.filter(pays).length;
  if (paid === 0) return 0;
  const payments = keys.map((key, index) => ({ key, index })).filter(({ key }) => pays(key));
  const before = total?.filter(pays);
  if (before?.length !== payments.length || before.some((key, i) => key !== payments[i].key)) return null;
  // What was sent has to be the start of that list. A key read from the chain doesn't have the tokens.
  const isSent = (key: string, i: number) => before[i] === key || before[i].startsWith(`${key}:`);
  if (payments.length <= paid || !sent.filter(pays).every(isSent)) return null;
  return payments[paid - 1].index + 1;
}
