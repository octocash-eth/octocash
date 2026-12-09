import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type Log,
  maxUint256,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  parseEventLogs,
  type TransactionReceipt,
  zeroAddress,
} from "viem";
import { arbitrum, base, linea, polygon, unichain } from "viem/chains";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { chainIdToDomain, tokenMessenger } from "../../app/data/cctp-contracts";
import { ALLOWANCE_HOLDER, OCTOCASH_FEE_WALLET, PINNED_SETTLER, SETTLER_ROUTE_CHAINS } from "../../app/data/settler";
import { type ChainVenues, type CurvePool, SWAP_VENUES } from "../../app/data/swap-venues";
import { USDC } from "../../app/data/token-contracts";
import { quoteLegs } from "../../app/lib/routing/quote-legs";
import {
  allowanceHolderExecCalldata,
  burnAction,
  executeCalldata,
  feeAction,
  hopAction,
  transferFromAction,
} from "../../app/lib/routing/settler-actions";
import { getLiveSettler } from "../../app/lib/routing/settler-guard";
import type { QuotedHop } from "../../app/lib/routing/types";
import { startForks } from "../integration-global-setup";
import { balanceOf, deal, forkClient, fund } from "../settler-fork";

// Smoke tests for the Settler chains the shared harness doesn't fork: each chain's pinned Settler
// must still be the registered one, run a Uniswap V3 route with the 0.1% fee and an in-route CCTP
// burn, and run every curated Curve pool. This file starts its own forks of those four chains.
// Verified at pinned blocks Arbitrum FORK_BLOCK_42161, Polygon FORK_BLOCK_137, Unichain
// FORK_BLOCK_130, Linea FORK_BLOCK_59144 (values in the fix report); also runs at the latest blocks.

vi.mock("../../app/lib/public-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/public-client")>();
  const { createPublicClient, http } = await import("viem");
  const { getTestClients } = await import("../integration-global-setup");
  const clients = new Map<number, PublicClient>();
  return {
    ...original,
    getPublicClient: (chainId: number) => {
      let c = clients.get(chainId);
      if (!c) {
        const { publicClient } = getTestClients(chainId);
        const transport = http(publicClient.transport.url, { timeout: 300_000 });
        c = createPublicClient({ chain: publicClient.chain, transport }) as PublicClient;
        clients.set(chainId, c);
      }
      return c;
    },
  };
});

const CHAINS = [arbitrum.id, polygon.id, unichain.id, linea.id];

let stopForks: (() => Promise<void>) | undefined;
beforeAll(async () => {
  stopForks = await startForks(CHAINS);
});
afterAll(async () => {
  await stopForks?.();
});

const tmAbi = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const FEE_PPM = 1_000n;
const slip = (x: bigint) => x - (x * 5n) / 1000n; // SLIPPAGE_LIMIT (0.5%)
const afterFee = (x: bigint) => x - (x * FEE_PPM) / 1_000_000n;
const routeFee = (out: bigint) => (out * FEE_PPM) / 1_000_000n;

/** ~$200-500 of each chain's wrapped native. */
const WRAPPED_NATIVE_IN: Record<number, bigint> = {
  [arbitrum.id]: parseEther("0.1"),
  [polygon.id]: parseEther("1000"),
  [unichain.id]: parseEther("0.1"),
  [linea.id]: parseEther("0.1"),
};

let walletSeq = 0;
async function newWallet(chainId: number): Promise<Address> {
  walletSeq++;
  const wallet =
    `0xc4a1d${chainId.toString(16).padStart(5, "0")}${walletSeq.toString(16).padStart(30, "0")}` as Address;
  await fund(chainId, wallet, parseEther("10000"));
  return wallet;
}

async function send(chainId: number, from: Address, to: Address, data: Hex): Promise<TransactionReceipt> {
  const c = forkClient(chainId);
  // Simulate first so a revert surfaces with its data instead of a bare failed receipt.
  await c.call({ account: from, to, data });
  const hash = await c.sendTransaction({ account: from, to, data, chain: c.chain });
  const receipt = await c.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe("success");
  return receipt;
}

