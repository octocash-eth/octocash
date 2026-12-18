import { screen, within } from "@testing-library/react";
import { createContext, useContext } from "react";
import { makeStep, makeToken, renderWithWallet as render, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import { formatUnits } from "viem";
import { describe, expect, test, vi } from "vitest";
import type { StepResult, TransactionStep } from "~/lib/types";
import { ERROR_CODES } from "~/lib/types";

// Mock AddressAvatar component that uses wagmi hooks
vi.mock("~/components/address/address-avatar", () => ({
  default: ({ className }: { className?: string }) => (
    <div className={className} data-testid="address-avatar">
      <img src="mock-avatar.png" alt="" />
    </div>
  ),
}));

// Mock AddressDisplay components that use wagmi hooks
vi.mock("~/components/address/address-display", () => ({
  AddressDisplayRoot: ({ children, address }: { children: React.ReactNode; address: string }) => (
    <div data-testid="address-display-root" data-address={address}>
      {children}
    </div>
  ),
  AddressDisplayAvatar: ({ className }: { className?: string }) => (
    <div className={className} data-testid="address-display-avatar">
      <img src="mock-avatar.png" alt="" />
    </div>
  ),
  AddressDisplayText: () => <span data-testid="address-display-text">0x1234...7890</span>,
}));

// Mock TokenDisplay components that use wagmi hooks. Symbol and amount are rendered for real
// (same adaptive grouping as the app) so tests can read the sentence a step produces.
const MockToken = createContext({ symbol: "", decimals: 18 });

vi.mock("~/components/token/token-display", () => ({
  TokenDisplayRoot: ({
    children,
    tokenAddress,
    chainId,
    symbol,
    decimals,
    className,
  }: {
    children: React.ReactNode;
    tokenAddress: string;
    chainId: number;
    symbol: string;
    decimals: number;
    className?: string;
  }) => (
    <div className={className} data-testid="token-display-root" data-token={tokenAddress} data-chain={chainId}>
      <MockToken.Provider value={{ symbol, decimals }}>{children}</MockToken.Provider>
    </div>
  ),
  TokenDisplayIcon: ({ className }: { className?: string }) => (
    <div className={className} data-testid="token-display-icon" />
  ),
  TokenDisplaySymbol: () => <span data-testid="token-display-symbol"> {useContext(MockToken).symbol}</span>,
  TokenDisplayAmount: ({ amount }: { amount: bigint }) => (
    <span data-testid="token-display-amount">
      {Number(formatUnits(amount, useContext(MockToken).decimals)).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      })}
    </span>
  ),
}));

// Mock ChainIcon component
vi.mock("~/components/chain/chain-icon", () => ({
  ChainIcon: ({ chain, className }: { chain: string; className?: string }) => (
    <div className={className} data-testid="chain-icon" data-chain={chain} />
  ),
}));

import { PlanCard } from "./plan-card";

const WETH_ADDRESS = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as const;

