import { type Address, type Hex, isAddress, keccak256, parseAbi } from "viem";
import {
  PINNED_SETTLER,
  PINNED_SETTLER_CODEHASH,
  SETTLER_CODEHASH_REQUIRED,
  SETTLER_FEATURE_TAKER_SUBMITTED,
  SETTLER_REGISTRY,
} from "~/data/settler";
import { getPublicClient } from "../public-client";

const registryAbi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)"]);
const TTL_MS = 60_000;

const cache = new Map<number, { value: Address | null; expires: number }>();
// Registry reads in flight, shared by concurrent callers (one route search per token in a plan).
const inFlight = new Map<number, Promise<Address | null>>();
// Bumped by every invalidation, so a read that started before it is not cached.
const epochs = new Map<number, number>();

/**
 * Returns the pinned Settler for `chainId` only when the 0x registry still points at it (or, on a
 * chain with a pinned code hash, when the deployed bytecode hashes to it).
 * Fails closed: a mismatch, a revert (paused feature), any RPC error, a result that isn't an
 * address, or a pinned address without a code hash on a chain that requires one
 * ({@link SETTLER_CODEHASH_REQUIRED}) yields null. Never rejects.
 */
export async function getLiveSettler(chainId: number): Promise<Address | null> {
  const pinned = PINNED_SETTLER[chainId];
  if (!pinned) return null;
  if (SETTLER_CODEHASH_REQUIRED.has(chainId) && !PINNED_SETTLER_CODEHASH[chainId]) return null;

  const hit = cache.get(chainId);
  if (hit && hit.expires > Date.now()) return hit.value;

  let read = inFlight.get(chainId);
  if (!read) {
    // readLiveSettler never rejects; the catch is a backstop so neither this promise nor the
    // cleanup chain below can surface as an unhandled rejection.
    const started = readLiveSettler(chainId, pinned).catch(() => null);
    read = started;
    inFlight.set(chainId, started);
    void started.finally(() => {
      if (inFlight.get(chainId) === started) inFlight.delete(chainId);
    });
  }
  return read;
}

async function readLiveSettler(chainId: number, pinned: Address): Promise<Address | null> {
  const epoch = epochs.get(chainId) ?? 0;
  const codeHash = PINNED_SETTLER_CODEHASH[chainId];
  if (codeHash) {
    // A chain with our own Settler fork (not in the 0x registry): pin the deployed bytecode.
    let code: unknown;
    try {
      code = await getPublicClient(chainId).getCode({ address: pinned });
    } catch {
      return null;
    }
    if (typeof code !== "string" || code === "0x") return null;
    const value = keccak256(code as Hex).toLowerCase() === codeHash.toLowerCase() ? pinned : null;
    if ((epochs.get(chainId) ?? 0) === epoch) cache.set(chainId, { value, expires: Date.now() + TTL_MS });
    return value;
  }
  let live: unknown;
  try {
    live = await getPublicClient(chainId).readContract({
      address: SETTLER_REGISTRY,
      abi: registryAbi,
      functionName: "ownerOf",
      args: [SETTLER_FEATURE_TAKER_SUBMITTED],
    });
  } catch {
    return null;
  }
  // A malformed result (a mocked or misbehaving RPC) is unavailable, like an error: not cached.
  if (typeof live !== "string" || !isAddress(live, { strict: false })) return null;
  const value = live.toLowerCase() === pinned.toLowerCase() ? pinned : null;
  if ((epochs.get(chainId) ?? 0) === epoch) cache.set(chainId, { value, expires: Date.now() + TTL_MS });
  return value;
}

export function invalidateLiveSettler(chainId: number): void {
  cache.delete(chainId);
  inFlight.delete(chainId);
  epochs.set(chainId, (epochs.get(chainId) ?? 0) + 1);
}

export function __resetSettlerGuard(): void {
  cache.clear();
  inFlight.clear();
}