/** AllowanceHolder shape (EOA): approve, then `exec` into the pinned Settler. */
async function execViaAllowanceHolder(
  chainId: number,
  wallet: Address,
  token: Address,
  amount: bigint,
  actions: Hex[],
  slippage = { recipient: zeroAddress as Address, buyToken: zeroAddress as Address, minAmountOut: 0n },
): Promise<TransactionReceipt> {
  const settler = PINNED_SETTLER[chainId];
  await send(
    chainId,
    wallet,
    token,
    encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ALLOWANCE_HOLDER, amount] }),
  );
  return send(
    chainId,
    wallet,
    ALLOWANCE_HOLDER,
    allowanceHolderExecCalldata(settler, token, amount, executeCalldata(actions, slippage)),
  );
}

/** Quotes one leg with only the given venues enabled, through the real `quoteLegs`. */
async function mustQuote(
  chainId: number,
  venues: Partial<Omit<ChainVenues, "wrappedNative" | "baseTokens">>,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<QuotedHop> {
  const saved = SWAP_VENUES[chainId];
  SWAP_VENUES[chainId] = { wrappedNative: saved.wrappedNative, baseTokens: saved.baseTokens, curvePools: [], ...venues };
  try {
    const blockNumber = await forkClient(chainId).getBlockNumber();
    const [hop] = await quoteLegs(chainId, [{ tokenIn, tokenOut, amountIn }], blockNumber);
    if (!hop) throw new Error(`no quote for ${tokenIn} -> ${tokenOut} on chain ${chainId}`);
    return hop;
  } finally {
    SWAP_VENUES[chainId] = saved;
  }
}

/** Amount of `token` transferred into `to` within the logs. */
function received(logs: Log[], token: Address, to: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter((l) => l.address.toLowerCase() === token.toLowerCase() && l.args.to.toLowerCase() === to.toLowerCase())
    .reduce((s, l) => s + l.args.value, 0n);
}

/** The fee wallet's balance change across exactly the receipt's block: 0.1% of `out`, ±1 wei. */
async function expectExactFee(chainId: number, receipt: TransactionReceipt, token: Address, out: bigint) {
  const before = await balanceOf(chainId, token, OCTOCASH_FEE_WALLET, receipt.blockNumber - 1n);
  const after = await balanceOf(chainId, token, OCTOCASH_FEE_WALLET, receipt.blockNumber);
  const fee = after - before;
  const expected = routeFee(out);
  expect(fee >= expected - 1n && fee <= expected + 1n, `fee ${fee} vs 0.1% of ${out} = ${expected}`).toBe(true);
  return fee;
}

async function v3RouteWithBurn(chainId: number) {
  const settler = PINNED_SETTLER[chainId];
  const usdc = USDC[chainId];
  const { wrappedNative } = SWAP_VENUES[chainId];
  const amount = WRAPPED_NATIVE_IN[chainId];
  const wallet = await newWallet(chainId);
  await deal(chainId, wrappedNative, wallet, amount);
  const hop = await mustQuote(chainId, { uniswapV3: SWAP_VENUES[chainId].uniswapV3 }, wrappedNative, usdc, amount);
  expect(hop.venue).toBe("uniswap-v3");

  const receipt = await execViaAllowanceHolder(chainId, wallet, wrappedNative, amount, [
    transferFromAction(settler, wrappedNative, amount, maxUint256),
    hopAction(settler, hop, slip(hop.amountOut)),
    feeAction(usdc),
    burnAction(
      tokenMessenger[chainId],
      usdc,
      chainIdToDomain[base.id],
      pad(wallet),
      pad(MULTICALL3),
      0n,
      2000,
    ),
  ]);

  const out = received(receipt.logs, usdc, settler);
  expect(out).toBeGreaterThanOrEqual(slip(hop.amountOut));
  const fee = await expectExactFee(chainId, receipt, usdc, out);
  const burnsInTx = parseEventLogs({ abi: tmAbi, eventName: "DepositForBurn", logs: receipt.logs }).filter(
    (l) => l.address.toLowerCase() === tokenMessenger[chainId].toLowerCase(),
  );
  expect(burnsInTx).toHaveLength(1);
  const [burn] = burnsInTx;
  // Settler spends its balance less 1 wei, so the burn is the post-fee output corrected by the
  // dust Settler held before and after the block.
  const dustBefore = await balanceOf(chainId, usdc, settler, receipt.blockNumber - 1n);
  const dustAfter = await balanceOf(chainId, usdc, settler, receipt.blockNumber);
  expect(dustAfter).toBeLessThanOrEqual(1n);
  expect(burn.args.amount).toBe(dustBefore + out - fee - dustAfter);
  expect(burn.args.burnToken.toLowerCase()).toBe(usdc.toLowerCase());
  expect(burn.args.mintRecipient).toBe(pad(wallet).toLowerCase());
  expect(burn.args.destinationDomain).toBe(chainIdToDomain[base.id]);
  expect(await balanceOf(chainId, wrappedNative, settler)).toBeLessThanOrEqual(1n);
}

/**
 * `deal`, or for a token whose balances aren't in a plain mapping slot (namespaced storage, like
 * sUSDai), a transfer from `holder` (the pool itself holds plenty).
 */
async function dealOrTake(chainId: number, token: Address, to: Address, amount: bigint, holder: Address) {
  try {
    await deal(chainId, token, to, amount);
  } catch {
    await fund(chainId, holder);
    await send(chainId, holder, token, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }));
  }
  expect(await balanceOf(chainId, token, to)).toBe(amount);
}

