import {
  type Address,
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  type Log,
  maxUint256,
  numberToHex,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  publicActions,
  type TransactionReceipt,
  walletActions,
  zeroAddress,
} from "viem";
import { arbitrum, base, mainnet, optimism } from "viem/chains";
import { afterAll, describe, expect, test, vi } from "vitest";
import { chainIdToDomain, tokenMessenger } from "../../app/data/cctp-contracts";
import { ALLOWANCE_HOLDER, OCTOCASH_FEE_WALLET, PINNED_SETTLER, SETTLER_NATIVE } from "../../app/data/settler";
import { type ChainVenues, type CurvePool, SWAP_VENUES } from "../../app/data/swap-venues";
import { USDC } from "../../app/data/token-contracts";
import { settlerBurnCall } from "../../app/lib/cctp";
import { v4Slot0 } from "../../app/lib/routing/pools";
import { quoteLegs } from "../../app/lib/routing/quote-legs";
import { buildRouteCalls } from "../../app/lib/routing/route-calls";
import { netRouteOutput } from "../../app/lib/routing/route-fee";
import { findBestRoute } from "../../app/lib/routing/search";
import {
  allowanceHolderExecCalldata,
  burnAction,
  executeCalldata,
  feeAction,
  hopAction,
  sweepAction,
  transferFromAction,
  unwrapAction,
  wrapAction,
} from "../../app/lib/routing/settler-actions";
import { getLiveSettler } from "../../app/lib/routing/settler-guard";
import type { QuotedHop } from "../../app/lib/routing/types";
import type { TokenAmount, TransactionStep } from "../../app/lib/types";
import { getTestClients, isQuick } from "../integration-global-setup";
import { sendInOneBlock } from "../settler-fork";

// Quotes and pool lookups go through `getPublicClient`; point it at the fork so the routes are
// quoted against the same state they execute on. A cold fork pulls every touched slot from the
// upstream RPC, so a quote multicall can take far longer than viem's 10s default.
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

const tmAbi = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);
const wethAbi = parseAbi(["function deposit() payable"]);
const wethEventsAbi = parseAbi([
  "event Deposit(address indexed dst, uint256 wad)",
  "event Withdrawal(address indexed src, uint256 wad)",
]);
const extsloadAbi = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const v4QuoterAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);
const v3FactoryAbi = parseAbi(["function getPool(address, address, uint24) view returns (address)"]);
const v3PoolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);
const uniswapV3ActionAbi = parseAbi(["function UNISWAPV3(address recipient, uint256 ppm, bytes path, uint256 amountOutMin)"]);

const BASE_WETH: Address = "0x4200000000000000000000000000000000000006";
const BASE_USDC = USDC[base.id];
const BASE_USDBC: Address = "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA";
const BASE_CBBTC: Address = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const BASE_USDT: Address = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2";
const BASE_EURC: Address = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
const MAINNET_USDT: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const MAINNET_DAI: Address = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

const FEE_PPM = 2_000n;
const slip = (x: bigint) => x - (x * 5n) / 1000n; // SLIPPAGE_LIMIT (0.5%)
const afterFee = (x: bigint) => x - (x * FEE_PPM) / 1_000_000n;

const client = (chainId: number) => {
  const { testClient } = getTestClients(chainId);
  return createTestClient({
    chain: testClient.chain,
    mode: "anvil",
    transport: http(testClient.transport.url, { timeout: 300_000 }),
  })
    .extend(publicActions)
    .extend(walletActions);
};

let walletSeq = 0;
/** A fresh EOA per test (autoImpersonate is on), with gas money. */
async function newWallet(chainId: number): Promise<Address> {
  walletSeq++;
  const wallet =
    `0xa11ce${chainId.toString(16).padStart(5, "0")}${walletSeq.toString(16).padStart(30, "0")}` as Address;
  await client(chainId).setBalance({ address: wallet, value: parseEther("10") });
  return wallet;
}

// Balance mapping slot per token, found once by probing (Solidity and Vyper key orders).
const balanceSlots = new Map<string, (holder: Address) => Hex>();
const MAX_SLOT_PROBE = 64;

function slotCandidates(slot: number): ((holder: Address) => Hex)[] {
  const s = pad(numberToHex(slot));
  return [
    (holder) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, BigInt(s)])),
    (holder) => keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [BigInt(s), holder])),
  ];
}

/** Writes `amount` into `to`'s balance slot; wrapped native is minted with `deposit()` instead. */
async function deal(chainId: number, token: Address, to: Address, amount: bigint): Promise<void> {
  const c = client(chainId);
  if (token.toLowerCase() === SWAP_VENUES[chainId].wrappedNative.toLowerCase()) {
    await send(chainId, to, token, encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), amount);
    return;
  }
  const key = `${chainId}:${token.toLowerCase()}`;
  const known = balanceSlots.get(key);
  const candidates = known ? [known] : Array.from({ length: MAX_SLOT_PROBE }, (_, i) => slotCandidates(i)).flat();
  for (const slotOf of candidates) {
    const index = slotOf(to);
    const old = await c.getStorageAt({ address: token, slot: index });
    await c.setStorageAt({ address: token, index, value: pad(numberToHex(amount)) });
    if ((await balanceOf(chainId, token, to)) === amount) {
      balanceSlots.set(key, slotOf);
      return;
    }
    await c.setStorageAt({ address: token, index, value: old ?? pad("0x0") });
  }
  throw new Error(`no balance slot found for ${token} on chain ${chainId}`);
}

