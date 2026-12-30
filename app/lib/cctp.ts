import {
  type Address,
  type Call,
  type Chain,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  pad,
  parseAbi,
  zeroAddress,
} from "viem";
import { chainIdToDomain, messageTransmitter, tokenAddresses, tokenMessenger } from "~/data/cctp-contracts";
import { ALLOWANCE_HOLDER, PINNED_SETTLER } from "~/data/settler";
import { chains } from "~/data/supported-chains";
import { getPublicClient } from "~/lib/public-client";
import type { SendCallsFn } from "~/lib/send-calls";
import type { TokenAmount } from "~/lib/types";
import { feeTransfer } from "./move-fees";
import {
  allowanceHolderExecCalldata,
  executeCalldata,
  fixedCallAction,
  transferFromAction,
} from "./routing/settler-actions";
import { getLiveSettler, invalidateLiveSettler } from "./routing/settler-guard";
import { buildERC20ApprovalCalls } from "./tokens";

export type Attestation = {
  message: `0x${string}`;
  attestation: `0x${string}`;
  status: string;
  decodedMessage: {
    nonce: `0x${string}`;
    destinationDomain: string;
    decodedMessageBody: {
      amount: string;
      feeExecuted: string;
    };
  };
};

/**
 * Fast = `minFinalityThreshold` 1000 (confirmed). Small fee, seconds-to-minutes.
 * Standard = 2000 (finalized). Typically free, ~13-19 minutes.
 * Per CCTP v2: values <=1000 are treated as 1000, anything >1000 as 2000.
 */
export type TransferType = "fast" | "standard";

const CIRCLE_API_BASE = "https://iris-api.circle.com";

const MAX_FEE_BUFFER_NUM = 110n;
const MAX_FEE_BUFFER_DENOM = 100n;

/** Circle's quoted fee plus 10%, to absorb minor variance. */
export const withMaxFeeBuffer = (baseFee: bigint): bigint => (baseFee * MAX_FEE_BUFFER_NUM) / MAX_FEE_BUFFER_DENOM;

/**
 * `destinationCaller` for burns: restricts who can mint on the destination chain to Multicall3, so
 * the only way to call `receiveMessage` is via our atomic-multicall mint flow.
 */
export const getDestinationCaller = (destinationChainId: number): Hex => {
  const destChain = chains[destinationChainId as keyof typeof chains] as Chain;
  const multicall3Address = destChain?.contracts?.multicall3?.address;
  if (!multicall3Address) {
    throw new Error(`Multicall3 address not found for destination chain ${destinationChainId}`);
  }
  return pad(multicall3Address);
};
const BPS_DENOM = 10_000n;
// Circle occasionally returns a fractional `minimumFee` (e.g. 1.3 bps). Scale
// the bps before converting to BigInt so we preserve sub-bps precision without
// blowing up on `BigInt(1.3)`.
const BPS_SCALE = 1_000_000n;

const ATTESTATION_TIMEOUT_MS = 20 * 60 * 1000;
const ATTESTATION_POLL_INTERVAL_MS = 5_000;

export class AttestationTimeoutError extends Error {
  constructor(
    public readonly transactionHash: string,
    public readonly sourceChainId: number,
  ) {
    super(`Attestation retrieval timed out for tx ${transactionHash} on chain ${sourceChainId}`);
    this.name = "AttestationTimeoutError";
  }
}

/**
 * True when `e` is a fetch/AbortController cancellation (DOMException with
 * name "AbortError", or Node's "ABORT_ERR" code).
 *
 * Avoids the `e instanceof Error` gate because DOMException doesn't extend
 * Error in some runtimes (older Node, jsdom) — the standardized way to
 * detect cancellation is by the `name` / numeric `code` fields.
 */
export const isAbortError = (e: unknown): boolean => {
  if (!e || typeof e !== "object") return false;
  const name = (e as { name?: unknown }).name;
  const code = (e as { code?: unknown }).code;
  return name === "AbortError" || code === "ABORT_ERR" || code === 20;
};

/**
 * Sleeps for `ms` but rejects immediately if the signal is/becomes aborted.
 *
 * Why: the attestation poll has a 5s wait between attempts. Without aborting
 * that timer, cancelling mid-poll would still keep the call alive for up to
 * 5s before the next loop top notices `signal.aborted` — which is long
 * enough to feel broken in the manual-claim dialog Cancel flow.
 */
export const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export const finalityThresholdFor = (t: TransferType): number => (t === "standard" ? 2000 : 1000);

type CircleBurnFeeEntry = { finalityThreshold: number; minimumFee: number };

const feeBpsCache = new Map<string, { ts: number; bps: number }>();
const FEE_CACHE_TTL_MS = 60_000;