async function curvePoolPayout(chainId: number, pool: CurvePool) {
  const settler = PINNED_SETTLER[chainId];
  const [tokenIn, tokenOut] = pool.coins;
  const decimals = await forkClient(chainId).readContract({ address: tokenIn, abi: erc20Abi, functionName: "decimals" });
  const amount = 1000n * 10n ** BigInt(decimals);
  const hop = await mustQuote(chainId, { curvePools: [pool] }, tokenIn, tokenOut, amount);
  expect(hop.venue).toBe("curve");
  expect(hop.pool).toBe(pool.address);
  expect(hop.curve?.underlying ?? false).toBe(pool.underlying ?? false);

  const wallet = await newWallet(chainId);
  await dealOrTake(chainId, tokenIn, wallet, amount, pool.address);
  const minAmountOut = afterFee(slip(hop.amountOut));
  const receipt = await execViaAllowanceHolder(
    chainId,
    wallet,
    tokenIn,
    amount,
    [
      transferFromAction(settler, tokenIn, amount, maxUint256),
      hopAction(settler, hop, slip(hop.amountOut)),
      feeAction(tokenOut),
    ],
    { recipient: wallet, buyToken: tokenOut, minAmountOut },
  );
  const out = received(receipt.logs, tokenOut, settler);
  await expectExactFee(chainId, receipt, tokenOut, out);
  expect(received(receipt.logs, tokenOut, wallet)).toBeGreaterThanOrEqual(minAmountOut);
  expect(await balanceOf(chainId, tokenOut, settler)).toBeLessThanOrEqual(1n);
  expect(await balanceOf(chainId, tokenIn, settler)).toBeLessThanOrEqual(1n);
}

describe.each([
  ["Arbitrum", arbitrum.id],
  ["Polygon", polygon.id],
  ["Unichain", unichain.id],
  ["Linea", linea.id],
])("Settler routes on a %s fork", (_, chainId) => {
  test("is a Settler route chain", () => {
    expect(SETTLER_ROUTE_CHAINS).toContain(chainId);
  });

  test("the registry still points at the pinned Settler", async () => {
    expect(await getLiveSettler(chainId)).toBe(PINNED_SETTLER[chainId]);
  });

  test("wrapped native → USDC on Uniswap V3 with the 0.1% fee and a CCTP burn", async () => {
    await v3RouteWithBurn(chainId);
  });

  const pools = SWAP_VENUES[chainId].curvePools;
  test.skipIf(pools.length === 0).each(pools.map((p) => [p.label, p] as const))("Curve %s", async (_, pool) => {
    await curvePoolPayout(chainId, pool);
  });
});
