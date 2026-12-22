import type { Address, Chain, Hex } from "viem";
import { chains, transports } from "~/data/supported-chains";
import { getNativeBalance } from "./gas";

import { getDeloraRefuelQuote } from "./gas-delora";
import { getGasZipRefuelQuote, type QuoteOptions } from "./gas-zip";
import { shortAmount } from "./short-amount";
import { formatAddress } from "./utils";

/** A quoted refuel ready to send from the source wallet. */
export interface GasRefuelQuote {
  provider: "gaszip" | "delora";
  fromChainId: number;
  toChainId: number;
  /** Native wei the source wallet spends (the deposit transaction's value). */
  depositWei: bigint;
  /** Native wei the provider expects to deliver on the destination. */
  expectedWei: bigint;
  expiresAtMs?: number;
  minimumApplied?: boolean;
  /** Landed threshold for the balance-based delivery wait. */
  minDeliveredWei: bigint;
  tx: { to: Address; data: Hex; value: bigint };
}

/**
 * A sent refuel, persisted in `ConsolidationState.metadata.gasRefuels` so the
 * `gas-topup-wait` step can confirm delivery (including across a page reload
 * or retry — the pre-deposit baseline makes the check idempotent).
 */
export interface GasRefuelRecord {
  provider: "gaszip" | "delora";
  txHash: string;
  stepId?: string;
  requiredBalanceWei?: string;
  depositWei?: string;
  fromChainId: number;
  toChainId: number;
  toAddress: Address;
  /** Destination wallet's native balance BEFORE the deposit was sent (wei, as string for persistence). */
  baselineWei: string;
  /** Delivery threshold: landed when balance ≥ baseline + minDelivered (wei, as string). */
  minDeliveredWei: string;
}

/**
 * A deposit through Gas.zip. With `fallback`, through Delora when Gas.zip can't deliver it for at most
 * `maxDepositWei`.
 */
export async function getGasRefuelQuote(
  fromChainId: number,
  toChainId: number,
  targetOutputWei: bigint,
  from: Address,
  to: Address,
  options?: QuoteOptions & { fallback?: boolean },
): Promise<GasRefuelQuote> {
  try {
    return await getGasZipRefuelQuote(fromChainId, toChainId, targetOutputWei, from, to, options);
  } catch (error) {
    if (options?.fallback && options.maxDepositWei !== undefined) {
      try {
        return await getDeloraRefuelQuote(fromChainId, toChainId, targetOutputWei, from, to, options.maxDepositWei);
      } catch (fallbackError) {
        console.warn("[gas] Delora can't deliver either", fromChainId, toChainId, fallbackError);
      }
    }
    throw new Error(`GasRefuelError: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Wait until a sent refuel visibly lands: the destination wallet's native
 * balance reaches `baseline + minDelivered`. Provider-agnostic and idempotent
 * — a retry after the funds already arrived resolves on the first poll.
 *
 * @param onProgress - invoked on every poll with whether this refuel has landed
 * @throws `GAS_TOPUP_TIMEOUT: ...` when the deadline passes (funds may still
 *   arrive later — the caller's retry path re-enters this wait)
 */
export async function waitForRefuelDelivery(
  refuel: GasRefuelRecord,
  timeoutMs = 180_000,
  pollIntervalMs = 5_000,
  onProgress?: (delivered: boolean) => void,
): Promise<void> {
  const chain = chains[refuel.toChainId as keyof typeof chains] as Chain | undefined;
  if (!chain) {
    throw new Error(`GasRefuelError: Unsupported destination chain ${refuel.toChainId}`);
  }
  const threshold =
    refuel.requiredBalanceWei !== undefined
      ? BigInt(refuel.requiredBalanceWei)
      : BigInt(refuel.baselineWei) + BigInt(refuel.minDeliveredWei);
  let missing: bigint | undefined;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const balance = await getNativeBalance(
        chain,
        refuel.toAddress,
        transports?.[refuel.toChainId as keyof typeof transports],
      );
      if (balance >= threshold) {
        onProgress?.(true);
        return;
      }
      missing = threshold - balance;
      onProgress?.(false);
    } catch {
      // Transient RPC error — keep polling until the deadline.
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  if (missing !== undefined)
    throw new Error(
      `GAS_TOPUP_TIMEOUT: Still short ${shortAmount(missing, chain.nativeCurrency.decimals, "up")} ${chain.nativeCurrency.symbol} at ${formatAddress(refuel.toAddress)} on ${chain.name}. Retry to keep waiting.`,
    );
  throw new Error("GAS_TOPUP_TIMEOUT: Gas refuel delivery confirmation timed out");
}