describe("PlanCard", () => {
  const mockStep: TransactionStep = makeStep({
    id: "step-1",
    status: "pending",
    inputTokens: [makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET })],
    outputToken: makeToken(WETH_ADDRESS, 500000000000000000n, 1, {
      walletAddress: WALLET,
      symbol: "WETH",
      decimals: 18,
    }),
  });

  test("renders error message when step has failed status", () => {
    const failedStep: TransactionStep = {
      ...mockStep,
      status: "failed",
      error: {
        code: ERROR_CODES.INSUFFICIENT_GAS,
        title: "Insufficient funds for gas",
        message: "Add more ETH and retry.",
        recoverable: true,
        timestamp: Date.now(),
      },
    };

    render(<PlanCard step={failedStep} stepNumber={1} />);

    expect(screen.getByText("Failed")).toBeInTheDocument();
  });

  test("displays error title and message in title attribute for hover", () => {
    const errorTitle = "Transaction cancelled";
    const errorMessage = "Click retry to try again.";
    const failedStep: TransactionStep = {
      ...mockStep,
      status: "failed",
      error: {
        code: ERROR_CODES.USER_REJECTED,
        title: errorTitle,
        message: errorMessage,
        recoverable: true,
        timestamp: Date.now(),
      },
    };

    render(<PlanCard step={failedStep} stepNumber={1} />);

    const errorElement = screen.getByText(/Failed/i);
    expect(errorElement).toHaveAttribute("title", `${errorTitle}. ${errorMessage}`);
  });

  test("does not show error message for successful step", () => {
    const successStep: TransactionStep = {
      ...mockStep,
      status: "success",
      transactionHash: "0xabc123",
    };

    const result: StepResult = {
      stepId: "step-1",
      status: "success",
      chainId: 1,
      transactionHash: "0xabc123",
      actualOutput: mockStep.outputToken,
    };

    render(<PlanCard step={successStep} stepNumber={1} result={result} />);

    expect(screen.queryByText(/Failed/i)).not.toBeInTheDocument();
    expect(screen.getByText("View tx")).toBeInTheDocument();
  });

  test("renders pending step without error", () => {
    render(<PlanCard step={mockStep} stepNumber={1} />);

    expect(screen.queryByText(/Failed/i)).not.toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument(); // Step number badge
  });

  test("renders gas cost icon when estimatedGas is present", () => {
    const stepWithGas: TransactionStep = {
      ...mockStep,
      estimatedGas: {
        gasUnits: 500000n,
        maxFeePerGas: 20000000000n,
        gasCostWei: 13000000000000000n, // ~0.013 ETH
        nativeSymbol: "ETH",
      },
    };

    const { container } = render(<PlanCard step={stepWithGas} stepNumber={1} />);

    // The Fuel icon should be present (lucide renders as svg)
    const fuelIcon = container.querySelector("svg.lucide-fuel");
    expect(fuelIcon).toBeInTheDocument();
  });

  test("does not render gas cost icon when estimatedGas is absent", () => {
    const { container } = render(<PlanCard step={mockStep} stepNumber={1} />);

    const fuelIcon = container.querySelector("svg.lucide-fuel");
    expect(fuelIcon).not.toBeInTheDocument();
  });
  test("plan card labels route steps with their venues", () => {
    const hop = (venue: string) => ({ venue });
    const step = {
      ...mockStep,
      type: "route",
      status: "pending",
      route: {
        mode: "atomic",
        legs: [
          { route: { hops: [hop("curve"), hop("uniswap-v3")] } },
          { route: { hops: [hop("curve"), hop("pancake-v3")] } },
        ],
      },
    } as unknown as TransactionStep;
    const { container } = render(<PlanCard step={step} stepNumber={1} />);
    const label = [...container.querySelectorAll("span")].find((span) => span.textContent?.startsWith("via Octocash"));
    expect(label?.textContent?.replace(/\s+/g, " ")).toBe("via Octocash route (Curve Uniswap V3 PancakeSwap V3)");
    expect(within(label as HTMLElement).getAllByRole("img", { name: "to" })).toHaveLength(2);
  });

  test("labels swap steps as via Delora", () => {
    render(<PlanCard step={{ ...mockStep, type: "swap", status: "pending" }} stepNumber={1} />);
    expect(screen.getByText("via Delora")).toBeInTheDocument();
  });

  describe("route steps", () => {
    const ARB = 42161;
    const BASE = 8453;
    const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as const;
    const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
    const USDT_ARB = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9" as const;
    const MINT_RECIPIENT = "0x00000000000000000000000000000000000000b2" as const;
    const hop = (venue: string) => ({ venue });
    const text = (container: HTMLElement) => (container.textContent ?? "").replace(/\s+/g, " ").trim();

    const weth = makeToken(WETH_ADDRESS, 500000000000000000n, ARB, { symbol: "WETH", decimals: 18 });
    const burnStep = (overrides: Partial<TransactionStep> = {}): TransactionStep =>
      ({
        ...makeStep({
          id: "route-1",
          type: "route",
          status: "pending",
          chainId: ARB,
          inputTokens: [weth],
          outputToken: makeToken(USDC_BASE, 1700000000n, BASE, { walletAddress: MINT_RECIPIENT }),
        }),
        route: {
          mode: "allowance-holder",
          legs: [{ route: { hops: [hop("uniswap-v3")] } }],
          ending: { kind: "burn", destinationChainId: BASE, mintRecipient: MINT_RECIPIENT },
        },
        ...overrides,
      }) as unknown as TransactionStep;
    const payoutStep = (): TransactionStep =>
      ({
        ...makeStep({
          id: "route-2",
          type: "route",
          status: "pending",
          chainId: ARB,
          inputTokens: [weth],
          outputToken: makeToken(USDC_ARB, 1700000000n, ARB),
        }),
        route: {
          mode: "allowance-holder",
          legs: [{ route: { hops: [hop("uniswap-v3")] } }],
          ending: { kind: "payout", recipient: WALLET },
        },
      }) as unknown as TransactionStep;

    test("a burn route reads 'Swap 0.5 WETH and bridge 1,700 USDC from Arbitrum One to Base'", () => {
      const { container } = render(<PlanCard step={burnStep()} stepNumber={1} />);
      expect(text(container)).toContain("Swap 0.50 WETH and bridge 1,700.00 USDC from Arbitrum One to Base");
    });

    test("executing: 'Swapping … and bridging …'; done: 'Swapped … and bridged …'", () => {
      const executing = render(<PlanCard step={burnStep({ status: "executing" })} stepNumber={1} />);
      expect(text(executing.container)).toContain("Swapping 0.50 WETH and bridging 1,700.00 USDC");
      executing.unmount();
      const done = render(<PlanCard step={burnStep({ status: "success" })} stepNumber={1} />);
      expect(text(done.container)).toContain("Swapped 0.50 WETH and bridged 1,700.00 USDC");
    });

    test("a burn route with two inputs lists both", () => {
      const usdt = makeToken(USDT_ARB, 100000000n, ARB, { symbol: "USDT" });
      const { container } = render(<PlanCard step={burnStep({ inputTokens: [weth, usdt] })} stepNumber={1} />);
      expect(text(container)).toContain("Swap 0.50 WETH + 100.00 USDT and bridge");
    });

    test("a payout route still reads 'Swap … to … on Arbitrum One', with the solid arrow", () => {
      const { container } = render(<PlanCard step={payoutStep()} stepNumber={1} />);
      expect(text(container)).toContain("Swap 0.50 WETH 1,700.00 USDC on Arbitrum One");
      expect(container.querySelector('path[d="M4 4.5 21 12 4 19.5 7.5 12z"]')).toBeInTheDocument();
      expect(text(container)).not.toContain("→");
      expect(text(container)).not.toContain("bridge");
    });

    test("both keep the 'via Octocash route (…)' text", () => {
      const burn = render(<PlanCard step={burnStep()} stepNumber={1} />);
      expect(screen.getByText("via Octocash route (Uniswap V3)")).toBeInTheDocument();
      burn.unmount();
      render(<PlanCard step={payoutStep()} stepNumber={1} />);
      expect(screen.getByText("via Octocash route (Uniswap V3)")).toBeInTheDocument();
    });
  });
});