const balanceOf = (chainId: number, token: Address, who: Address) =>
  client(chainId).readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });

async function send(chainId: number, from: Address, to: Address, data: Hex, value = 0n): Promise<TransactionReceipt> {
  const c = client(chainId);
  // Simulate first so a revert surfaces with its data instead of a bare failed receipt.
  await c.call({ account: from, to, data, value });
  const hash = await c.sendTransaction({ account: from, to, data, value, chain: c.chain });
  const receipt = await c.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe("success");
  return receipt;
}

/** AllowanceHolder shape (EOA): approve, then `exec` into Settler. */
async function execViaAllowanceHolder(
  chainId: number,
  wallet: Address,
  token: Address,
  amount: bigint,
  actions: Hex[],
  slippage = { recipient: zeroAddress as Address, buyToken: zeroAddress as Address, minAmountOut: 0n },
  value = 0n,
): Promise<TransactionReceipt> {
  const settler = PINNED_SETTLER[chainId];
  if (value === 0n) {
    await send(
      chainId,
      wallet,
      token,
      encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ALLOWANCE_HOLDER, amount] }),
    );
  }
  const data = allowanceHolderExecCalldata(settler, token, amount, executeCalldata(actions, slippage));
  return send(chainId, wallet, ALLOWANCE_HOLDER, data, value);
}

function burnTo(chainId: number, wallet: Address): Hex {
  return burnAction(
    tokenMessenger[chainId],
    USDC[chainId],
    chainIdToDomain[arbitrum.id],
    pad(wallet),
    pad(MULTICALL3),
    0n,
    2000,
  );
}

function burns(logs: Log[]) {
  return parseEventLogs({ abi: tmAbi, eventName: "DepositForBurn", logs });
}

/** Amount of `token` transferred into `to` within the receipt. */
function received(logs: Log[], token: Address, to: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter((l) => l.address.toLowerCase() === token.toLowerCase() && l.args.to.toLowerCase() === to.toLowerCase())
    .reduce((s, l) => s + l.args.value, 0n);
}

