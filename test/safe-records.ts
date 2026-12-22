import type { Address, Hex } from "viem";
import type { SafeServiceTx } from "~/lib/api/safe-transaction-service";
import { getErrorMessage } from "~/lib/errors";
import { priceKey } from "~/lib/run-record";
import { approvedHashSignature } from "~/lib/safe";
import {
  type ConsolidationState,
  ERROR_CODES,
  type ErrorCode,
  type SafeProposalRecord,
  type TransactionStep,
} from "~/lib/types";
import { makeState, makeStep, makeToken } from "./test-helpers";

// Runs of a Safe with three owners, two of whom must sign, with the tokens and addresses of the design.

export const YOU = "0x7A3f51C9b2E84d06F19a8bC35De27640fA91C8E2" as Address;
export const ANA = "0x1d94Be07A5c36F82e0D7415aB9f63C28E5074Ba6" as Address;
export const BEN = "0x5C2e08b7F41a96D3c0aE72b85d1F9346E0bC9d13" as Address;
export const NEW_OWNER = "0x8F10a2B3c4D5e6F708192a3B4c5D6e7F8091a2b3" as Address;
export const SAFE = "0x4dE1A7b20C95f38E6bD04a7713cF29E85b60A91C" as Address;
export const RECIPIENT = "0x9E21c4D7a03B58fE6612dA97C0b3F845e1A6b7D4" as Address;
export const QUEUE = `https://app.safe.global/transactions/queue?safe=base:${SAFE}`;

const OP = 10;
export const BASE = 8453;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const USDC_OP = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
const USDT_BASE = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" as Address;
const DAI_BASE = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" as Address;

export const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const usdc = (amount: number, over = {}) =>
  makeToken(USDC_BASE, BigInt(Math.round(amount * 1e6)), BASE, { walletAddress: SAFE, ...over });
const usdcOp = (amount: number) => makeToken(USDC_OP, BigInt(amount * 1e6), OP, { walletAddress: SAFE });
const usdt = (amount: number) =>
  makeToken(USDT_BASE, BigInt(amount * 1e6), BASE, { walletAddress: SAFE, symbol: "USDT" });
const dai = (amount: number) =>
  makeToken(DAI_BASE, BigInt(amount) * 10n ** 18n, BASE, { walletAddress: SAFE, symbol: "DAI", decimals: 18 });
const gas = { gasUnits: 1n, maxFeePerGas: 1n, gasCostWei: 8_000_000_000_000n, nativeSymbol: "ETH" };
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;

const PRICES = {
  [priceKey({ chainId: BASE, token: USDC_BASE })]: 1,
  [priceKey({ chainId: BASE, token: USDT_BASE })]: 1,
  [priceKey({ chainId: BASE, token: DAI_BASE })]: 1,
  [priceKey({ chainId: OP, token: USDC_OP })]: 1,
  [priceKey({ chainId: BASE, token: NATIVE })]: 3000,
  [priceKey({ chainId: OP, token: NATIVE })]: 3000,
};

/** The mark of a step that the Safe does. */
export const bySafe = (batchId: string, threshold = 2): TransactionStep["execution"] => ({
  via: "safe",
  safeAddress: SAFE,
  ownerAddress: YOU,
  threshold,
  safeVersion: "1.4.1",
  batchId,
});

const deployment = (chainId: number, threshold: number) => ({
  chainId,
  owners: [YOU, ANA, BEN],
  threshold,
  nonce: 7,
  version: "1.4.1",
  controlled: true,
});
const accountsOf = (threshold: number): ConsolidationState["accounts"] => ({
  [SAFE.toLowerCase()]: {
    kind: "safe",
    address: SAFE,
    ownerAddress: YOU,
    deployments: { [OP]: deployment(OP, threshold), [BASE]: deployment(BASE, threshold) },
    fetchedAt: 1,
  },
});

export const failedWith = (code: ErrorCode): Partial<TransactionStep> => {
  const [title, message] = getErrorMessage(code);
  return { status: "failed", error: { code, title, message, recoverable: true, timestamp: 1 } };
};

/** The saved request of the swaps: number 7, signed by you. */
export const request = (over: Partial<SafeProposalRecord> = {}): SafeProposalRecord => ({
  chainId: BASE,
  safeAddress: SAFE,
  stepIds: ["usdt", "dai"],
  safeTxHash: hash(70),
  safeNonce: 7,
  posted: true,
  tx: { to: SAFE, value: "0", data: "0x", operation: 0 },
  threshold: 2,
  confirmations: [{ owner: YOU, signature: "0x5170" }],
  executor: YOU,
  proposedAt: 1,
  status: "proposed",
  ...over,
});
/** Made when one signature was enough, so nobody else has it. */
export const neverPosted = (): Partial<SafeProposalRecord> => ({
  posted: false,
  threshold: 1,
  confirmations: [{ owner: YOU, signature: approvedHashSignature(YOU) }],
});

