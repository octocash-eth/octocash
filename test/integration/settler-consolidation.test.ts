import {
  type Account,
  type Address,
  type Chain,
  createTestClient,
  createWalletClient,
  custom,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type HttpTransport,
  http,
  keccak256,
  type Log,
  numberToHex,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  publicActions,
  type TransactionReceipt,
  type WalletClient,
  walletActions,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base, mainnet, optimism } from "viem/chains";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { tokenMessenger } from "../../app/data/cctp-contracts";
import { OCTOCASH_FEE_WALLET, OCTOCASH_ROUTE_FEE_PPM, PINNED_SETTLER, PPM } from "../../app/data/settler";
import { SWAP_VENUES } from "../../app/data/swap-venues";
import { USDC } from "../../app/data/token-contracts";
import type { Attestation } from "../../app/lib/cctp";
import type { PlanArtifacts } from "../../app/lib/gas-estimation";
import type { ConsolidationState, DestinationToken, TokenAmount, TransactionStep } from "../../app/lib/types";
import { getTestClients } from "../integration-global-setup";
import { consumeGenerator } from "../test-helpers";

// Verified passing at pinned blocks mainnet 26590316, Optimism 160596295, Base 68004959
// (FORK_BLOCK_1 / FORK_BLOCK_10 / FORK_BLOCK_8453); the tests also run at the latest blocks.

// eth_call requests per chain through `getPublicClient`, for the RPC-budget log in afterAll.
const rpc = vi.hoisted(() => ({ ethCalls: new Map<number, number>() }));

// Planning, quoting, the Settler guard, gas reads and the executor's sends all go through
// `getPublicClient`; point it at the forks so routes are quoted on the state they execute on.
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
        const transport = http(publicClient.transport.url, {
          timeout: 300_000,
          onFetchRequest: async (request) => {
            const body = await request.clone().json();
            const n = (Array.isArray(body) ? body : [body]).filter((b) => b.method === "eth_call").length;
            rpc.ethCalls.set(chainId, (rpc.ethCalls.get(chainId) ?? 0) + n);
          },
        });
        c = createPublicClient({ chain: publicClient.chain, transport }) as PublicClient;
        clients.set(chainId, c);
      }
      return c;
    },
  };
});

// Delora is an external API. Each test sets `deloraQuote`; the default is "no route", so own
// routes win deterministically. Delora must never execute in these plans.
const delora = vi.hoisted(() => ({
  quote: undefined as
    | undefined
    | ((input: TokenAmount[], target: Omit<TokenAmount, "amount">) => Promise<{ output: TokenAmount; legs: [] }>),
}));
vi.mock("../../app/lib/delora", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/delora")>();
  const quoteWithLegs = async (input: TokenAmount | TokenAmount[], target: Omit<TokenAmount, "amount">) => {
    const inputs = Array.isArray(input) ? input : [input];
    if (!delora.quote) throw new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available");
    return delora.quote(inputs, target);
  };
  return {
    ...original,
    getSwapQuoteWithLegs: vi.fn(quoteWithLegs),
    getSwapQuote: vi.fn(async (input: TokenAmount | TokenAmount[], target: Omit<TokenAmount, "amount">) => {
      return (await quoteWithLegs(input, target)).output;
    }),
    executeDeloraSwap: vi.fn(async () => {
      throw new Error("Delora must not execute in an own-route plan");
    }),
  };
});
vi.mock("../../app/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/lib/api/delora")>()),
  // No prices: gas never moves the race, outputs alone decide it.
  fetchDeloraPrices: vi.fn(async () => new Map()),
}));

// Circle: a fixed 1 bps fast-transfer fee, attestations decoded from the fork's real burns, and a
// claim that sends nothing (a fork can't hold a real attestation).
const CCTP_FEE_BPS = 1n;
const circleFee = (amount: bigint) => (amount * CCTP_FEE_BPS) / 10_000n;
vi.mock("../../app/lib/cctp", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/cctp")>();
  const { getPublicClient } = await import("../../app/lib/public-client");
  const { parseAbi, parseEventLogs } = await import("viem");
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
    executeCCTPMint: vi.fn(async () => [`0x${"ab".repeat(32)}`, []]),
  };
});

// Keeps the last plan's artifacts (route decisions) for assertions.
const planned = vi.hoisted(() => ({ artifacts: undefined as PlanArtifacts | undefined }));
vi.mock("../../app/lib/gas-estimation", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/gas-estimation")>();
  return {
    ...original,
    emptyPlanArtifacts: () => {
      planned.artifacts = original.emptyPlanArtifacts();
      return planned.artifacts;
    },
  };
});

import { executeConsolidationPlan } from "../../app/lib/execution";
import { fetchMaxFeePerGas } from "../../app/lib/gas-estimation";
import { planConsolidation } from "../../app/lib/planning";
import { getOwnQuote } from "../../app/lib/routing";

