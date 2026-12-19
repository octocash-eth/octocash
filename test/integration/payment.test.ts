import {
  type Account,
  type Address,
  type Chain,
  createWalletClient,
  custom,
  type Hex,
  type HttpTransport,
  numberToHex,
  type PublicClient,
  pad,
  parseEther,
  parseUnits,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base, optimism } from "viem/chains";
import { describe, expect, test, vi } from "vitest";
import { USDC } from "../../app/data/token-contracts";
import type { Attestation } from "../../app/lib/cctp";
import type { ConsolidationState, DestinationToken, TokenAmount } from "../../app/lib/types";
import { balanceOf, deal, forkClient, fund } from "../settler-fork";
import { consumeGenerator } from "../test-helpers";

/**
 * Pays exactly 2,000 USDC on Base to someone else, on forks of Base and Optimism: WETH is swapped on Base, USDC is
 * bridged from Optimism with CCTP, and what was already on Base is added. The recipient's balance rises by exactly the
 * amount, in one transfer at the end, and the rest stays in the wallet that gathered it.
 *
 * Modelled on consolidation-happy-path.test.ts, with the fork plumbing of settler-consolidation.test.ts: quotes and
 * sends go to the forks, Delora has no route (own routes through Settler win), and Circle is stood in for.
 */

// Planning, quoting, gas reads and the executor's sends all go through `getPublicClient`: point it at the forks.
vi.mock("../../app/lib/public-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/public-client")>();
  const { createPublicClient, http } = await import("viem");
  const { getTestClients } = await import("../integration-global-setup");
  const clients = new Map<number, PublicClient>();
  return {
    ...original,
    getPublicClient: (chainId: number) => {
      let client = clients.get(chainId);
      if (!client) {
        const { publicClient } = getTestClients(chainId);
        const transport = http(publicClient.transport.url, { timeout: 300_000 });
        client = createPublicClient({ chain: publicClient.chain, transport }) as PublicClient;
        clients.set(chainId, client);
      }
      return client;
    },
  };
});

// Delora is an external API: no route, so own routes are used. It must never execute here.
vi.mock("../../app/lib/delora", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/delora")>();
  const noRoute = async () => {
    throw new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available");
  };
  return {
    ...original,
    getSwapQuoteWithLegs: vi.fn(noRoute),
    getSwapQuote: vi.fn(noRoute),
    executeDeloraSwap: vi.fn(async () => {
      throw new Error("Delora must not execute in an own-route plan");
    }),
  };
});
vi.mock("../../app/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/lib/api/delora")>()),
  fetchDeloraPrices: vi.fn(async () => new Map()),
}));

// Circle: a fixed 1 bps fee, attestations read from the fork's real burns, and a claim that credits the minted amount
// (a fork can't hold a real attestation).
const CCTP_FEE_BPS = 1n;
const circleFee = (amount: bigint) => (amount * CCTP_FEE_BPS) / 10_000n;
vi.mock("../../app/lib/cctp", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/cctp")>();
  const { getPublicClient } = await import("../../app/lib/public-client");
  const { parseAbi, parseEventLogs } = await import("viem");
  const fork = await import("../settler-fork");
  const abi = parseAbi([
    "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
  ]);
  return {
    ...original,
    getBridgeFee: vi.fn(async (amount: bigint, src: number, dst: number) => (src === dst ? 0n : circleFee(amount))),
    retrieveAttestations: vi.fn(async (txs: [string, number][]) => {
      const out: Attestation[] = [];
      for (const [hash, chainId] of txs) {
        const receipt = await getPublicClient(chainId).getTransactionReceipt({ hash: hash as Hex });
        for (const burn of parseEventLogs({ abi, eventName: "DepositForBurn", logs: receipt.logs })) {
          out.push({
            message: "0x00",
            attestation: "0x00",
            status: "complete",
            decodedMessage: {
              nonce: pad(numberToHex(out.length + 1)),
              destinationDomain: String(burn.args.destinationDomain),
              decodedMessageBody: {
                amount: burn.args.amount.toString(),
                feeExecuted: circleFee(burn.args.amount).toString(),
              },
            },
          });
        }
      }
      return out;
    }),
    executeCCTPMint: vi.fn(async (attestations: Attestation[], tokenOut: TokenAmount) => {
      const minted = attestations.reduce(
        (sum, { decodedMessage: { decodedMessageBody: body } }) =>
          sum + BigInt(body.amount) - BigInt(body.feeExecuted),
        0n,
      );
      const before = await fork.balanceOf(tokenOut.chainId, tokenOut.token, tokenOut.walletAddress);
      await fork.deal(tokenOut.chainId, tokenOut.token, tokenOut.walletAddress, before + minted);
      return [`0x${"ab".repeat(32)}`, []];
    }),
  };
});

import { executeConsolidationPlan } from "../../app/lib/execution";
import { gatheredAmount, paymentStep } from "../../app/lib/payment";
import { planConsolidation } from "../../app/lib/planning";

const BASE_WETH: Address = "0x4200000000000000000000000000000000000006";
const PAID = parseUnits("2000", 6);