/** Two swaps that share a signature, and a bridge from OP Mainnet that needs one of its own. */
export function safeRun(over: Partial<ConsolidationState> = {}, threshold = 2): ConsolidationState {
  return makeState({
    id: "run-1",
    kind: "consolidation",
    status: "ready",
    currentStepIndex: 0,
    sourceTokens: [usdt(900), dai(300), usdcOp(400)],
    destinationToken: usdc(0),
    destinationIsOwn: true,
    accounts: accountsOf(threshold),
    prices: PRICES,
    plan: [
      makeStep({
        id: "usdt",
        status: "pending",
        inputTokens: [usdt(900)],
        outputToken: usdc(899, { provenance: "usdt" }),
        execution: bySafe("swaps", threshold),
        estimatedGas: gas,
      }),
      makeStep({
        id: "dai",
        status: "pending",
        inputTokens: [dai(300)],
        outputToken: usdc(299, { provenance: "dai" }),
        execution: bySafe("swaps", threshold),
        estimatedGas: gas,
      }),
      makeStep({
        id: "bridge",
        type: "bridge",
        status: "pending",
        inputTokens: [usdcOp(400)],
        outputToken: usdc(400, { provenance: "bridge" }),
        execution: bySafe("bridge", threshold),
        estimatedGas: gas,
      }),
      makeStep({
        id: "claim",
        type: "claim",
        status: "pending",
        chainId: BASE,
        inputTokens: [usdc(400, { provenance: "bridge" })],
        outputToken: usdc(400),
        estimatedGas: gas,
      }),
    ],
    ...over,
  });
}

/** The run after the first request was posted: paused, until the others have signed the swaps. */
export function waitingRun(
  record: Partial<SafeProposalRecord> = {},
  code: ErrorCode = ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT,
  over: Partial<ConsolidationState> = {},
): ConsolidationState {
  const state = safeRun();
  return safeRun({
    status: "paused",
    plan: state.plan.map((step) =>
      step.execution?.batchId === "swaps" ? ({ ...step, ...failedWith(code) } as TransactionStep) : step,
    ),
    metadata: { safe: { proposals: { swaps: request(record) } } },
    ...over,
  });
}

/** A payment of 4,000 USDC from the Safe, which has 4,008. */
export function safePayment(
  record: Partial<SafeProposalRecord> | null = {},
  code: ErrorCode | null = ERROR_CODES.SAFE_CONFIRMATION_TIMEOUT,
  threshold = 2,
): ConsolidationState {
  return makeState({
    id: "run-1",
    kind: "payment",
    status: code ? "paused" : "ready",
    currentStepIndex: 0,
    sourceTokens: [usdc(4008)],
    destinationToken: usdc(0),
    destinationIsOwn: true,
    payment: { recipient: RECIPIENT, amount: 4_000_000_000n, recipientIsOwn: false },
    accounts: accountsOf(threshold),
    prices: PRICES,
    plan: [
      makeStep({
        id: "pay",
        type: "transfer",
        status: "pending",
        inputTokens: [usdc(4008)],
        outputToken: usdc(4000, { walletAddress: RECIPIENT, provenance: "pay" }),
        exactAmount: 4_000_000_000n,
        execution: bySafe("pay", threshold),
        estimatedGas: gas,
        ...(code ? failedWith(code) : {}),
      }),
    ],
    ...(record ? { metadata: { safe: { proposals: { pay: request({ stepIds: ["pay"], ...record }) } } } } : {}),
  });
}

/** What the chain says of the Safe. */
export const onChain = (over: { owners?: Address[]; threshold?: number; nonce?: number } = {}) => ({
  address: SAFE,
  owners: [YOU, ANA, BEN],
  threshold: 2,
  nonce: 7,
  version: "1.4.1",
  ...over,
});

/** What the service says of a request, signed by these owners. */
export const inService = (signed: Address[], over: Partial<SafeServiceTx> = {}): SafeServiceTx => ({
  safeTxHash: hash(70),
  nonce: 7,
  to: SAFE,
  value: "0",
  data: "0x",
  operation: 0,
  isExecuted: false,
  isSuccessful: null,
  transactionHash: null,
  confirmations: signed.map((owner) => ({ owner, signature: "0x5170", signatureType: "EOA" })),
  confirmationsRequired: 2,
  ...over,
});
