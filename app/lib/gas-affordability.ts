import { isAddressEqual } from "viem";
import { chains } from "~/data/supported-chains";
import { toAccountsMap } from "./accounts";
import { getNativeBalance } from "./gas";
import { fetchMaxFeePerGas } from "./gas-estimation";
import { gapKey, gasRequirements } from "./gas-requirements";
import { shortAmount } from "./short-amount";
import type { ConsolidationState, TransactionStep } from "./types";
import { formatAddress } from "./utils";

type Destination = NonNullable<TransactionStep["gasTopUpDestinations"]>[number];
const chainFor = (id: number) => chains[id as keyof typeof chains];
export class GasFundingRequired extends Error {
  name = "GasFundingRequired";
  constructor(dest: Destination, amount: bigint) {
    const chain = chainFor(dest.chainId);
    super(
      `Add ${shortAmount(amount, chain.nativeCurrency.decimals, "up")} ${chain.nativeCurrency.symbol} to ${formatAddress(dest.address)} on ${chain.name} and retry.`,
    );
  }
}
async function destinationNeed(step: TransactionStep) {
  const dest = step.gasTopUpDestinations?.[0],
    funding = step.gasFunding;
  if (!dest || !funding) throw new Error("Missing gas funding data");
  const [balance, fee] = await Promise.all([
    getNativeBalance(chainFor(dest.chainId), dest.address),
    fetchMaxFeePerGas(dest.chainId),
  ]);
  const requiredBalanceWei = BigInt(funding.destinationNativeWei) + BigInt(funding.destinationGasUnits) * fee;
  const deficitWei = requiredBalanceWei > balance ? requiredBalanceWei - balance : 0n;
  return { requiredBalanceWei, deficitWei, dest };
}
export async function assertFunded(step: TransactionStep) {
  const { deficitWei, dest } = await destinationNeed(step);
  if (deficitWei > 0n) throw new GasFundingRequired(dest, deficitWei);
}
/** Older plan amounts are deficits, not balances. Recover the remaining
 * wallet obligations when a previous deposit used an unknown part of the approval. */
export async function assertLegacyFunded(dest: Destination, state: ConsolidationState) {
  const remaining = state.plan
    .slice(state.currentStepIndex + 1)
    .filter((s) => s.status !== "success" && s.status !== "skipped");
  const { groups, units } = gasRequirements(remaining, toAccountsMap(state.accounts));
  const key = gapKey(dest.chainId, dest.address);
  const group = groups.get(key);
  const gasUnits = units.get(key) ?? 0n;
  const gas = gasUnits ? gasUnits * (await fetchMaxFeePerGas(dest.chainId)) : (group?.gasWei ?? 0n);
  const required = (group?.nativeSpendWei ?? 0n) + gas;
  const threshold = required || BigInt(dest.amountWei);
  const balance = await getNativeBalance(chainFor(dest.chainId), dest.address);
  if (balance < threshold) throw new GasFundingRequired(dest, threshold - balance);
}
export async function refreshFunding(step: TransactionStep, state: ConsolidationState) {
  const funding = step.gasFunding;
  if (!funding || step.gasTopUpDestinations?.length !== 1) throw new Error("Invalid gas funding step");
  const need = await destinationNeed(step);
  if (!need.deficitWei) return { ...need, availableWei: 0n, sendBudgetWei: 0n, protectedWei: 0n, reservedWei: 0n };
  const source = step.inputTokens[0];
  const [balance, fee] = await Promise.all([
    getNativeBalance(chainFor(step.chainId), source.walletAddress),
    fetchMaxFeePerGas(step.chainId),
  ]);
  let reserve = BigInt(funding.sourceNativeWei) + BigInt(funding.sourceGasUnits) * fee;
  for (const other of state.plan) {
    if (
      other.type !== "gas-topup" ||
      other.chainId !== step.chainId ||
      other.status === "success" ||
      other.status === "skipped" ||
      !isAddressEqual(source.walletAddress, other.inputTokens[0].walletAddress)
    )
      continue;
    if (other.id !== step.id) reserve += other.inputTokens[0].amount;
    reserve += (other.estimatedGas?.gasUnits ?? 0n) * fee;
  }
  const protectedWei = reserve - (step.estimatedGas?.gasUnits ?? 0n) * fee;
  const sendBudgetWei = balance - protectedWei;
  let availableWei = balance - reserve;
  for (const limit of [BigInt(funding.maxDepositWei), source.amount]) if (availableWei > limit) availableWei = limit;
  if (availableWei <= 0n) throw new GasFundingRequired(need.dest, need.deficitWei);
  return { ...need, availableWei, sendBudgetWei, protectedWei, reservedWei: reserve };
}
