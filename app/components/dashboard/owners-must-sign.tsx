import { PenLine } from "lucide-react";
import type { Address } from "viem";
import { type AccountsMap, accountFor, safeDeploymentOn } from "~/lib/accounts";
import { cn } from "~/lib/utils";

interface OwnersMustSignProps {
  safe: Address | undefined;
  accounts: AccountsMap | undefined;
  /** Where the Safe will do something. */
  chainIds: readonly number[];
  className?: string;
}

/**
 * Says before Review that the other owners of a Safe are needed. Not how often: only the plan knows that, and the review
 * says it.
 */
export function OwnersMustSign({ safe, accounts, chainIds, className }: OwnersMustSignProps) {
  if (!safe) return null;
  const account = accountFor(accounts, safe);
  const needs = new Set<string>();
  let hasCosigners = false;
  for (const chainId of chainIds) {
    const deployment = safeDeploymentOn(account, chainId);
    if (!deployment) continue;
    needs.add(`${deployment.threshold} of ${deployment.owners.length} owners must sign`);
    if (deployment.threshold > 1) hasCosigners = true;
  }
  if (!hasCosigners) return null;
  return (
    <p className={cn("flex items-start gap-2 text-sm leading-5", className)}>
      <PenLine aria-hidden className="mt-[3px] size-3.5 shrink-0 text-pink-700 dark:text-pink-400" />
      {needs.size === 1 ? [...needs][0] : "Other owners must sign too"}
    </p>
  );
}
