import type { Address } from "viem";
import { chains } from "~/data/supported-chains";
import type { SafeAccount, SafeChainDeployment } from "~/lib/accounts";
import {
  getSafeInfo,
  getSafesByOwner,
  hasSafeTransactionService,
  type SafeCreation,
} from "~/lib/api/safe-transaction-service";
import { mapWithConcurrency } from "~/lib/concurrency";
import { isPlainSafe, lookalikes, wasMadeForOnly } from "~/lib/safe-ownership";

/**
 * How many Safes are probed at once (each probe fans out to all supported
 * chains). An owner sitting on dozens of Safes would otherwise burst hundreds
 * of concurrent anonymous requests and get every probe 429'd.
 */
export const PROBE_CONCURRENCY = 3;

/** The networks where Safes are looked for. */
export const SAFE_CHAIN_IDS = Object.keys(chains)
  .map(Number)
  .filter((chainId) => hasSafeTransactionService(chainId));

/** A Safe as the service describes it, and the networks where the service didn't answer. */
export interface ProbedSafe {
  /** With only the networks that answered: what isn't checked can't be planned with. */
  safe: SafeAccount;
  failedChainIds: number[];
  /** What the failed networks said earlier, null for "not there". Only to show: see {@link lastKnown}. */
  kept: Record<number, SafeChainDeployment | null>;
  /** Where it runs only Safe's own code, without modules or guards. See `isPlainSafe`. */
  plainChainIds: number[];
}

/** A Safe that the service lists for an owner. */
export interface FoundSafe extends ProbedSafe {
  /** Networks that list it for the owner. */
  listedChainIds: number[];
  /** Those of them that didn't say who else signs. */
  unreadChainIds: number[];
}

/** A connected owner that controls a deployment, when there is one. */
function ownerOf(
  deployments: Record<number, SafeChainDeployment>,
  connectedOwners: readonly Address[],
  fallback: Address,
): Address {
  const controlledOwners = new Set(
    Object.values(deployments)
      .filter((deployment) => deployment.controlled)
      .flatMap((deployment) => deployment.owners.map((owner) => owner.toLowerCase())),
  );
  return connectedOwners.find((owner) => controlledOwners.has(owner.toLowerCase())) ?? fallback;
}

/**
 * Probes a Safe address on ALL supported chains and assembles its
 * `SafeAccount` — a same-address redeployment whose owner set diverged must
 * still be surfaced (with `controlled: false`) so the user sees where their
 * Safe's address exists without being theirs. Chains whose service errors are
 * excluded from `deployments` entirely, because routing fails closed on
 * unverified chains, and named in `failedChainIds`.
 */
export async function probeSafeAccount(
  address: Address,
  connectedOwners: readonly Address[],
  now = Date.now(),
  fallbackOwner: Address = connectedOwners[0],
  chainIds: readonly number[] = SAFE_CHAIN_IDS,
): Promise<ProbedSafe> {
  const connectedLower = new Set(connectedOwners.map((owner) => owner.toLowerCase()));

  const probes = await Promise.allSettled(
    chainIds.map(async (chainId) => ({ chainId, info: await getSafeInfo(chainId, address) })),
  );

  const deployments: Record<number, SafeChainDeployment> = {};
  const plainChainIds: number[] = [];
  for (const probe of probes) {
    if (probe.status !== "fulfilled" || probe.value.info === null) continue;
    const { chainId, info } = probe.value;
    deployments[chainId] = {
      chainId,
      owners: info.owners,
      threshold: info.threshold,
      nonce: info.nonce,
      version: info.version,
      controlled: info.owners.some((owner) => connectedLower.has(owner.toLowerCase())),
    };
    if (isPlainSafe(info)) plainChainIds.push(chainId);
  }

  // Prefer a connected owner that actually controls a deployment; the caller's
  // fallback (the discovering owner, or the first connected address) only
  // applies when no controlled deployment was found.
  const ownerAddress = ownerOf(deployments, connectedOwners, fallbackOwner);

  return {
    safe: { kind: "safe", address, ownerAddress, deployments, fetchedAt: now },
    failedChainIds: chainIds.filter((_, index) => probes[index].status === "rejected"),
    kept: {},
    plainChainIds,
  };
}

/** Asks the networks that didn't answer again, and only those. The result is as old as its oldest part. */
export async function probeFailedChains(before: ProbedSafe, connectedOwners: readonly Address[]): Promise<ProbedSafe> {
  const { address, fetchedAt, ownerAddress } = before.safe;
  const again = await probeSafeAccount(address, connectedOwners, fetchedAt, ownerAddress, before.failedChainIds);
  const deployments = { ...before.safe.deployments, ...again.safe.deployments };
  return keepKnown(before, {
    ...again,
    safe: { ...again.safe, deployments, ownerAddress: ownerOf(deployments, connectedOwners, ownerAddress) },
    plainChainIds: [...before.plainChainIds, ...again.plainChainIds],
  });
}

