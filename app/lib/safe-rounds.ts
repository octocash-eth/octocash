import type { Address } from "viem";
import { accountFor, safeDeploymentOn, toAccountsMap } from "./accounts";
import type { ConsolidationState, SafeStepExecution, TransactionStep } from "./types";

/** How a Safe does this step, when more than one owner has to sign for it. */
function signedByOthers(step: TransactionStep | undefined): SafeStepExecution | undefined {
  return step?.execution?.via === "safe" && step.execution.threshold > 1 ? step.execution : undefined;
}

/** How many times the owners of a Safe have to sign. Steps of one batch share their signatures. */
export function signatureRounds(plan: TransactionStep[]): number {
  return new Set(plan.map((step) => signedByOthers(step)?.batchId).filter((id) => id !== undefined)).size;
}

/** Whether this step is signed together with the step above it. */
export function sharesSignature(plan: TransactionStep[], index: number): boolean {
  const batchId = signedByOthers(plan[index])?.batchId;
  return batchId !== undefined && signedByOthers(plan[index - 1])?.batchId === batchId;
}

/** How many times the owners still have to sign after this step and what is signed with it. */
export function roundsLeft(plan: TransactionStep[], step: TransactionStep): number {
  const later = plan.slice(plan.indexOf(step) + 1);
  return signatureRounds(
    later.filter(
      (other) =>
        other.status === "pending" &&
        (other.execution === undefined || other.execution.batchId !== step.execution?.batchId),
    ),
  );
}

/** Who has to sign, and how often. One for each number of owners, which can differ per network. */
export interface SignatureNeed {
  threshold: number;
  /** Empty when the run didn't save them. */
  owners: Address[];
  rounds: number;
  chainIds: number[];
}

export function signatureNeeds(state: ConsolidationState): SignatureNeed[] {
  const accounts = toAccountsMap(state.accounts);
  const groups = new Map<string, { threshold: number; owners: Address[]; steps: TransactionStep[] }>();
  for (const step of state.plan) {
    const execution = signedByOthers(step);
    if (!execution) continue;
    const { threshold, safeAddress } = execution;
    const owners = safeDeploymentOn(accountFor(accounts, safeAddress), step.chainId)?.owners ?? [];
    const key = `${threshold}:${owners.map((owner) => owner.toLowerCase()).sort()}`;
    const group = groups.get(key) ?? { threshold, owners, steps: [] };
    group.steps.push(step);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ threshold, owners, steps }) => ({
    threshold,
    owners,
    rounds: signatureRounds(steps),
    chainIds: [...new Set(steps.map(({ chainId }) => chainId))],
  }));
}

export function ownersText(threshold: number, owners: number, isYours = true): string {
  if (threshold > 1) return `${threshold} of ${owners} owners sign`;
  // The others can move its money without you.
  if (owners > 1) return `Any of ${owners} owners can sign alone`;
  return isYours ? "Only you need to sign" : "1 owner signs";
}