/** Quotes one leg with only the given venues enabled, through the real `quoteLegs`. */
async function quoteOnly(
  chainId: number,
  venues: Partial<Omit<ChainVenues, "wrappedNative" | "baseTokens">>,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<QuotedHop | null> {
  const saved = SWAP_VENUES[chainId];
  SWAP_VENUES[chainId] = {
    wrappedNative: saved.wrappedNative,
    baseTokens: saved.baseTokens,
    curvePools: [],
    ...venues,
  };
  try {
    const blockNumber = await client(chainId).getBlockNumber();
    const [hop] = await quoteLegs(chainId, [{ tokenIn, tokenOut, amountIn }], blockNumber);
    return hop;
  } finally {
    SWAP_VENUES[chainId] = saved;
  }
}

async function mustQuote(...args: Parameters<typeof quoteOnly>): Promise<QuotedHop> {
  const hop = await quoteOnly(...args);
  if (!hop) throw new Error(`no quote for ${args[2]} -> ${args[3]}`);
  return hop;
}

const gasRows: { name: string; gasUsed: bigint; hopGas: bigint; overhead: bigint }[] = [];
function recordGas(name: string, receipt: TransactionReceipt, hops: QuotedHop[]) {
  const hopGas = hops.reduce((s, h) => s + h.gasUnits, 0n);
  gasRows.push({ name, gasUsed: receipt.gasUsed, hopGas, overhead: receipt.gasUsed - hopGas });
}

afterAll(() => {
  if (gasRows.length === 0) return;
  const sorted = [...gasRows].map((r) => r.overhead).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2n;
  // console.log is silenced by test/setup.ts; console.info is the measurement output.
  console.info(
    [
      "Settler gas (single-hop): gasUsed - sum(hop gasUnits)",
      ...gasRows.map((r) => `  ${r.name}: gasUsed=${r.gasUsed} hops=${r.hopGas} overhead=${r.overhead}`),
      `  median overhead=${median}`,
    ].join("\n"),
  );
});

describe("Settler routes on a Base fork", () => {
  const chainId = base.id;
  const settler = PINNED_SETTLER[chainId];
  const v3 = { uniswapV3: SWAP_VENUES[chainId].uniswapV3 };
  const curve4pool = { curvePools: SWAP_VENUES[chainId].curvePools };

  test("the registry still points at the pinned Settler", async () => {
    expect(await getLiveSettler(chainId)).toBe(settler);
  });

  test("direct USDC bridge takes the fee only on 10 of 100 USDC and burns the exact remainder", async () => {
    const wallet = await newWallet(chainId);
    const amount = 100_000_000n;
    const input = { chainId, walletAddress: wallet, token: BASE_USDC, symbol: "USDC", decimals: 6, amount };
    const output = { ...input, token: USDC[arbitrum.id], chainId: arbitrum.id };
    await deal(chainId, BASE_USDC, wallet, amount);
    await send(chainId, wallet, BASE_USDC, encodeFunctionData({
      abi: erc20Abi, functionName: "approve", args: [ALLOWANCE_HOLDER, amount],
    }));
    const call = settlerBurnCall(input, output, 20_000n, 100_000n);
    const receipt = await send(chainId, wallet, call.to as Address, call.data as Hex);
    expect(received(receipt.logs, BASE_USDC, OCTOCASH_FEE_WALLET)).toBe(20_000n);
    const messages = burns(receipt.logs);
    expect(messages).toHaveLength(1);
    expect(messages[0].args.amount).toBe(99_980_000n);
    expect(messages[0].args.mintRecipient).toBe(pad(wallet).toLowerCase());
  });

  test("WETH→USDC on Uniswap V3 with fee and CCTP burn", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseEther("0.5");
    await deal(chainId, BASE_WETH, wallet, amount);
    const hop = await mustQuote(chainId, v3, BASE_WETH, BASE_USDC, amount);
    const feeBefore = await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET);
    // The live Settler already holds 1 wei of USDC dust from earlier swaps.
    const settlerBefore = await balanceOf(chainId, BASE_USDC, settler);

    const receipt = await execViaAllowanceHolder(chainId, wallet, BASE_WETH, amount, [
      transferFromAction(settler, BASE_WETH, amount, maxUint256),
      hopAction(settler, hop, slip(hop.amountOut)),
      feeAction(BASE_USDC),
      burnTo(chainId, wallet),
    ]);

    const out = received(receipt.logs, BASE_USDC, settler);
    expect(out).toBeGreaterThanOrEqual(slip(hop.amountOut));
    const fee = (await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET)) - feeBefore;
    const expectedFee = (out * FEE_PPM) / 1_000_000n;
    expect(fee >= expectedFee - 1n && fee <= expectedFee + 1n).toBe(true);
    const [burn, ...more] = burns(receipt.logs);
    expect(more).toHaveLength(0);
    // Settler spends its balance less 1 wei, so 1 wei of dust stays behind.
    const dust = await balanceOf(chainId, BASE_USDC, settler);
    expect(dust).toBe(1n);
    expect(burn.args.amount).toBe(settlerBefore + out - fee - dust);
    expect(burn.args.mintRecipient).toBe(pad(wallet).toLowerCase());
    expect(burn.args.destinationDomain).toBe(chainIdToDomain[arbitrum.id]);
    recordGas("Base V3 WETH→USDC + fee + burn", receipt, [hop]);
  });

  test("a V3 hop stopped at its price bound leaves input that the sweep returns to the wallet", async () => {
    // Production hops use the extreme bound, so a partial fill needs a drained pool. Here the same
    // UNISWAPV3 action gets a bound a hair below the pool's price instead, so a large sell stops early.
    const wallet = await newWallet(chainId);
    const amount = parseEther("200");
    await client(chainId).setBalance({ address: wallet, value: parseEther("300") });
    await deal(chainId, BASE_WETH, wallet, amount);
    const hop = await mustQuote(chainId, v3, BASE_WETH, BASE_USDC, parseEther("0.5"));
    const factory = SWAP_VENUES[chainId].uniswapV3?.factory as Address;
    const pool = await client(chainId).readContract({
      address: factory,
      abi: v3FactoryAbi,
      functionName: "getPool",
      args: [BASE_WETH, BASE_USDC, hop.fee],
    });
    const [sqrtPriceX96] = await client(chainId).readContract({ address: pool, abi: v3PoolAbi, functionName: "slot0" });
    // WETH < USDC, so selling WETH lowers the price: stop after about 0.02% of movement.
    const bound = (sqrtPriceX96 * 99_990n) / 100_000n;
    const path = encodePacked(
      ["address", "uint8", "uint24", "uint160", "address"],
      [BASE_WETH, hop.forkId ?? 0, hop.fee, bound, BASE_USDC],
    );
    const partialV3 = encodeFunctionData({
      abi: uniswapV3ActionAbi,
      functionName: "UNISWAPV3",
      args: [settler, 1_000_000n, path, 0n],
    });
    const wethBefore = await balanceOf(chainId, BASE_WETH, settler);

    const receipt = await execViaAllowanceHolder(
      chainId,
      wallet,
      BASE_WETH,
      amount,
      [
        transferFromAction(settler, BASE_WETH, amount, maxUint256),
        partialV3,
        sweepAction(BASE_WETH, wallet),
        feeAction(BASE_USDC),
      ],
      { recipient: wallet, buyToken: BASE_USDC, minAmountOut: 1n },
    );

    // The pool took only part of the input; the sweep sent the rest straight back.
    const returned = received(receipt.logs, BASE_WETH, wallet);
    expect(returned).toBeGreaterThan(0n);
    expect(returned).toBeLessThan(amount);
    expect(await balanceOf(chainId, BASE_WETH, wallet)).toBe(returned);
    expect(received(receipt.logs, BASE_USDC, wallet)).toBeGreaterThan(0n);
    // Settler keeps at most the wei it held before (fastSpendableBalance leaves 1 wei).
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(wethBefore > 1n ? wethBefore : 1n);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, BASE_USDC, settler)).toBeLessThanOrEqual(1n);
  });

  test("USDbC→USDC on Curve 4pool with fee, paid out to the wallet", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseUnits("1000", 6);
    await deal(chainId, BASE_USDBC, wallet, amount);
    const hop = await mustQuote(chainId, curve4pool, BASE_USDBC, BASE_USDC, amount);
    expect(hop.venue).toBe("curve");
    const minAmountOut = afterFee(slip(hop.amountOut));

    const receipt = await execViaAllowanceHolder(
      chainId,
      wallet,
      BASE_USDBC,
      amount,
      [
        transferFromAction(settler, BASE_USDBC, amount, maxUint256),
        hopAction(settler, hop, slip(hop.amountOut)),
        feeAction(BASE_USDC),
      ],
      { recipient: wallet, buyToken: BASE_USDC, minAmountOut },
    );

    const paid = received(receipt.logs, BASE_USDC, wallet);
    expect(paid).toBeGreaterThanOrEqual(minAmountOut);
    expect(await balanceOf(chainId, BASE_USDC, wallet)).toBe(paid);
    expect(await balanceOf(chainId, BASE_USDC, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, BASE_USDBC, settler)).toBeLessThanOrEqual(1n);
    recordGas("Base Curve 4pool USDbC→USDC + fee + payout", receipt, [hop]);
  });

  test("WETH→USDbC (V3) → USDC (Curve) mixed route", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseEther("0.2");
    await deal(chainId, BASE_WETH, wallet, amount);
    const hop1 = await mustQuote(chainId, v3, BASE_WETH, BASE_USDBC, amount);
    const hop2 = await mustQuote(chainId, curve4pool, BASE_USDBC, BASE_USDC, hop1.amountOut);

    const receipt = await execViaAllowanceHolder(chainId, wallet, BASE_WETH, amount, [
      transferFromAction(settler, BASE_WETH, amount, maxUint256),
      hopAction(settler, hop1, slip(hop1.amountOut)),
      hopAction(settler, hop2, slip(hop2.amountOut)),
      feeAction(BASE_USDC),
      burnTo(chainId, wallet),
    ]);

    const [burn, ...more] = burns(receipt.logs);
    expect(more).toHaveLength(0);
    expect(burn.args.amount).toBeGreaterThanOrEqual(afterFee(slip(hop2.amountOut)) - 1n);
    for (const t of [BASE_WETH, BASE_USDBC, BASE_USDC]) {
      expect(await balanceOf(chainId, t, settler)).toBeLessThanOrEqual(1n);
    }
  });

  test("native ETH in: msg.value → wrap → V3 → USDC → burn", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseEther("0.3");
    const hop = await mustQuote(chainId, v3, BASE_WETH, BASE_USDC, amount);

    const receipt = await execViaAllowanceHolder(
      chainId,
      wallet,
      SETTLER_NATIVE,
      amount,
      [
        wrapAction(BASE_WETH),
        hopAction(settler, hop, slip(hop.amountOut)),
        feeAction(BASE_USDC),
        burnTo(chainId, wallet),
      ],
      undefined,
      amount,
    );

    const [burn, ...more] = burns(receipt.logs);
    expect(more).toHaveLength(0);
    expect(burn.args.amount).toBeGreaterThanOrEqual(afterFee(slip(hop.amountOut)) - 1n);
    expect(await client(chainId).getBalance({ address: settler })).toBe(0n);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    recordGas("Base native in: wrap + V3 + fee + burn", receipt, [hop]);
  });

  test("native ETH out: USDC → WETH (V3) → fee in WETH → unwrap → native payout", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseUnits("1500", 6);
    await deal(chainId, BASE_USDC, wallet, amount);
    const hop = await mustQuote(chainId, v3, BASE_USDC, BASE_WETH, amount);
    const minAmountOut = afterFee(slip(hop.amountOut)) - 1n;
    const feeBefore = await balanceOf(chainId, BASE_WETH, OCTOCASH_FEE_WALLET);
    const ethBefore = await client(chainId).getBalance({ address: wallet });

    const receipt = await execViaAllowanceHolder(
      chainId,
      wallet,
      BASE_USDC,
      amount,
      [
        transferFromAction(settler, BASE_USDC, amount, maxUint256),
        hopAction(settler, hop, slip(hop.amountOut)),
        feeAction(BASE_WETH),
        unwrapAction(BASE_WETH),
      ],
      { recipient: wallet, buyToken: SETTLER_NATIVE, minAmountOut },
    );

    const ethAfter = await client(chainId).getBalance({ address: wallet });
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    // The approve tx also cost gas; bound the payout from below by the exec tx alone.
    expect(ethAfter - ethBefore + gasCost).toBeGreaterThanOrEqual(minAmountOut - parseEther("0.001"));
    expect((await balanceOf(chainId, BASE_WETH, OCTOCASH_FEE_WALLET)) - feeBefore).toBeGreaterThan(0n);
    expect(await client(chainId).getBalance({ address: settler })).toBe(0n);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    recordGas("Base native out: V3 + fee + unwrap + payout", receipt, [hop]);
  });

  test("two tokens transferred into Settler, then one execute, one burn", async () => {
    const wallet = await newWallet(chainId);
    const usdbcIn = parseUnits("800", 6);
    const wethIn = parseEther("0.25");
    await deal(chainId, BASE_USDBC, wallet, usdbcIn);
    await deal(chainId, BASE_WETH, wallet, wethIn);
    const curveHop = await mustQuote(chainId, curve4pool, BASE_USDBC, BASE_USDC, usdbcIn);
    const v3Hop = await mustQuote(chainId, v3, BASE_WETH, BASE_USDC, wethIn);

    // In production these three calls are one Safe MultiSend / atomic wallet batch: they run in
    // one block here, so the inputs never rest in Settler for another file's route to sweep.
    const transfers = (
      [
        [BASE_USDBC, usdbcIn],
        [BASE_WETH, wethIn],
      ] as const
    ).map(([token, amount]) => ({
      to: token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [settler, amount] }),
    }));
    const execute = {
      to: settler,
      data: executeCalldata(
        [
          hopAction(settler, curveHop, slip(curveHop.amountOut)),
          hopAction(settler, v3Hop, slip(v3Hop.amountOut)),
          feeAction(BASE_USDC),
          burnTo(chainId, wallet),
        ],
        { recipient: zeroAddress, buyToken: zeroAddress, minAmountOut: 0n },
      ),
    };
    const receipts = await sendInOneBlock(chainId, wallet, [...transfers, execute]);
    const receipt = receipts[receipts.length - 1];

    const all = burns(receipt.logs);
    expect(all).toHaveLength(1);
    expect(all[0].args.amount).toBeGreaterThanOrEqual(afterFee(slip(curveHop.amountOut) + slip(v3Hop.amountOut)) - 1n);
    for (const t of [BASE_WETH, BASE_USDBC, BASE_USDC]) {
      expect(await balanceOf(chainId, t, settler)).toBeLessThanOrEqual(1n);
    }
  });

  async function singleHopPayout(name: string, hop: QuotedHop) {
    const wallet = await newWallet(chainId);
    await deal(chainId, hop.tokenIn, wallet, hop.amountIn);
    const minAmountOut = afterFee(slip(hop.amountOut));
    const receipt = await execViaAllowanceHolder(
      chainId,
      wallet,
      hop.tokenIn,
      hop.amountIn,
      [
        transferFromAction(settler, hop.tokenIn, hop.amountIn, maxUint256),
        hopAction(settler, hop, slip(hop.amountOut)),
        feeAction(hop.tokenOut),
      ],
      { recipient: wallet, buyToken: hop.tokenOut, minAmountOut },
    );
    expect(received(receipt.logs, hop.tokenOut, wallet)).toBeGreaterThanOrEqual(minAmountOut);
    expect(await balanceOf(chainId, hop.tokenOut, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, hop.tokenIn, settler)).toBeLessThanOrEqual(1n);
    recordGas(name, receipt, [hop]);
  }

  test("PancakeSwap V3 hop", async () => {
    const hop = await mustQuote(
      chainId,
      { pancakeV3: SWAP_VENUES[chainId].pancakeV3 },
      BASE_WETH,
      BASE_USDC,
      parseEther("0.1"),
    );
    expect(hop.venue).toBe("pancake-v3");
    await singleHopPayout("Base PancakeSwap V3 WETH→USDC + fee + payout", hop);
  });

  test("Uniswap V2 hop", async () => {
    const hop = await mustQuote(
      chainId,
      { uniswapV2: SWAP_VENUES[chainId].uniswapV2 },
      BASE_WETH,
      BASE_USDC,
      parseEther("0.01"),
    );
    expect(hop.venue).toBe("uniswap-v2");
    await singleHopPayout("Base Uniswap V2 WETH→USDC + fee + payout", hop);
  });

  test("Uniswap V4 hop", async (ctx) => {
    const v4 = { uniswapV4: SWAP_VENUES[chainId].uniswapV4 };
    const pairs: [Address, Address, bigint][] = [
      [BASE_WETH, BASE_USDC, parseEther("0.1")],
      [BASE_USDC, BASE_WETH, parseUnits("300", 6)],
      [BASE_USDC, BASE_CBBTC, parseUnits("300", 6)],
      [BASE_CBBTC, BASE_USDC, 300_000n],
      [BASE_WETH, BASE_CBBTC, parseEther("0.1")],
      [BASE_USDC, BASE_USDT, parseUnits("300", 6)],
      [BASE_USDC, BASE_EURC, parseUnits("300", 6)],
    ];
    let hop: QuotedHop | null = null;
    for (const [a, b, amount] of pairs) {
      hop = await quoteOnly(chainId, v4, a, b, amount);
      // Native-ETH pools have their own tests below; this one covers WETH-currency pools.
      if (hop?.native) hop = null;
      if (hop) break;
    }
    if (!hop) {
      // Confirmed on-chain at Base blocks 67950120 and 67961927; the pool choice follows live quoting.
      const block = await client(chainId).getBlockNumber();
      ctx.skip(
        `no WETH-currency Uniswap V4 pool passed quoting at Base block ${block}; ` +
          "Base V4 liquidity sits in native-ETH pools (R5 follow-up)",
      );
      return;
    }
    expect(hop.venue).toBe("uniswap-v4");
    await singleHopPayout(`Base Uniswap V4 ${hop.fee}/${hop.tickSpacing} + fee + payout`, hop);
  });
});

