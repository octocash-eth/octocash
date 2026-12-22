import { useId, useState } from "react";
import { type Address, zeroAddress } from "viem";
import { RunPaused, RunProgress } from "~/components/run/run-progress";
import { RunResult } from "~/components/run/run-result";
import { RunReview } from "~/components/run/run-review";
import { SiteHeader } from "~/components/site";
import { SolidArrow } from "~/components/ui/solid-arrow";
import { priceKey } from "~/lib/run-record";
import type { ConsolidationState, StepAnswer, TokenAmount, TransactionStep } from "~/lib/types";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    noIndex: true,
  });
}

// Mock data based on test cases
const USDC_ETHEREUM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const USDC_POLYGON = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as Address;
const USDC_OPTIMISM = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
const WBTC_ADDRESS = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" as Address;
const WETH_POLYGON = "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619" as Address;
const USDT_OPTIMISM = "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58" as Address;
const DAI_POLYGON = "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063" as Address;
const WALLET = "0x1234567890123456789012345678901234567890" as Address;

// Scenario 1: Happy Path - Multi-Chain Consolidation
const happyPathState: ConsolidationState = {
  id: "happy-path",
  plan: [
    {
      id: "step-1",
      type: "swap",
      status: "success",
      chainId: 137, // Polygon
      inputTokens: [
        {
          token: WETH_POLYGON,
          amount: 200000000000000000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "WETH",
          decimals: 18,
        },
      ],
      outputToken: {
        token: USDC_POLYGON,
        amount: 800000000n, // 800 USDC
        chainId: 137,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-2",
      type: "bridge",
      status: "success",
      chainId: 10, // Optimism
      inputTokens: [
        {
          token: USDC_OPTIMISM,
          amount: 1000000n,
          chainId: 10,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 1000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-3",
      type: "bridge",
      status: "success",
      chainId: 137, // Polygon
      inputTokens: [
        {
          token: USDC_POLYGON,
          amount: 800000000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 800000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-4",
      type: "attestation",
      status: "success",
      chainId: 1, // Ethereum
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 1000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
        {
          token: USDC_ETHEREUM,
          amount: 800000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 0n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-5",
      type: "claim",
      status: "success",
      chainId: 1, // Ethereum
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 1000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
        {
          token: USDC_ETHEREUM,
          amount: 800000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 801000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-6",
      type: "swap",
      status: "success",
      chainId: 1, // Ethereum
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 801000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: WBTC_ADDRESS,
        amount: 8000000n, // 0.08 WBTC
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  ] as TransactionStep[],
  currentStepIndex: 6,
  status: "completed",
  results: {
    "step-1": {
      stepId: "step-1",
      status: "success",
      chainId: 137,
      transactionHash: "0xabc123",
      actualOutput: {
        token: USDC_POLYGON,
        amount: 800000000n,
        chainId: 137,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    "step-2": {
      stepId: "step-2",
      status: "success",
      chainId: 10,
      transactionHash: "0xdef456",
    },
    "step-3": {
      stepId: "step-3",
      status: "success",
      chainId: 137,
      transactionHash: "0xghi789",
    },
    "step-4": {
      stepId: "step-4",
      status: "success",
      chainId: 1,
    },
    "step-5": {
      stepId: "step-5",
      status: "success",
      chainId: 1,
      transactionHash: "0xjkl012",
      actualOutput: {
        token: USDC_ETHEREUM,
        amount: 801000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    "step-6": {
      stepId: "step-6",
      status: "success",
      chainId: 1,
      transactionHash: "0xmno345",
      actualOutput: {
        token: WBTC_ADDRESS,
        amount: 8000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  },
  sourceTokens: [],
  destinationToken: {
    token: WBTC_ADDRESS,
    chainId: 1,
    walletAddress: WALLET,
    symbol: "WBTC",
    decimals: 8,
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

// Scenario 2: Partial Dependency Adaptation - One swap fails
const partialAdaptationState: ConsolidationState = {
  id: "partial-adaptation",
  plan: [
    {
      id: "step-1",
      type: "swap",
      status: "success",
      chainId: 10, // Optimism
      inputTokens: [
        {
          token: USDT_OPTIMISM,
          amount: 1000000n,
          chainId: 10,
          walletAddress: WALLET,
          symbol: "USDT",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_OPTIMISM,
        amount: 500000n,
        chainId: 10,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-2",
      type: "swap",
      status: "failed",
      chainId: 137, // Polygon
      inputTokens: [
        {
          token: DAI_POLYGON,
          amount: 1000000000000000000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "DAI",
          decimals: 18,
        },
      ],
      outputToken: {
        token: USDC_POLYGON,
        amount: 500000n,
        chainId: 137,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
      error: {
        code: "SLIPPAGE_EXCEEDED",
        message: "Price changed too much during execution",
        recoverable: true,
        timestamp: Date.now(),
      },
    },
    {
      id: "step-3",
      type: "bridge",
      status: "success",
      chainId: 10,
      inputTokens: [
        {
          token: USDC_OPTIMISM,
          amount: 500000n,
          chainId: 10,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 500000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-4",
      type: "bridge",
      status: "skipped",
      chainId: 137,
      inputTokens: [
        {
          token: USDC_POLYGON,
          amount: 500000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 500000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-5",
      type: "attestation",
      status: "success",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 500000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 0n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-6",
      type: "claim",
      status: "success",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 500000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 500000n, // Only from successful bridge
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-7",
      type: "swap",
      status: "success",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 500000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: WBTC_ADDRESS,
        amount: 4000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  ] as TransactionStep[],
  currentStepIndex: 7,
  status: "partial",
  results: {
    "step-1": {
      stepId: "step-1",
      status: "success",
      chainId: 10,
      transactionHash: "0x111",
    },
    "step-2": {
      stepId: "step-2",
      status: "failed",
      chainId: 137,
      error: {
        code: "SLIPPAGE_EXCEEDED",
        title: "Price changed too much",
        message: "Retry for new quote.",
        recoverable: true,
        timestamp: Date.now(),
      },
    },
    "step-3": {
      stepId: "step-3",
      status: "success",
      chainId: 10,
      transactionHash: "0x222",
    },
    "step-4": {
      stepId: "step-4",
      status: "skipped",
      chainId: 137,
      skipReason: "Depends on failed step: step-2",
    },
    "step-5": {
      stepId: "step-5",
      status: "success",
      chainId: 1,
    },
    "step-6": {
      stepId: "step-6",
      status: "success",
      chainId: 1,
      transactionHash: "0x333",
      actualOutput: {
        token: USDC_ETHEREUM,
        amount: 500000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    "step-7": {
      stepId: "step-7",
      status: "success",
      chainId: 1,
      transactionHash: "0x444",
    },
  },
  sourceTokens: [],
  destinationToken: {
    token: WBTC_ADDRESS,
    chainId: 1,
    walletAddress: WALLET,
    symbol: "WBTC",
    decimals: 18,
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

// Scenario 3: Paused State - Mid-execution failure
const pausedState: ConsolidationState = {
  id: "paused-recovery",
  plan: [
    {
      id: "step-1",
      type: "bridge",
      status: "success",
      chainId: 10,
      inputTokens: [
        {
          token: USDC_OPTIMISM,
          amount: 1000000n,
          chainId: 10,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 1000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-2",
      type: "attestation",
      status: "failed",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 1000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 0n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
      error: {
        code: "ATTESTATION_TIMEOUT",
        message: "Attestation not available within timeout period",
        recoverable: true,
        timestamp: Date.now(),
      },
    },
    {
      id: "step-3",
      type: "claim",
      status: "pending",
      chainId: 1,
      inputTokens: [],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 1000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-4",
      type: "swap",
      status: "pending",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 1000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: WBTC_ADDRESS,
        amount: 8000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  ] as TransactionStep[],
  currentStepIndex: 1,
  status: "paused",
  results: {
    "step-1": {
      stepId: "step-1",
      status: "success",
      chainId: 10,
      transactionHash: "0xaaa",
    },
    "step-2": {
      stepId: "step-2",
      status: "failed",
      chainId: 1,
      error: {
        code: "ATTESTATION_TIMEOUT",
        title: "Bridge attestation not received within 1 minute",
        message: "The money may be stuck in CCTPv2, use Resume from History to continue the transaction.",
        recoverable: true,
        timestamp: Date.now(),
      },
    },
  },
  sourceTokens: [],
  destinationToken: {
    token: WBTC_ADDRESS,
    chainId: 1,
    walletAddress: WALLET,
    symbol: "WBTC",
    decimals: 18,
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

// Scenario 4: Simple Same-Chain Swap
const simpleSwapState: ConsolidationState = {
  id: "simple-swap",
  plan: [
    {
      id: "step-1",
      type: "swap",
      status: "success",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 1000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: WBTC_ADDRESS,
        amount: 8000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  ] as TransactionStep[],
  currentStepIndex: 1,
  status: "completed",
  results: {
    "step-1": {
      stepId: "step-1",
      status: "success",
      chainId: 1,
      transactionHash: "0xsimple123",
      actualOutput: {
        token: WBTC_ADDRESS,
        amount: 8000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "WBTC",
        decimals: 8,
      },
    },
  },
  sourceTokens: [],
  destinationToken: {
    token: WBTC_ADDRESS,
    chainId: 1,
    walletAddress: WALLET,
    symbol: "WBTC",
    decimals: 18,
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

// Scenario 5: Executing State
const executingState: ConsolidationState = {
  id: "executing",
  plan: [
    {
      id: "step-1",
      type: "swap",
      status: "success",
      chainId: 137,
      inputTokens: [
        {
          token: WETH_POLYGON,
          amount: 100000000000000000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "WETH",
          decimals: 18,
        },
      ],
      outputToken: {
        token: USDC_POLYGON,
        amount: 400000000n,
        chainId: 137,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-2",
      type: "bridge",
      status: "executing",
      chainId: 137,
      inputTokens: [
        {
          token: USDC_POLYGON,
          amount: 400000000n,
          chainId: 137,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 400000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-3",
      type: "attestation",
      status: "pending",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 400000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 0n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      id: "step-4",
      type: "claim",
      status: "pending",
      chainId: 1,
      inputTokens: [
        {
          token: USDC_ETHEREUM,
          amount: 400000000n,
          chainId: 1,
          walletAddress: WALLET,
          symbol: "USDC",
          decimals: 6,
        },
      ],
      outputToken: {
        token: USDC_ETHEREUM,
        amount: 400000000n,
        chainId: 1,
        walletAddress: WALLET,
        symbol: "USDC",
        decimals: 6,
      },
    },
  ] as TransactionStep[],
  currentStepIndex: 1,
  status: "executing",
  results: {
    "step-1": {
      stepId: "step-1",
      status: "success",
      chainId: 137,
      transactionHash: "0xexec1",
    },
  },
  sourceTokens: [],
  destinationToken: {
    token: USDC_ETHEREUM,
    chainId: 1,
    walletAddress: WALLET,
    symbol: "USDC",
    decimals: 6,
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const mockScenarios = [
  {
    id: "happy-path",
    title: "Happy Path - Multi-Chain Consolidation",
    description: (
      <>
        All steps succeed. 0.2 ETH (Polygon) + 1 USDC (Optimism) <SolidArrow label="to" /> WBTC (Ethereum)
      </>
    ),
    state: happyPathState,
  },
  {
    id: "partial-adaptation",
    title: "Partial Dependency Adaptation",
    description: "One swap fails, but attestation/claim adapt to continue with available tokens",
    state: partialAdaptationState,
  },
  {
    id: "paused-recovery",
    title: "Paused State - Attestation Timeout",
    description: "Attestation times out, execution paused. Shows retry/continue options",
    state: pausedState,
  },
  {
    id: "simple-swap",
    title: "Simple Same-Chain Swap",
    description: (
      <>
        Single swap on Ethereum: USDC <SolidArrow label="to" /> WBTC
      </>
    ),
    state: simpleSwapState,
  },
  {
    id: "executing",
    title: "Executing State",
    description: "Active execution with one step in progress",
    state: executingState,
  },
];

const nothing = () => {};

const OTHER_WALLET = "0x7A3f00000000000000000000000000000000C8E2" as Address;
const sold: TokenAmount[] = [
  { token: WETH_POLYGON, amount: 842100000000000000n, symbol: "WETH", decimals: 18 },
  { token: USDT_OPTIMISM, amount: 310500000n, symbol: "USDT", decimals: 6, chainId: 10 },
  { token: zeroAddress, amount: 120000000000000000000n, symbol: "POL", decimals: 18 },
  { token: USDC_POLYGON, amount: 88000000n, symbol: "USDC", decimals: 6 },
  { token: WBTC_ADDRESS, amount: 120000n, symbol: "WBTC", decimals: 8, chainId: 1 },
  { token: USDC_OPTIMISM, amount: 41250000n, symbol: "USDC", decimals: 6, chainId: 10 },
  { token: USDC_ETHEREUM, amount: 12000000n, symbol: "USDC", decimals: 6, chainId: 1 },
  // Not worth moving.
  { token: USDT_OPTIMISM, amount: 400000n, symbol: "USDT", decimals: 6, chainId: 10, walletAddress: OTHER_WALLET },
].map((token) => ({ chainId: 137, walletAddress: WALLET, ...token }));
const usdc = (chainId: number, token: Address, dollars: number, walletAddress = WALLET): TokenAmount => ({
  token,
  chainId,
  walletAddress,
  symbol: "USDC",
  decimals: 6,
  amount: BigInt(dollars * 1e6),
});
type Inputs = TransactionStep["inputTokens"];
const pending = (step: Omit<TransactionStep, "status">): TransactionStep => ({ status: "pending", ...step });
const from = (chainId: number) =>
  sold
    .filter((token) => token.chainId === chainId && token.walletAddress === WALLET)
    // Two are kept for the network fees.
    .map((token) => (token.symbol === "POL" ? { ...token, amount: token.amount - 2n * 10n ** 18n } : token)) as Inputs;
const reviewState: ConsolidationState = {
  id: "review",
  status: "ready",
  plan: [
    pending({
      id: "a",
      type: "swap",
      chainId: 137,
      inputTokens: from(137),
      outputToken: usdc(137, USDC_POLYGON, 2712),
    }),
    pending({
      id: "b",
      type: "bridge",
      chainId: 137,
      inputTokens: [{ ...usdc(137, USDC_POLYGON, 2712), provenance: "a" }],
      outputToken: usdc(1, USDC_ETHEREUM, 2712),
    }),
    pending({ id: "c", type: "swap", chainId: 10, inputTokens: from(10), outputToken: usdc(10, USDC_OPTIMISM, 351) }),
    pending({
      id: "d",
      type: "bridge",
      chainId: 10,
      inputTokens: [{ ...usdc(10, USDC_OPTIMISM, 351), provenance: "c" }],
      outputToken: usdc(1, USDC_ETHEREUM, 351),
    }),
    pending({
      id: "claim",
      type: "claim",
      chainId: 1,
      inputTokens: [
        { ...usdc(1, USDC_ETHEREUM, 2712), provenance: "b" },
        { ...usdc(1, USDC_ETHEREUM, 351), provenance: "d" },
      ],
      outputToken: usdc(1, USDC_ETHEREUM, 3063),
    }),
    pending({ id: "e", type: "swap", chainId: 1, inputTokens: from(1), outputToken: usdc(1, USDC_ETHEREUM, 119) }),
  ],
  currentStepIndex: 0,
  sourceTokens: sold,
  destinationToken: usdc(1, USDC_ETHEREUM, 0),
  results: {},
  prices: Object.fromEntries(
    [...sold, usdc(1, USDC_ETHEREUM, 0)].map((token) => [
      priceKey(token),
      { WETH: 3000, WBTC: 90000 }[token.symbol ?? ""] ?? 1,
    ]),
  ),
  createdAt: Date.now(),
  updatedAt: Date.now(),
};
const paymentState: ConsolidationState = {
  ...reviewState,
  id: "review-payment",
  payment: { amount: 3000000000n, recipient: OTHER_WALLET, recipientIsOwn: false },
  plan: [
    ...reviewState.plan,
    pending({
      id: "pay",
      type: "transfer",
      chainId: 1,
      exactAmount: 3000000000n,
      inputTokens: [
        { ...usdc(1, USDC_ETHEREUM, 3063), provenance: "claim" },
        { ...usdc(1, USDC_ETHEREUM, 119), provenance: "e" },
      ],
      outputToken: usdc(1, USDC_ETHEREUM, 3000, OTHER_WALLET),
    }),
  ],
};
/** A skipped step that may have been sent, with each thing that the chain can say about it. */
const LOOKS: StepAnswer[] = [
  { kind: "sent", hash: `0x${"ab".repeat(32)}`, isFinal: true },
  { kind: "not-sent" },
  { kind: "checking" },
  { kind: "waiting" },
  { kind: "part", moved: [{ token: USDC_ETHEREUM, amount: 60_000000n }] },
];
const lookedUpState: ConsolidationState = {
  ...reviewState,
  id: "looked-up",
  status: "partial",
  answers: Object.fromEntries(LOOKS.map((answer) => [answer.kind, answer])),
  plan: LOOKS.map((answer, index) => ({
    ...pending({
      id: answer.kind,
      type: "swap",
      chainId: 1,
      inputTokens: [{ ...sold[index], chainId: 1 }],
      outputToken: usdc(1, USDC_ETHEREUM, 100 * (index + 1)),
    }),
    status: "skipped" as const,
    error: { code: "TIMEOUT", title: "Transaction took too long", message: "" } as TransactionStep["error"],
  })),
};
/** Tokens of which only a part was, or will be, moved. */
const partsPlan = [
  pending({
    id: "stays",
    type: "swap",
    chainId: 1,
    inputTokens: [{ ...sold[1], chainId: 1, amount: (sold[1].amount * 2n) / 3n }],
    outputToken: usdc(1, USDC_ETHEREUM, 207),
  }),
  pending({
    id: "part",
    type: "swap",
    chainId: 1,
    inputTokens: [{ ...sold[0], chainId: 1 }],
    outputToken: usdc(1, USDC_ETHEREUM, 900),
  }),
];
const partsReview: ConsolidationState = {
  ...reviewState,
  id: "parts-review",
  plan: partsPlan,
  sourceTokens: [
    { ...sold[1], chainId: 1 },
    { ...sold[0], chainId: 1 },
  ],
};
const partsDone: ConsolidationState = {
  ...partsReview,
  id: "parts-done",
  status: "partial",
  answers: { part: { kind: "part", moved: [{ token: sold[0].token, amount: sold[0].amount / 2n }] } },
  plan: [
    { ...partsPlan[0], status: "success" },
    {
      ...partsPlan[1],
      status: "skipped",
      error: { code: "TIMEOUT", title: "", message: "" } as TransactionStep["error"],
    },
  ],
};
mockScenarios.push(
  { id: "parts-review", title: "Review of parts", description: "A part stays", state: partsReview },
  {
    id: "parts-done",
    title: "Parts, after the run",
    description: "A part stayed, a part isn't sent",
    state: partsDone,
  },
  { id: "looked-up", title: "Skipped steps, looked up", description: "One for each answer", state: lookedUpState },
  { id: "review", title: "Review", description: "Eight tokens, before the start", state: reviewState },
  { id: "review-payment", title: "Review of a payment", description: "To someone else", state: paymentState },
);

/** The part of the run page that shows this state. Its buttons do nothing. */
function MockRun({ state: mock }: { state: ConsolidationState }) {
  const state: ConsolidationState = {
    ...mock,
    // The scenarios only have a plan; what enters it from outside is what was selected.
    sourceTokens:
      mock.status === "ready" || mock.id === partsDone.id
        ? mock.sourceTokens
        : mock.plan.flatMap((step) => step.inputTokens).filter((input) => input.provenance === undefined),
    destinationIsOwn: true,
  };
  switch (state.status) {
    case "completed":
    case "partial":
      return <RunResult state={state} />;
    case "executing":
      return <RunProgress state={state} />;
    case "paused":
      return (
        <RunPaused
          state={state}
          missingSigners={[]}
          canSkip
          startError={null}
          isStarting={false}
          isConnecting={false}
          otherRun={null}
          onResume={nothing}
          onRetry={nothing}
          onSkip={nothing}
        />
      );
    default:
      return (
        <RunReview
          view={{
            phase: "review",
            planningPhase: null,
            planError: "",
            planWarnings: [],
            attemptCount: 0,
            missingSigners: [],
            startError: null,
            isStarting: false,
          }}
          state={state}
          otherRun={null}
          onStart={nothing}
          onReplan={nothing}
        />
      );
  }
}

export default function MockPage() {
  const [selectedScenario, setSelectedScenario] = useState(mockScenarios[0].id);
  const scenarioSelectorId = useId();

  const currentScenario = mockScenarios.find((s) => s.id === selectedScenario) ?? mockScenarios[0];

  return (
    <div className="min-h-screen bg-gray-50">
      <SiteHeader />
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-gray-900 mb-2">Transaction Plan Mock Views</h1>
          <p className="text-gray-600">Explore different transaction plan scenarios from test cases</p>
        </div>

        {/* Scenario Selector */}
        <div className="mb-8">
          <label htmlFor={scenarioSelectorId} className="block text-sm font-medium text-gray-700 mb-2">
            Select Scenario
          </label>
          <select
            id={scenarioSelectorId}
            value={selectedScenario}
            onChange={(e) => setSelectedScenario(e.target.value)}
            className="block w-full max-w-2xl px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
          >
            {mockScenarios.map((scenario) => (
              <option key={scenario.id} value={scenario.id}>
                {scenario.title}
              </option>
            ))}
          </select>
          <p className="mt-2 text-sm text-gray-600">{currentScenario.description}</p>
        </div>

        {/* Transaction Plan View */}
        <MockRun state={currentScenario.state} />

        {/* Scenario Details */}
        <div className="mt-8 p-6 bg-white rounded-lg border border-gray-200">
          <h2 className="text-xl font-semibold text-gray-900 mb-4">Scenario Details</h2>
          <div className="space-y-4">
            <div>
              <h3 className="text-sm font-medium text-gray-700">Status</h3>
              <p className="text-gray-900">
                <span
                  className={`inline-block px-2 py-1 rounded text-sm font-medium ${
                    currentScenario.state.status === "completed"
                      ? "bg-green-100 text-green-800"
                      : currentScenario.state.status === "partial"
                        ? "bg-yellow-100 text-yellow-800"
                        : currentScenario.state.status === "paused"
                          ? "bg-orange-100 text-orange-800"
                          : currentScenario.state.status === "executing"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-gray-100 text-gray-800"
                  }`}
                >
                  {currentScenario.state.status}
                </span>
              </p>
            </div>

            <div>
              <h3 className="text-sm font-medium text-gray-700">Steps</h3>
              <p className="text-gray-900">{currentScenario.state.plan.length} total steps</p>
            </div>

            <div>
              <h3 className="text-sm font-medium text-gray-700">Step Breakdown</h3>
              <div className="mt-2 space-y-1">
                {currentScenario.state.plan.map((step) => (
                  <div key={step.id} className="flex items-center gap-2 text-sm">
                    <span
                      className={`w-20 px-2 py-1 rounded text-xs font-medium ${
                        step.type === "swap"
                          ? "bg-purple-100 text-purple-800"
                          : step.type === "bridge" || step.type === "gnosis-bridge"
                            ? "bg-blue-100 text-blue-800"
                            : step.type === "attestation" || step.type === "gnosis-wait"
                              ? "bg-orange-100 text-orange-800"
                              : step.type === "claim" || step.type === "gnosis-claim"
                                ? "bg-green-100 text-green-800"
                                : step.type === "gas-topup" || step.type === "gas-topup-wait"
                                  ? "bg-yellow-100 text-yellow-800"
                                  : "bg-gray-100 text-gray-800"
                      }`}
                    >
                      {step.type}
                    </span>
                    <span className="text-gray-600">
                      {step.id} • Chain {step.chainId}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-medium text-gray-700">Test Source</h3>
              <p className="text-gray-600 text-sm">
                {currentScenario.id === "happy-path"
                  ? "test/e2e/consolidation-happy-path.test.ts"
                  : currentScenario.id === "partial-adaptation"
                    ? "test/e2e/consolidation-skip.test.ts"
                    : currentScenario.id === "paused-recovery"
                      ? "test/e2e/consolidation-recovery.test.ts"
                      : currentScenario.id === "simple-swap"
                        ? "app/lib/planning.test.ts - single token same chain"
                        : "app/lib/execution.test.ts"}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