/** Test-only hook: clears the in-memory fee cache between cases. */
export const _clearFeeCacheForTests = () => feeBpsCache.clear();

const fetchBurnFeeBps = async (
  sourceChainId: number,
  destinationChainId: number,
  transferType: TransferType,
): Promise<number> => {
  const srcDomain = chainIdToDomain[sourceChainId];
  const dstDomain = chainIdToDomain[destinationChainId];
  if (srcDomain === undefined || dstDomain === undefined) {
    throw new Error(`Unsupported CCTP route ${sourceChainId} -> ${destinationChainId}`);
  }
  const threshold = finalityThresholdFor(transferType);
  const cacheKey = `${srcDomain}->${dstDomain}:${threshold}`;
  const cached = feeBpsCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < FEE_CACHE_TTL_MS) {
    return cached.bps;
  }

  const url = `${CIRCLE_API_BASE}/v2/burn/USDC/fees/${srcDomain}/${dstDomain}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch CCTP fee from ${url} (status ${response.status})`);
  }
  const json = (await response.json()) as { data?: CircleBurnFeeEntry[] } | CircleBurnFeeEntry[];
  const entries = Array.isArray(json) ? json : (json.data ?? []);

  const match =
    transferType === "fast"
      ? entries.find((e) => e.finalityThreshold <= 1000)
      : entries.find((e) => e.finalityThreshold >= 2000);
  if (!match) {
    throw new Error(`Circle did not return a fee for ${transferType} (route ${srcDomain}->${dstDomain})`);
  }

  feeBpsCache.set(cacheKey, { ts: Date.now(), bps: match.minimumFee });
  return match.minimumFee;
};

function depositCall(
  sourceChainId: number,
  amount: bigint,
  destinationChainId: number,
  destinationAddress: Address,
  maxFee: bigint,
  transferType: TransferType,
) {
  const tokenAddress = tokenAddresses[sourceChainId];
  const spender = tokenMessenger[sourceChainId];
  const destinationCaller = getDestinationCaller(destinationChainId);
  const minFinalityThreshold = finalityThresholdFor(transferType);
  return {
    to: spender,
    data: encodeFunctionData({
      abi: parseAbi([
        "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
      ]),
      functionName: "depositForBurn",
      args: [
        amount,
        chainIdToDomain[destinationChainId],
        pad(destinationAddress),
        tokenAddress,
        destinationCaller,
        maxFee,
        minFinalityThreshold,
      ],
    }),
  };
}

/** Pull USDC, transfer only the first-move portion's fee and burn the rest.
 * The approval can stand alone. The transfer and burn always revert together. */
export function settlerBurnCall(input: TokenAmount, output: TokenAmount, fee: bigint, maxFee: bigint): Call {
  const { chainId, amount } = input;
  const settler = PINNED_SETTLER[chainId];
  const usdc = tokenAddresses[chainId];
  const domain = chainIdToDomain[output.chainId];
  if (
    !settler ||
    !usdc ||
    !isAddressEqual(usdc, input.token) ||
    domain === undefined ||
    chainId === output.chainId ||
    fee <= 0n ||
    fee >= amount
  )
    throw new Error("Invalid Settler bridge");
  // Direct burns know their exact amount. Never include a pre-existing
  // Settler balance or leave part of this deposit behind as rounding dust.
  const deposit = amount - fee;
  const actions = [
    transferFromAction(settler, usdc, amount, BigInt(Math.floor(Date.now() / 1000) + 1800)),
    fixedCallAction(feeTransfer(usdc, fee)),
    fixedCallAction({
      to: usdc,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [tokenMessenger[chainId], deposit] }),
    }),
    fixedCallAction(depositCall(chainId, deposit, output.chainId, output.walletAddress, maxFee, "fast")),
  ];
  return {
    to: ALLOWANCE_HOLDER,
    data: allowanceHolderExecCalldata(
      settler,
      usdc,
      amount,
      executeCalldata(actions, {
        recipient: zeroAddress,
        buyToken: zeroAddress,
        minAmountOut: 0n,
      }),
    ),
  };
}

export async function executeSettlerBurn(
  input: TokenAmount,
  output: TokenAmount,
  fee: bigint,
  sendCalls: SendCallsFn,
  retryHints?: Parameters<SendCallsFn>[5],
): Promise<string> {
  const { chainId } = input;
  invalidateLiveSettler(chainId);
  if (!(await getLiveSettler(chainId))) throw new Error("The Settler for this bridge changed. Refresh the plan.");
  const maxFee = withMaxFeeBuffer(await getBridgeFee(input.amount - fee, chainId, output.chainId, "fast"));
  const call = settlerBurnCall(input, output, fee, maxFee);
  const approvals = await buildERC20ApprovalCalls(input, ALLOWANCE_HOLDER);
  const [hash] = await sendCalls(
    "burn",
    chainId,
    input.walletAddress,
    [...approvals, call],
    "atomic-steps",
    retryHints,
  );
  return hash;
}