describe("Settler routes through a native-ETH Uniswap V4 pool on a Base fork", () => {
  const chainId = base.id;
  const settler = PINNED_SETTLER[chainId];
  const v4Venue = SWAP_VENUES[chainId].uniswapV4 as NonNullable<ChainVenues["uniswapV4"]>;

  /** The native-ETH/USDC pool (hookless, among the configured fee tiers) with the most active liquidity. */
  async function deepestNativePool(): Promise<[number, number]> {
    let best: { pool: [number, number]; liquidity: bigint } | null = null;
    for (const [fee, tickSpacing] of v4Venue.pools) {
      const slot0 = v4Slot0(zeroAddress, BASE_USDC, fee, tickSpacing);
      const liquidityWord = await client(chainId).readContract({
        address: v4Venue.poolManager,
        abi: extsloadAbi,
        functionName: "extsload",
        args: [pad(numberToHex(BigInt(slot0) + 3n))],
      });
      const liquidity = BigInt(liquidityWord) & ((1n << 128n) - 1n);
      if (!best || liquidity > best.liquidity) best = { pool: [fee, tickSpacing], liquidity };
    }
    if (!best || best.liquidity === 0n) throw new Error("no native-ETH/USDC V4 pool with liquidity on Base");
    return best.pool;
  }

  /**
   * Quotes through that pool alone (both its WETH and native variants are offered; native must win).
   * Amounts stay small: the V4 reverse check allows a round trip only ~0.1% of price impact.
   */
  async function quoteDeepest(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<QuotedHop> {
    const pool = await deepestNativePool();
    const hop = await mustQuote(chainId, { uniswapV4: { ...v4Venue, pools: [pool] } }, tokenIn, tokenOut, amountIn);
    expect(hop).toMatchObject({ venue: "uniswap-v4", fee: pool[0], tickSpacing: pool[1] });
    return hop;
  }

  /**
   * The native-out hop through the deepest pool straight from the V4Quoter. Buying ETH, the pool's
   * WETH-currency twin can quote better and win in `quoteLegs`, so the native variant is quoted alone.
   */
  async function nativeOutHop(tokenIn: Address, amountIn: bigint): Promise<QuotedHop> {
    const [fee, tickSpacing] = await deepestNativePool();
    const zeroForOne = false; // native ETH (address 0) is currency0, and it is bought
    const { result } = await client(chainId).simulateContract({
      address: v4Venue.quoter,
      abi: v4QuoterAbi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          poolKey: { currency0: zeroAddress, currency1: tokenIn, fee, tickSpacing, hooks: zeroAddress },
          zeroForOne,
          exactAmount: amountIn,
          hookData: "0x",
        },
      ],
    });
    const [amountOut, gasUnits] = result;
    return {
      venue: "uniswap-v4",
      tokenIn,
      tokenOut: BASE_WETH,
      fee,
      tickSpacing,
      forkId: v4Venue.forkId,
      native: "out",
      amountIn,
      amountOut,
      gasUnits,
    };
  }

  /** A one-leg allowance-holder route step paying out to the wallet, built by the production encoder. */
  function routeStep(input: TokenAmount, hop: QuotedHop, nativeOut: boolean): TransactionStep {
    const outToken = nativeOut ? zeroAddress : hop.tokenOut;
    return {
      id: "route",
      type: "route",
      firstMoveFees: true,
      status: "pending",
      chainId,
      inputTokens: [input],
      outputToken: { ...input, token: outToken, amount: afterFee(hop.amountOut), symbol: "OUT", decimals: 18 },
      route: {
        mode: "allowance-holder",
        settler,
        legs: [
          {
            input,
            route: {
              chainId,
              tokenIn: input.token,
              tokenOut: outToken,
              amountIn: hop.amountIn,
              amountOut: hop.amountOut,
              hops: [hop],
              gasUnits: hop.gasUnits,
            },
          },
        ],
        outputToken: outToken,
        ending: { kind: "payout", recipient: input.walletAddress },
      },
    };
  }

  async function sendRoute(wallet: Address, step: TransactionStep) {
    const { calls, minOutput } = await buildRouteCalls(step, wallet);
    const receipts: TransactionReceipt[] = [];
    for (const call of calls) receipts.push(await send(chainId, wallet, call.to as Address, call.data as Hex, call.value ?? 0n));
    const gasPaid = receipts.reduce((sum, r) => sum + r.gasUsed * r.effectiveGasPrice, 0n);
    return { receipt: receipts[receipts.length - 1], minOutput, gasPaid };
  }

  const input = (token: Address, amount: bigint, wallet: Address): TokenAmount => ({
    token,
    amount,
    chainId,
    walletAddress: wallet,
    symbol: "IN",
    decimals: 18,
  });

  test("WETH → USDC: unwrap, sell ETH in the pool, exact fee, nothing left in Settler", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseEther("0.1");
    await deal(chainId, BASE_WETH, wallet, amount);
    const hop = await quoteDeepest(BASE_WETH, BASE_USDC, amount);
    expect(hop.native).toBe("in");
    const feeBefore = await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET);
    const usdcDust = await balanceOf(chainId, BASE_USDC, settler);
    const ethBefore = await client(chainId).getBalance({ address: settler });

    const { receipt, minOutput } = await sendRoute(wallet, routeStep(input(BASE_WETH, amount, wallet), hop, false));

    const out = received(receipt.logs, BASE_USDC, settler);
    expect(out).toBeGreaterThanOrEqual(slip(hop.amountOut));
    const fee = (await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET)) - feeBefore;
    expect(fee).toBe(((usdcDust + out - 1n) * FEE_PPM) / 1_000_000n);
    const paid = received(receipt.logs, BASE_USDC, wallet);
    expect(paid).toBeGreaterThanOrEqual(minOutput);
    expect(await balanceOf(chainId, BASE_USDC, wallet)).toBe(paid);
    expect(await balanceOf(chainId, BASE_WETH, wallet)).toBe(0n);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, BASE_USDC, settler)).toBeLessThanOrEqual(1n);
    expect(await client(chainId).getBalance({ address: settler })).toBeLessThanOrEqual(ethBefore);
    recordGas(`Base Uniswap V4 native ${hop.fee}/${hop.tickSpacing} WETH→USDC (unwrap, wrap, sweep)`, receipt, [hop]);
  });

  test("native ETH → USDC: msg.value sold directly in the pool, exact fee", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseEther("0.1");
    const hop = await quoteDeepest(zeroAddress, BASE_USDC, amount);
    expect(hop.native).toBe("in");
    const feeBefore = await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET);
    const usdcDust = await balanceOf(chainId, BASE_USDC, settler);
    const ethBefore = await client(chainId).getBalance({ address: settler });

    const { receipt, minOutput } = await sendRoute(wallet, routeStep(input(zeroAddress, amount, wallet), hop, false));

    const out = received(receipt.logs, BASE_USDC, settler);
    expect(out).toBeGreaterThanOrEqual(slip(hop.amountOut));
    const fee = (await balanceOf(chainId, BASE_USDC, OCTOCASH_FEE_WALLET)) - feeBefore;
    expect(fee).toBe(((usdcDust + out - 1n) * FEE_PPM) / 1_000_000n);
    expect(received(receipt.logs, BASE_USDC, wallet)).toBeGreaterThanOrEqual(minOutput);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, BASE_USDC, settler)).toBeLessThanOrEqual(1n);
    expect(await client(chainId).getBalance({ address: settler })).toBeLessThanOrEqual(ethBefore);
  });

  test("USDC → native ETH payout: buy ETH in the pool, wrap, exact fee in WETH, unwrap, pay out", async () => {
    const wallet = await newWallet(chainId);
    const amount = parseUnits("150", 6);
    await deal(chainId, BASE_USDC, wallet, amount);
    const hop = await nativeOutHop(BASE_USDC, amount);
    const feeBefore = await balanceOf(chainId, BASE_WETH, OCTOCASH_FEE_WALLET);
    const wethDust = await balanceOf(chainId, BASE_WETH, settler);
    const ethBefore = await client(chainId).getBalance({ address: wallet });

    const { receipt, minOutput, gasPaid } = await sendRoute(
      wallet,
      routeStep(input(BASE_USDC, amount, wallet), hop, true),
    );

    // The ETH the pool paid Settler was wrapped once (Deposit), then the fee came out of the WETH.
    const deposits = parseEventLogs({ abi: wethEventsAbi, eventName: "Deposit", logs: receipt.logs }).filter(
      (l) => l.address.toLowerCase() === BASE_WETH.toLowerCase() && l.args.dst.toLowerCase() === settler.toLowerCase(),
    );
    expect(deposits).toHaveLength(1);
    const bought = deposits[0].args.wad;
    expect(bought).toBeGreaterThanOrEqual(slip(hop.amountOut));
    const fee = (await balanceOf(chainId, BASE_WETH, OCTOCASH_FEE_WALLET)) - feeBefore;
    expect(fee).toBe(((wethDust + bought - 1n) * FEE_PPM) / 1_000_000n);
    // Settler unwrapped the rest and paid it out as native ETH.
    const withdrawals = parseEventLogs({ abi: wethEventsAbi, eventName: "Withdrawal", logs: receipt.logs }).filter(
      (l) => l.address.toLowerCase() === BASE_WETH.toLowerCase() && l.args.src.toLowerCase() === settler.toLowerCase(),
    );
    expect(withdrawals).toHaveLength(1);
    const paid = withdrawals[0].args.wad;
    // The unwrap spends all but the 1 wei Settler keeps.
    expect(paid).toBe(wethDust + bought - fee - 1n);
    expect(paid).toBeGreaterThanOrEqual(minOutput);
    expect((await client(chainId).getBalance({ address: wallet })) - ethBefore + gasPaid).toBe(paid);
    expect(await balanceOf(chainId, BASE_WETH, settler)).toBeLessThanOrEqual(1n);
    expect(await balanceOf(chainId, BASE_USDC, settler)).toBeLessThanOrEqual(1n);
  });
});

