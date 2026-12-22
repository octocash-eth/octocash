import { type Address, getAddress, isAddressEqual, zeroAddress } from "viem";
import { type AccountsMap, stepGasPayer } from "./accounts";
import { gatheredAmount } from "./payment";
import type { StepResult, TransactionStep } from "./types";
export function gapKey(chainId: number, walletAddress: Address): string {
  return `${chainId}:${getAddress(walletAddress)}`;
}

/** Each step's planned output as if it had succeeded, for {@link gatheredAmount} while planning. */
export function plannedResults(steps: TransactionStep[]): Record<string, StepResult> {
  return Object.fromEntries(
    steps.map((s) => [s.id, { stepId: s.id, status: "success", chainId: s.chainId, actualOutput: s.outputToken }]),
  );
}

/** Shared by draft reconciliation and recovery of old plans without a saved total. */
export function gasRequirements(steps: TransactionStep[], accounts?: AccountsMap) {
  const units = new Map<string, bigint>();
  // Gas is charged to whoever SIGNS the step: the wallet itself for EOAs, the
  // owner EOA for Safe steps (execTransaction's msg.sender pays). Native
  // *value* always comes from the step wallet's own balance, so for Safe
  // steps the two are tracked under different keys.
  const groups = new Map<string, { chainId: number; wallet: Address; gasWei: bigint; nativeSpendWei: bigint }>();

  const groupFor = (chainId: number, wallet: Address) => {
    const key = gapKey(chainId, wallet);
    let group = groups.get(key);
    if (!group) {
      group = { chainId, wallet: getAddress(wallet) as Address, gasWei: 0n, nativeSpendWei: 0n };
      groups.set(key, group);
    }
    return group;
  };

  for (const step of steps) {
    if (
      step.type === "attestation" ||
      step.type === "gas-topup" ||
      step.type === "gas-topup-wait" ||
      step.type === "gnosis-wait"
    )
      continue;
    const wallet = step.inputTokens[0]?.walletAddress;
    if (!wallet) continue;
    const gasPayer = stepGasPayer(step, accounts);
    const payerKey = gapKey(step.chainId, gasPayer);
    units.set(payerKey, (units.get(payerKey) ?? 0n) + (step.estimatedGas?.gasUnits ?? 0n));
    groupFor(step.chainId, gasPayer).gasWei += step.estimatedGas?.gasCostWei ?? 0n;
    if (step.exactAmount !== undefined) {
      // A payment spends its exact amount, not its inputs: what arrives in the plan pays first, the wallet's own
      // balance only the rest.
      if (isAddressEqual(step.outputToken.token, zeroAddress)) {
        const inPlace = step.inputTokens.reduce((sum, t) => (t.provenance === undefined ? sum + t.amount : sum), 0n);
        const arriving = gatheredAmount(step, plannedResults(steps), steps) - inPlace;
        if (step.exactAmount > arriving) groupFor(step.chainId, wallet).nativeSpendWei += step.exactAmount - arriving;
      }
      continue;
    }
    for (const input of step.inputTokens) {
      if (
        isAddressEqual(input.token, zeroAddress) &&
        input.provenance === undefined &&
        isAddressEqual(input.walletAddress, wallet)
      ) {
        groupFor(step.chainId, wallet).nativeSpendWei += input.amount;
      }
    }
  }

  return { groups, units };
}