const getApproveAndBurnUsdcCalls = async (
  sourceChainId: number,
  amount: bigint,
  destinationChainId: number,
  destinationAddress: Address,
  walletAddress: Address,
  transferType: TransferType,
) => {
  const tokenAddress = tokenAddresses[sourceChainId as keyof typeof tokenAddresses] as `0x${string}`;
  const spender = tokenMessenger[sourceChainId] as `0x${string}`;

  // Authorize up to Circle's quoted fee + 10% to absorb minor variance.
  const baseFee = await getBridgeFee(amount, sourceChainId, destinationChainId, transferType);
  const maxFee = withMaxFeeBuffer(baseFee);

  const approvalCalls = await buildERC20ApprovalCalls(
    {
      token: tokenAddress,
      amount,
      chainId: sourceChainId,
      walletAddress,
      symbol: "USDC",
      decimals: 6,
    },
    spender,
  );

  const burnCall = depositCall(sourceChainId, amount, destinationChainId, destinationAddress, maxFee, transferType);

  return [...approvalCalls, burnCall];
};

const retrieveAttestation = async (
  transactionHash: string,
  sourceChainId: number,
  timeoutMs: number = ATTESTATION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Attestation[]> => {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const url = `${CIRCLE_API_BASE}/v2/messages/${chainIdToDomain[sourceChainId]}?transactionHash=${transactionHash}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    try {
      const response = await fetch(url, { signal });

      if (response.status === 404) {
        await abortableSleep(ATTESTATION_POLL_INTERVAL_MS, signal);
        continue;
      }

      if (!response.ok) {
        throw new Error(`API returned status ${response.status}`);
      }

      const responseData = (await response.json()) as { messages: Attestation[] };
      if (responseData?.messages?.length === 1 && responseData.messages[0].status === "complete") {
        console.log("Attestation retrieved!", url);
        return responseData.messages;
      }

      console.log("Waiting for attestation...");
      await abortableSleep(ATTESTATION_POLL_INTERVAL_MS, signal);
    } catch (error) {
      // Surface user-cancellation as-is so the manual-claim dialog (and any
      // other caller wiring an AbortController to a Cancel UI) can suppress
      // the error instead of showing a generic "Attestation retrieval failed".
      if (isAbortError(error)) throw error;
      console.log(`Attestation error: ${error instanceof Error ? error.message : "Unknown error"}`);
      throw new Error("Attestation retrieval failed");
    }
  }

  throw new AttestationTimeoutError(transactionHash, sourceChainId);
};

export const getMintUsdcCalls = async (destinationChainId: number, attestations: Attestation[]) => {
  if (!chains[destinationChainId as keyof typeof chains]) {
    throw new Error(`Chain ${destinationChainId} not supported`);
  }

  const contractConfig = {
    address: messageTransmitter[destinationChainId] as `0x${string}`,
    abi: parseAbi([
      "function usedNonces(bytes32) public view returns (uint256)",
      "function receiveMessage(bytes memory message, bytes memory attestation) external",
    ]),
  };

  const publicClient = getPublicClient(destinationChainId);

  const usedNonces = await publicClient.multicall({
    contracts: attestations.map((a) => ({
      ...contractConfig,
      functionName: "usedNonces",
      args: [a.decodedMessage.nonce],
    })),
  });

  const calls: Call[] = attestations
    .map((attestation, index) => ({ attestation, isUsed: usedNonces[index].result }))
    .filter(({ isUsed }) => !isUsed) // keep only UNUSED nonces
    .map(({ attestation }) => ({
      to: contractConfig.address,
      data: encodeFunctionData({
        ...contractConfig,
        functionName: "receiveMessage",
        args: [attestation.message, attestation.attestation],
      }),
    }));

  return calls;
};

/**
 * Executes the CCTP burn step.
 * @param tokenIn - The token to burn.
 * @param tokenOut - The token to mint.
 * @param sendCalls - The function to send calls.
 * @param transferType - Speed/cost tradeoff: "fast" (default) or "standard".
 * @returns The transaction hash and the chain ID.
 */
export const executeCCTPBurn = async (
  tokenIn: TokenAmount,
  tokenOut: TokenAmount,
  sendCalls: SendCallsFn,
  transferType: TransferType = "fast",
  retryHints?: Parameters<SendCallsFn>[5],
): Promise<[string, number]> => {
  if (tokenIn.chainId === tokenOut.chainId) {
    throw new Error("Token is already on the destination chain");
  }

  const { chainId: sourceChainId, amount, walletAddress: from } = tokenIn;
  const { chainId: destinationChainId, walletAddress: destinationAddress } = tokenOut;

  const [burnTx] = await sendCalls(
    "burn",
    sourceChainId,
    from,
    await getApproveAndBurnUsdcCalls(sourceChainId, amount, destinationChainId, destinationAddress, from, transferType),
    "atomic-steps",
    retryHints,
  );

  return [burnTx, sourceChainId];
};

/**
 * Retrieves the attestations for the given transaction hashes and source chain IDs.
 * @param transactionHashesAndChainIds - List of transaction hashes and source chain IDs from `executeCCTPBurn()`.
 * @param signal - Optional AbortSignal; aborting interrupts both in-flight
 *   fetches and the inter-poll waits, so callers (e.g. the manual claim
 *   dialog's Cancel button) can stop the poll immediately.
 * @param onProgress - Optional `(received, total)` callback fired with
 *   `(0, total)` before polling and `(i + 1, total)` as each source-chain
 *   attestation resolves. Display-only; the count is monotonic because
 *   attestations are awaited in order.
 * @returns The attestations.
 */
export const retrieveAttestations = async (
  transactionHashesAndChainIds: [string, number][],
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
) => {
  const total = transactionHashesAndChainIds.length;
  onProgress?.(0, total);
  const attestations: Attestation[] = [];
  for (let i = 0; i < transactionHashesAndChainIds.length; i++) {
    const [tx, chain] = transactionHashesAndChainIds[i];
    const attestation = await retrieveAttestation(tx, chain, undefined, signal);
    attestations.push(...attestation);
    onProgress?.(i + 1, total);
  }
  return attestations;
};

/**
 * Executes the CCTP mint step.
 * @param attestations - List of attestations retrieved from `retrieveAttestations()`.
 * @param tokenOut - The token to mint.
 * @param sendCalls - The function to send calls.
 * @param sender - Wallet that submits the mint transaction. Defaults to the
 *   recipient wallet; pass the owner EOA when the recipient is a Gnosis Safe —
 *   `receiveMessage` is permissionless (destinationCaller is pinned to
 *   Multicall3, funds go to `mintRecipient` regardless of the outer sender),
 *   so routing the claim through an N-of-M signature round would be pure
 *   ceremony.
 * @returns The transaction hash and the logs.
 */
export const executeCCTPMint = async (
  attestations: Attestation[],
  tokenOut: TokenAmount,
  sendCalls: SendCallsFn,
  retryHints?: Parameters<SendCallsFn>[5],
  sender?: Address,
): Promise<[string, { address: Address; data: Hex; topics: Hex[] }[][]]> => {
  if (attestations.length === 0) {
    throw new Error("No attestations");
  }

  const { chainId, walletAddress } = tokenOut;
  const calls = await getMintUsdcCalls(chainId, attestations);

  if (calls.length === 0) {
    console.warn(`CCTP mint skipped: all ${attestations.length} nonce(s) already used on chain ${chainId}`);
    return ["", []];
  }

  const from = sender ?? walletAddress;
  const [mintTx, mintLogs] = await sendCalls("mint", chainId, from, calls, "atomic-multicall", retryHints);
  return [mintTx, mintLogs];
};

/**
 * Returns the CCTP bridge fee for the given amount and route, in token units.
 *
 * Hits Circle's fee endpoint (`/v2/burn/USDC/fees/{src}/{dst}`) and applies the
 * returned basis-points rate to `amount`. Cached for 60s per route+threshold.
 *
 * @param amount - Amount to bridge (USDC, 6 decimals).
 * @param sourceChainId - Source chain (must be in `chainIdToDomain`).
 * @param destinationChainId - Destination chain.
 * @param transferType - "fast" (default) or "standard".
 * @returns Bridge fee in USDC base units.
 */
export async function getBridgeFee(
  amount: bigint,
  sourceChainId: number,
  destinationChainId: number,
  transferType: TransferType = "fast",
): Promise<bigint> {
  if (sourceChainId === destinationChainId) return 0n;
  const bps = await fetchBurnFeeBps(sourceChainId, destinationChainId, transferType);
  if (!Number.isFinite(bps) || bps < 0) {
    throw new Error(`Circle returned a non-finite or negative bps: ${bps}`);
  }
  const scaledBps = BigInt(Math.round(bps * Number(BPS_SCALE)));
  return (amount * scaledBps) / (BPS_DENOM * BPS_SCALE);
}