/** Runs a findBestRoute route through AllowanceHolder, paying the output to the wallet. */
async function bestRoutePayout(chainId: number, name: string, tokenIn: Address, tokenOut: Address, amount: bigint) {
  const settler = PINNED_SETTLER[chainId];
  const wallet = await newWallet(chainId);
  await deal(chainId, tokenIn, wallet, amount);
  const blockNumber = await client(chainId).getBlockNumber();
  const route = await findBestRoute(
    { chainId, tokenIn, tokenOut, amountIn: amount },
    { maxFeePerGas: 0n, blockNumber },
  );
  if (!route) throw new Error(`no route ${tokenIn} -> ${tokenOut}`);
  const input = { chainId, walletAddress: wallet, token: tokenIn, amount, symbol: "IN", decimals: tokenIn === USDC[chainId] ? 6 : 18 };
  const { calls, minOutput } = await buildRouteCalls({
    id: "payout",
    type: "route",
    firstMoveFees: true,
    chainId,
    status: "pending",
    inputTokens: [input],
    outputToken: { ...input, token: tokenOut, amount: netRouteOutput(route), symbol: "OUT", decimals: 6 },
    route: {
      mode: "allowance-holder",
      settler,
      legs: [{ input, route }],
      outputToken: tokenOut,
      ending: { kind: "payout", recipient: wallet },
    },
  }, wallet);
  const receipts: TransactionReceipt[] = [];
  for (const call of calls) receipts.push(await send(chainId, wallet, call.to as Address, call.data as Hex, call.value ?? 0n));
  const receipt = receipts[receipts.length - 1];
  expect(received(receipt.logs, tokenOut, wallet)).toBeGreaterThanOrEqual(minOutput);
  if (tokenIn === USDC[chainId]) {
    const fee = received(receipt.logs, tokenIn, OCTOCASH_FEE_WALLET);
    const expected = (amount * FEE_PPM) / 1_000_000n;
    expect(fee === expected || fee === expected - 1n).toBe(true);
    expect(received(receipt.logs, tokenOut, OCTOCASH_FEE_WALLET)).toBe(0n);
  }
  expect(await balanceOf(chainId, tokenOut, settler)).toBeLessThanOrEqual(1n);
  const venues = route.hops.map((h) => h.venue).join(" → ");
  if (route.hops.length === 1) recordGas(`${name} via ${venues}`, receipt, route.hops);
  return route;
}