const BASE_WETH: Address = "0x4200000000000000000000000000000000000006";
const BASE_USDBC: Address = "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA";
const MAINNET_USDT: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

const SLIPPAGE_BPS = 50n; // SLIPPAGE_LIMIT
const withSlippage = (x: bigint) => (x * (10_000n - SLIPPAGE_BPS)) / 10_000n;
const routeFee = (out: bigint) => (out * OCTOCASH_ROUTE_FEE_PPM) / PPM;

const tmAbi = parseAbi([
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
]);
const wethAbi = parseAbi(["function deposit() payable"]);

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

const balanceOf = (chainId: number, token: Address, who: Address, blockNumber?: bigint) =>
  client(chainId).readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber });

/** A fresh EOA (autoImpersonate is on) with gas money on every given chain. */
async function newWallet(chainIds: number[]): Promise<Address> {
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  for (const chainId of chainIds) await client(chainId).setBalance({ address: wallet, value: parseEther("10") });
  return wallet;
}

// Balance mapping slot per token, found once by probing (Solidity and Vyper key orders).
const balanceSlots = new Map<string, (holder: Address) => Hex>();

function slotCandidates(slot: number): ((holder: Address) => Hex)[] {
  const s = BigInt(slot);
  return [
    (holder) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, s])),
    (holder) => keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [s, holder])),
  ];
}