/** The newest answer, with what was known before of the networks that failed now. */
export function keepKnown(before: ProbedSafe | undefined, now: ProbedSafe): ProbedSafe {
  if (!before) return now;
  const kept = { ...now.kept };
  for (const chainId of now.failedChainIds) {
    if (chainId in kept) continue;
    if (!before.failedChainIds.includes(chainId)) kept[chainId] = before.safe.deployments[chainId] ?? null;
    else if (chainId in before.kept) kept[chainId] = before.kept[chainId];
  }
  const isControlled = Object.values(now.safe.deployments).some(({ controlled }) => controlled);
  const safe = isControlled ? now.safe : { ...now.safe, ownerAddress: before.safe.ownerAddress };
  return { ...now, safe, kept };
}

/** The Safe with what its networks last said, also those that fail now. To show, never to plan with. */
export function lastKnown({ safe, kept }: ProbedSafe): SafeAccount {
  const earlier = Object.values(kept).filter((deployment) => deployment !== null);
  if (earlier.length === 0) return safe;
  return {
    ...safe,
    deployments: { ...Object.fromEntries(earlier.map((one) => [one.chainId, one])), ...safe.deployments },
  };
}

/** The networks of which nothing is known, not even from earlier. */
export const unknownChainIds = ({ failedChainIds, kept }: ProbedSafe): number[] =>
  failedChainIds.filter((chainId) => !(chainId in kept));

/**
 * Only this connected wallet could ever decide about the Safe, as far as can be known: on every network it is the only
 * owner now and it was the only one when the Safe was made, and the Safe runs nothing but Safe's own code. A co-owner
 * that the person added later and removed again isn't seen here: that took their own signature. Yes only when every
 * check passed; what isn't known is no. A Safe that looks like one of the `others` isn't clear enough either.
 *
 * `creationOf` is only asked when all the rest is fine.
 */
export async function isOnlyYours(
  { safe, failedChainIds, plainChainIds }: ProbedSafe,
  others: readonly string[],
  creationOf: (chainId: number, safe: Address) => Promise<SafeCreation | null>,
): Promise<boolean> {
  const deployments = Object.values(safe.deployments);
  const isFineNow =
    failedChainIds.length === 0 &&
    deployments.length > 0 &&
    deployments.every(
      ({ chainId, owners, controlled }) => controlled && owners.length === 1 && plainChainIds.includes(chainId),
    ) &&
    !lookalikes([safe.address, ...others]).has(safe.address.toLowerCase());
  if (!isFineNow) return false;
  const answers = await Promise.allSettled(
    deployments.map(async ({ chainId, owners }) =>
      wasMadeForOnly(owners[0], safe.address, await creationOf(chainId, safe.address)),
    ),
  );
  return answers.every((answer) => answer.status === "fulfilled" && answer.value);
}

/**
 * Discovers ONE owner's Gnosis Safes across every supported chain via the
 * per-network Safe Transaction Services, then probes each discovered address
 * on all chains (see `probeSafeAccount`).
 *
 * Discovery is per-owner and on-demand (see `useSafeSearch`) so N connected
 * wallets never fan out N × chains requests at once — that used to trip the
 * public API's rate limit and made discovery silently collapse to "no safes".
 * `failedChainIds` names every network that didn't answer somewhere. If every
 * by-owner request fails, this throws instead of returning no Safes: a
 * throttled scan must not masquerade as an owner without Safes.
 *
 * `probe` lets a search over several owners read a Safe they share only once,
 * and `chainIds` lets it ask again only where nothing was answered, as named in
 * `unlistedChainIds`.
 */
export async function discoverSafesForOwner(
  owner: Address,
  connectedOwners: readonly Address[],
  now = Date.now(),
  probe: (address: Address) => Promise<ProbedSafe> = (address) =>
    probeSafeAccount(address, connectedOwners, now, owner),
  chainIds: readonly number[] = SAFE_CHAIN_IDS,
): Promise<{ safes: FoundSafe[]; failedChainIds: number[]; unlistedChainIds: number[] }> {
  const byChain = await Promise.allSettled(chainIds.map((chainId) => getSafesByOwner(chainId, owner)));

  // Safe address (lowercase) -> checksummed address as first reported, and the networks that list it.
  const discovered = new Map<string, { address: Address; chainIds: number[] }>();
  const failed = new Set<number>();
  let firstFailure: unknown;
  for (const [index, result] of byChain.entries()) {
    const chainId = chainIds[index];
    if (result.status !== "fulfilled") {
      failed.add(chainId);
      firstFailure ??= result.reason;
      continue;
    }
    for (const address of result.value) {
      const known = discovered.get(address.toLowerCase());
      if (known) known.chainIds.push(chainId);
      else discovered.set(address.toLowerCase(), { address, chainIds: [chainId] });
    }
  }
  if (failed.size === byChain.length && byChain.length > 0) throw firstFailure;

  const unlistedChainIds = [...failed];
  const safes = await mapWithConcurrency([...discovered.values()], PROBE_CONCURRENCY, async ({ address, chainIds }) => {
    const probed = await probe(address);
    const unreadChainIds = chainIds.filter((chainId) => probed.failedChainIds.includes(chainId));
    return { ...probed, listedChainIds: chainIds, unreadChainIds };
  });
  for (const { failedChainIds } of safes) for (const chainId of failedChainIds) failed.add(chainId);
  return { safes, unlistedChainIds, failedChainIds: SAFE_CHAIN_IDS.filter((chainId) => failed.has(chainId)) };
}