/** A fresh EOA (autoImpersonate is on) with gas money on every given chain. */
async function newWallet(chainIds: number[]): Promise<Address> {
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  for (const chainId of chainIds) await fund(chainId, wallet, parseEther("10"));
  return wallet;
}

/** The connected wallet as the executor sees it: it follows `wallet_switchEthereumChain` between the forks. */
function forkWallet(address: Address, startChainId: number): WalletClient<HttpTransport, Chain, Account> {
  let chainId = startChainId;
  const transport = custom({
    async request({ method, params }) {
      if (method === "wallet_switchEthereumChain") {
        chainId = Number((params as [{ chainId: Hex }])[0].chainId);
        return null;
      }
      if (method === "eth_chainId") return numberToHex(chainId);
      return forkClient(chainId).request({ method, params } as never);
    },
  });
  const chain = [optimism, base].find((c) => c.id === startChainId);
  return createWalletClient({ account: address, chain, transport, pollingInterval: 250 }) as unknown as WalletClient<
    HttpTransport,
    Chain,
    Account
  >;
}

const token = (
  chainId: number,
  address: Address,
  amount: bigint,
  walletAddress: Address,
  symbol: string,
  decimals: number,
): TokenAmount => ({ token: address, amount, chainId, walletAddress, symbol, decimals });

describe("Payment of an exact amount on forks", () => {
  test("swap, bridge, then pay: the recipient gets exactly 2,000 USDC and the rest stays in the holding wallet", async () => {
    const wallet = await newWallet([base.id, optimism.id]);
    const recipient = privateKeyToAccount(generatePrivateKey()).address;
    const onBase = parseUnits("1500", 6);
    const fromOptimism = parseUnits("300", 6);
    const wethIn = parseEther("0.3");
    await deal(base.id, USDC[base.id], wallet, onBase);
    await deal(base.id, BASE_WETH, wallet, wethIn);
    await deal(optimism.id, USDC[optimism.id], wallet, fromOptimism);

    const sources = [
      token(base.id, BASE_WETH, wethIn, wallet, "WETH", 18),
      token(optimism.id, USDC[optimism.id], fromOptimism, wallet, "USDC", 6),
      token(base.id, USDC[base.id], onBase, wallet, "USDC", 6),
    ];
    const holding: DestinationToken = {
      token: USDC[base.id],
      chainId: base.id,
      walletAddress: wallet,
      symbol: "USDC",
      decimals: 6,
    };

    const plan = await planConsolidation(
      sources,
      holding,
      [wallet],
      undefined,
      undefined,
      undefined,
      undefined,
      { recipient, amount: PAID },
    );

    // Everything arrives in the holding wallet first; the payment is last, alone, and fixed.
    const pay = plan.at(-1);
    expect(pay).toMatchObject({ type: "transfer", chainId: base.id, exactAmount: PAID });
    expect(pay?.outputToken).toMatchObject({ walletAddress: recipient, amount: PAID });
    expect(pay?.inputTokens.every((input) => input.walletAddress === wallet)).toBe(true);
    expect(plan.some((step) => step.type === "route" || step.type === "swap")).toBe(true);
    expect(plan.some((step) => step.type === "claim")).toBe(true);
    const batch = pay?.execution?.batchId;
    expect(batch === undefined || plan.filter((step) => step.execution?.batchId === batch).length === 1).toBe(true);

    const state: ConsolidationState = {
      id: `payment-e2e-${Date.now()}`,
      kind: "payment",
      plan,
      currentStepIndex: 0,
      status: "ready",
      results: {},
      sourceTokens: sources,
      destinationToken: holding,
      payment: { recipient, amount: PAID },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const recipientBefore = await balanceOf(base.id, USDC[base.id], recipient);

    const { finalValue: done } = await consumeGenerator(
      executeConsolidationPlan(state, forkWallet(wallet, base.id)),
    );

    const failed = done.plan.find((step) => step.status === "failed");
    expect(failed?.error, `step ${failed?.id} (${failed?.type}) failed`).toBeUndefined();
    expect(done.status).toBe("completed");
    expect(done.payment?.outcome).toBe("paid");

    // Exactly the amount, not a unit more or less.
    expect((await balanceOf(base.id, USDC[base.id], recipient)) - recipientBefore).toBe(2_000_000_000n);

    // The payment took exactly the amount from the holding wallet, and the rest of what was gathered stays there.
    const paid = paymentStep(done);
    expect(paid?.status).toBe("success");
    expect(paid && gatheredAmount(paid, done.results, done.plan)).toBeGreaterThanOrEqual(PAID);
    const hash = paid && (done.results[paid.id].transactionHash as Hex);
    const receipt = await forkClient(base.id).getTransactionReceipt({ hash: hash as Hex });
    const heldBefore = await balanceOf(base.id, USDC[base.id], wallet, receipt.blockNumber - 1n);
    const heldAfter = await balanceOf(base.id, USDC[base.id], wallet);
    expect(heldAfter).toBe(heldBefore - PAID);
    expect(heldAfter).toBeGreaterThan(0n);
    expect(await balanceOf(base.id, BASE_WETH, wallet)).toBe(0n);
    expect(await balanceOf(optimism.id, USDC[optimism.id], wallet)).toBe(0n);
  });
});