/** Gives `to` exactly `amount` of `token`: a storage write, or `deposit()` for wrapped native. */
async function deal(chainId: number, token: Address, to: Address, amount: bigint): Promise<void> {
  const c = client(chainId);
  if (token.toLowerCase() === SWAP_VENUES[chainId].wrappedNative.toLowerCase()) {
    const data = encodeFunctionData({ abi: wethAbi, functionName: "deposit" });
    const hash = await c.sendTransaction({ account: to, to: token, data, value: amount, chain: c.chain });
    expect((await c.waitForTransactionReceipt({ hash })).status).toBe("success");
    return;
  }
  const key = `${chainId}:${token.toLowerCase()}`;
  const known = balanceSlots.get(key);
  const candidates = known ? [known] : Array.from({ length: 64 }, (_, i) => slotCandidates(i)).flat();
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

/**
 * The connected wallet as the executor sees it: an injected-style provider that follows
 * `wallet_switchEthereumChain` and forwards everything else to that chain's fork.
 */
function forkWallet(address: Address, startChainId: number): WalletClient<HttpTransport, Chain, Account> {
  let chainId = startChainId;
  const transport = custom({
    async request({ method, params }) {
      if (method === "wallet_switchEthereumChain") {
        chainId = Number((params as [{ chainId: Hex }])[0].chainId);
        return null;
      }
      if (method === "eth_chainId") return numberToHex(chainId);
      return client(chainId).request({ method, params } as never);
    },
  });
  const chain = [mainnet, optimism, base].find((c) => c.id === startChainId);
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

const usdc = (chainId: number, walletAddress: Address): DestinationToken => ({
  token: USDC[chainId],
  chainId,
  walletAddress,
  symbol: "USDC",
  decimals: 6,
});

const ethCallLog: string[] = [];
/** Runs `fn` and records the eth_calls it made per chain under `label`. */
async function countEthCalls<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const before = new Map(rpc.ethCalls);
  const result = await fn();
  const counts = [...rpc.ethCalls].map(([chainId, n]) => `${chainId}=${n - (before.get(chainId) ?? 0)}`);
  ethCallLog.push(`${label}: ${counts.join(" ")}`);
  return result;
}

afterAll(() => {
  // console.log is silenced by test/setup.ts; console.info is the measurement output.
  if (ethCallLog.length > 0) console.info(["eth_call per chain (getPublicClient):", ...ethCallLog].join("\n  "));
});

async function execute(plan: TransactionStep[], sourceTokens: TokenAmount[], destinationToken: DestinationToken) {
  const state: ConsolidationState = {
    id: `settler-e2e-${Date.now()}`,
    plan,
    currentStepIndex: 0,
    status: "ready",
    results: {},
    sourceTokens,
    destinationToken,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const wallet = forkWallet(sourceTokens[0].walletAddress, sourceTokens[0].chainId);
  const { finalValue } = await consumeGenerator(executeConsolidationPlan(state, wallet));
  const failed = finalValue.plan.find((s) => s.status === "failed");
  expect(failed?.error, `step ${failed?.id} (${failed?.type}) failed`).toBeUndefined();
  expect(finalValue.status).toBe("completed");
  return finalValue;
}

const routeSteps = (plan: TransactionStep[]) => plan.filter((s) => s.type === "route");

/** Every token a route step moves through Settler: its inputs and every hop's tokens. */
function touchedTokens(steps: TransactionStep[]): Address[] {
  const all = steps.flatMap((s) =>
    (s.route?.legs ?? []).flatMap((l) => [l.input.token, ...l.route.hops.flatMap((h) => [h.tokenIn, h.tokenOut])]),
  );
  return [...new Set(all.map((a) => a.toLowerCase() as Address))];
}

/** Amount of `token` transferred to `to` within the logs. */
function received(logs: Log[], tokenAddress: Address, to: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter(
      (l) => l.address.toLowerCase() === tokenAddress.toLowerCase() && l.args.to.toLowerCase() === to.toLowerCase(),
    )
    .reduce((s, l) => s + l.args.value, 0n);
}

/**
 * Checks one executed route transaction: its swap output (what reached Settler) and the fee
 * wallet's balance change across exactly that block, which must be 0.1% of the output ±1 wei.
 * Anvil mines one transaction per block, so the block delta is this route's fee alone.
 */
async function checkRouteFee(chainId: number, receipt: TransactionReceipt, outToken: Address) {
  const settler = PINNED_SETTLER[chainId];
  const out = received(receipt.logs, outToken, settler);
  expect(out).toBeGreaterThan(0n);
  const feeBefore = await balanceOf(chainId, outToken, OCTOCASH_FEE_WALLET, receipt.blockNumber - 1n);
  const feeAfter = await balanceOf(chainId, outToken, OCTOCASH_FEE_WALLET, receipt.blockNumber);
  const fee = feeAfter - feeBefore;
  const expected = routeFee(out);
  expect(fee >= expected - 1n && fee <= expected + 1n, `fee ${fee} vs 0.1% of ${out} = ${expected}`).toBe(true);
  return { out, fee };
}

async function expectNoSettlerLeftovers(chainId: number, steps: TransactionStep[]) {
  const settler = PINNED_SETTLER[chainId];
  for (const t of touchedTokens(steps)) {
    expect(await balanceOf(chainId, t, settler), `Settler leftover of ${t}`).toBeLessThanOrEqual(1n);
  }
}

beforeEach(() => {
  delora.quote = undefined;
  planned.artifacts = undefined;
});

describe("Settler consolidation on forks", () => {
  test("EOA: WETH + USDbC on Base to USDC on Optimism", async () => {
    const wallet = await newWallet([base.id, optimism.id]);
    const wethIn = parseEther("0.5");
    const usdbcIn = parseUnits("1000", 6);
    await deal(base.id, BASE_WETH, wallet, wethIn);
    await deal(base.id, BASE_USDBC, wallet, usdbcIn);
    const sources = [
      token(base.id, BASE_WETH, wethIn, wallet, "WETH", 18),
      token(base.id, BASE_USDBC, usdbcIn, wallet, "USDbC", 6),
    ];
    const destination = usdc(optimism.id, wallet);

    const plan = await countEthCalls("Base→Optimism plan", () => planConsolidation(sources, destination, [wallet]));

    const routes = routeSteps(plan);
    expect(routes).toHaveLength(2);
    expect(plan.filter((s) => s.type === "swap" || s.type === "bridge")).toHaveLength(0);
    for (const step of routes) {
      expect(step.chainId).toBe(base.id);
      expect(step.route).toMatchObject({
        mode: "allowance-holder",
        settler: PINNED_SETTLER[base.id],
        outputToken: USDC[base.id],
        ending: { kind: "burn", destinationChainId: optimism.id, mintRecipient: wallet },
      });
    }
    const attestation = plan.find((s) => s.type === "attestation");
    expect(attestation?.inputTokens.map((t) => t.provenance).sort()).toEqual(routes.map((s) => s.id).sort());
    expect(planned.artifacts?.routeDecisions.map((d) => d.provider)).toEqual(["own", "own"]);

    const done = await countEthCalls("Base→Optimism execution", () => execute(plan, sources, destination));

    let burnedNet = 0n;
    for (const step of routes) {
      const result = done.results[step.id];
      const receipt = await client(base.id).getTransactionReceipt({ hash: result.transactionHash as Hex });
      const { out, fee } = await checkRouteFee(base.id, receipt, USDC[base.id]);
      const burnsInTx = parseEventLogs({ abi: tmAbi, eventName: "DepositForBurn", logs: receipt.logs }).filter(
        (l) => l.address.toLowerCase() === tokenMessenger[base.id].toLowerCase(),
      );
      expect(burnsInTx).toHaveLength(1);
      const [burn] = burnsInTx;
      // Settler spends its balance less 1 wei of dust, so the burn is the post-fee output
      // corrected by the dust held before and after the block.
      const settler = PINNED_SETTLER[base.id];
      const dustBefore = await balanceOf(base.id, USDC[base.id], settler, receipt.blockNumber - 1n);
      const dustAfter = await balanceOf(base.id, USDC[base.id], settler, receipt.blockNumber);
      expect(burn.args.amount).toBe(dustBefore + out - fee - dustAfter);
      expect(burn.args.mintRecipient).toBe(pad(wallet).toLowerCase());
      // actualOutput of a burn is net of Circle's fee.
      expect(result.actualOutput?.amount).toBe(burn.args.amount - circleFee(burn.args.amount));
      burnedNet += burn.args.amount - circleFee(burn.args.amount);
    }
    // The attestation saw both burns.
    expect(attestation && done.results[attestation.id].actualOutput?.amount).toBe(burnedNet);
    const claim = plan.find((s) => s.type === "claim");
    expect(claim && done.results[claim.id].status).toBe("success");

    await expectNoSettlerLeftovers(base.id, routes);
    expect(await balanceOf(base.id, BASE_WETH, wallet)).toBe(0n);
    expect(await balanceOf(base.id, BASE_USDBC, wallet)).toBe(0n);
  });

  test("EOA: same-chain consolidation on Base to USDC", async () => {
    const wallet = await newWallet([base.id]);
    const wethIn = parseEther("0.3");
    const usdbcIn = parseUnits("500", 6);
    await deal(base.id, BASE_WETH, wallet, wethIn);
    await deal(base.id, BASE_USDBC, wallet, usdbcIn);
    const sources = [
      token(base.id, BASE_WETH, wethIn, wallet, "WETH", 18),
      token(base.id, BASE_USDBC, usdbcIn, wallet, "USDbC", 6),
    ];
    const destination = usdc(base.id, wallet);

    const plan = await countEthCalls("Base same-chain plan", () => planConsolidation(sources, destination, [wallet]));

    expect(plan.map((s) => s.type)).toEqual(["route", "route"]);
    for (const step of plan) {
      expect(step.route).toMatchObject({
        mode: "allowance-holder",
        outputToken: USDC[base.id],
        ending: { kind: "payout", recipient: wallet },
      });
    }
    const plannedMinimum = plan.reduce((sum, s) => sum + withSlippage(s.outputToken.amount), 0n);
    const before = await balanceOf(base.id, USDC[base.id], wallet);

    const done = await execute(plan, sources, destination);

    for (const step of plan) {
      const receipt = await client(base.id).getTransactionReceipt({
        hash: done.results[step.id].transactionHash as Hex,
      });
      await checkRouteFee(base.id, receipt, USDC[base.id]);
    }
    const gained = (await balanceOf(base.id, USDC[base.id], wallet)) - before;
    expect(gained).toBeGreaterThanOrEqual(plannedMinimum);
    await expectNoSettlerLeftovers(base.id, plan);
  });

  test("stable to stable on Ethereum picks Curve and beats Delora's quote", async () => {
    const wallet = await newWallet([mainnet.id]);
    const amount = parseUnits("2000", 6);
    await deal(mainnet.id, MAINNET_USDT, wallet, amount);
    const source = token(mainnet.id, MAINNET_USDT, amount, wallet, "USDT", 6);
    const destination = usdc(mainnet.id, wallet);

    // Delora quotes 0.25% under our router's real (pre-fee) output.
    const own = await getOwnQuote(source, destination, { maxFeePerGas: await fetchMaxFeePerGas(mainnet.id) });
    if (!own) throw new Error("no own route USDT -> USDC on the mainnet fork");
    const deloraAmount = (own.route.amountOut * 9975n) / 10_000n;
    delora.quote = async (_inputs, target) => ({
      output: { ...target, chainId: mainnet.id, walletAddress: wallet, amount: deloraAmount },
      legs: [],
    });

    const plan = await countEthCalls("Ethereum USDT→USDC plan", () =>
      planConsolidation([source], destination, [wallet]),
    );

    const decision = planned.artifacts?.routeDecisions[0];
    expect(decision?.provider).toBe("own");
    expect(decision?.deloraOut).toBe(deloraAmount);
    expect(plan.map((s) => s.type)).toEqual(["route"]);
    const [step] = plan;
    expect(step.route?.legs[0].route.hops.map((h) => h.venue)).toEqual(["curve"]);
    expect(step.outputToken.amount).toBeGreaterThan(deloraAmount);
    const plannedMinimum = withSlippage(step.outputToken.amount);
    const before = await balanceOf(mainnet.id, USDC[mainnet.id], wallet);

    const done = await execute(plan, [source], destination);

    const receipt = await client(mainnet.id).getTransactionReceipt({
      hash: done.results[step.id].transactionHash as Hex,
    });
    await checkRouteFee(mainnet.id, receipt, USDC[mainnet.id]);
    expect((await balanceOf(mainnet.id, USDC[mainnet.id], wallet)) - before).toBeGreaterThanOrEqual(plannedMinimum);
    await expectNoSettlerLeftovers(mainnet.id, plan);
  });
});