async function curvePoolPayout(chainId: number, pool: CurvePool) {
  const [tokenIn, tokenOut] = pool.coins;
  const decimals = await client(chainId).readContract({ address: tokenIn, abi: erc20Abi, functionName: "decimals" });
  const amount = 1000n * 10n ** BigInt(decimals);
  const hop = await mustQuote(chainId, { curvePools: [pool] }, tokenIn, tokenOut, amount);
  expect(hop.venue).toBe("curve");
  expect(hop.pool).toBe(pool.address);

  const settler = PINNED_SETTLER[chainId];
  const wallet = await newWallet(chainId);
  await deal(chainId, tokenIn, wallet, amount);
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
  expect(received(receipt.logs, tokenOut, wallet)).toBeGreaterThanOrEqual(minAmountOut);
  expect(await balanceOf(chainId, tokenOut, settler)).toBeLessThanOrEqual(1n);
  recordGas(`chain ${chainId} Curve ${pool.label}`, receipt, [hop]);
}

describe("Settler routes on an Ethereum fork", () => {
  const chainId = mainnet.id;

  test("the registry still points at the pinned Settler", async () => {
    expect(await getLiveSettler(chainId)).toBe(PINNED_SETTLER[chainId]);
  });

  test.skipIf(isQuick).each(SWAP_VENUES[chainId].curvePools.map((p) => [p.label, p] as const))("Curve %s", async (_, pool) => {
    await curvePoolPayout(chainId, pool);
  });

  test("USDC→USDT through findBestRoute", async () => {
    await bestRoutePayout(chainId, "Ethereum USDC→USDT", USDC[chainId], MAINNET_USDT, parseUnits("2000", 6));
  });

  test("DAI→USDC through findBestRoute", async () => {
    await bestRoutePayout(chainId, "Ethereum DAI→USDC", MAINNET_DAI, USDC[chainId], parseUnits("2000", 18));
  });
});

describe("Settler routes on an Optimism fork", () => {
  const chainId = optimism.id;

  test("the registry still points at the pinned Settler", async () => {
    expect(await getLiveSettler(chainId)).toBe(PINNED_SETTLER[chainId]);
  });

  // Optimism has no curated Curve pool today; any added later is exercised here.
  test.skipIf(isQuick).each(SWAP_VENUES[chainId].curvePools.map((p) => [p.label, p] as const))("Curve %s", async (_, pool) => {
    await curvePoolPayout(chainId, pool);
  });

  test("WETH→USDC through findBestRoute", async () => {
    await bestRoutePayout(
      chainId,
      "Optimism WETH→USDC",
      SWAP_VENUES[chainId].wrappedNative,
      USDC[chainId],
      parseEther("0.2"),
    );
  });
});
