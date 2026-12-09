import {
  type Address,
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  numberToHex,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  parseUnits,
  publicActions,
  walletActions,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base, optimism } from "viem/chains";
import { afterAll, describe, expect, test, vi } from "vitest";
import { SWAP_VENUES } from "../../app/data/swap-venues";
import { USDC } from "../../app/data/token-contracts";
import type { PlanArtifacts } from "../../app/lib/gas-estimation";
import type { DestinationToken, TokenAmount } from "../../app/lib/types";
import { getTestClients } from "../integration-global-setup";

// Verified at pinned blocks mainnet 26590316, Optimism 160596295, Base 68004959 (FORK_BLOCK_1 /
// FORK_BLOCK_10 / FORK_BLOCK_8453): cold 64, warm 45 routing eth_calls. At mainnet 26591476,
// Optimism 160603301, Base 68075020: cold 73, warm 51 before pool lookups shared the search's
// block, cold 69, warm 51 after; cold 73, warm 53 once native-ETH V4 pools were looked up and
// quoted too (current).

// eth_call requests per chain through `getPublicClient`, and those issued while routing runs.
const rpc = vi.hoisted(() => ({ ethCalls: new Map<number, number>(), routing: 0 }));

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

// Routing's eth_calls: everything on the source chain while planning races the tokens.
vi.mock("../../app/lib/swap-race", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/swap-race")>();
  return {
    ...original,
    raceTokens: async (...args: Parameters<typeof original.raceTokens>) => {
      const chainId = args[1].chainId;
      const before = rpc.ethCalls.get(chainId) ?? 0;
      try {
        return await original.raceTokens(...args);
      } finally {
        rpc.routing += (rpc.ethCalls.get(chainId) ?? 0) - before;
      }
    },
  };
});

// Delora is an external API and has no route here, so own routes decide every token.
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
      throw new Error("Delora must not execute in this test");
    }),
  };
});
vi.mock("../../app/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/lib/api/delora")>()),
  fetchDeloraPrices: vi.fn(async () => new Map()),
}));
vi.mock("../../app/lib/cctp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/lib/cctp")>()),
  getBridgeFee: vi.fn(async (amount: bigint, src: number, dst: number) => (src === dst ? 0n : amount / 10_000n)),
}));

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

import { planConsolidation } from "../../app/lib/planning";
import { getPublicClient } from "../../app/lib/public-client";
import { __resetQuoteCache } from "../../app/lib/routing/multicall";
import { __resetPoolCache } from "../../app/lib/routing/pools";
import { __resetPriceProbeCache } from "../../app/lib/routing/search";
import { __resetSettlerGuard } from "../../app/lib/routing/settler-guard";

const COLD_BUDGET = 100;
const WARM_BUDGET = 60;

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

const wethAbi = parseAbi(["function deposit() payable"]);
const balanceOf = (chainId: number, token: Address, who: Address) =>
  client(chainId).readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });

/** Gives `to` exactly `amount` of `token`: a storage write, or `deposit()` for wrapped native. */
async function deal(chainId: number, token: Address, to: Address, amount: bigint): Promise<void> {
  const c = client(chainId);
  if (token.toLowerCase() === SWAP_VENUES[chainId].wrappedNative.toLowerCase()) {
    const data = encodeFunctionData({ abi: wethAbi, functionName: "deposit" });
    const hash = await c.sendTransaction({ account: to, to: token, data, value: amount, chain: c.chain });
    expect((await c.waitForTransactionReceipt({ hash })).status).toBe("success");
    return;
  }
  for (let slot = 0n; slot < 64n; slot++) {
    for (const index of [
      keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, slot])),
      keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [slot, to])),
    ]) {
      const old = await c.getStorageAt({ address: token, slot: index });
      await c.setStorageAt({ address: token, index, value: pad(numberToHex(amount)) });
      if ((await balanceOf(chainId, token, to)) === amount) return;
      await c.setStorageAt({ address: token, index, value: old ?? pad("0x0") });
    }
  }
  throw new Error(`no balance slot found for ${token} on chain ${chainId}`);
}

// Majors, stables and three long-tail tokens on Base.
const TOKENS: { symbol: string; address: Address; decimals: number; amount: string }[] = [
  { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, amount: "0.5" },
  { symbol: "cbBTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, amount: "0.01" },
  { symbol: "cbETH", address: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", decimals: 18, amount: "0.5" },
  { symbol: "wstETH", address: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", decimals: 18, amount: "0.5" },
  { symbol: "USDbC", address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", decimals: 6, amount: "1000" },
  { symbol: "DAI", address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18, amount: "1000" },
  { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6, amount: "1000" },
  { symbol: "AERO", address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", decimals: 18, amount: "1000" },
  { symbol: "DEGEN", address: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", decimals: 18, amount: "100000" },
  { symbol: "BRETT", address: "0x532f27101965dd16442E59d40670FaF5eBB142E4", decimals: 18, amount: "10000" },
];

const measured: string[] = [];
afterAll(() => {
  // console.log is silenced by test/setup.ts; console.info is the measurement output.
  if (measured.length > 0) console.info(["Routing eth_calls (10-token Base plan):", ...measured].join("\n  "));
});

/** Plans the sources and returns the eth_calls routing issued, logging the whole plan's Base count too. */
async function measurePlan(label: string, sources: TokenAmount[], destination: DestinationToken) {
  const before = rpc.ethCalls.get(base.id) ?? 0;
  rpc.routing = 0;
  await planConsolidation(sources, destination, [destination.walletAddress]);
  const total = (rpc.ethCalls.get(base.id) ?? 0) - before;
  const providers = planned.artifacts?.routeDecisions.map((d) => d.provider).join(",");
  measured.push(`${label}: routing=${rpc.routing} plan=${total} providers=${providers}`);
  return { routing: rpc.routing, providers: planned.artifacts?.routeDecisions.map((d) => d.provider) ?? [] };
}

describe("RPC budget for route search", () => {
  test("a 10-token Base plan stays within ~10 eth_calls per token", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()).address;
    await client(base.id).setBalance({ address: wallet, value: parseEther("10") });
    await client(optimism.id).setBalance({ address: wallet, value: parseEther("10") });
    const sources: TokenAmount[] = [];
    for (const t of TOKENS) {
      const amount = parseUnits(t.amount, t.decimals);
      await deal(base.id, t.address, wallet, amount);
      sources.push({
        token: t.address,
        amount,
        chainId: base.id,
        walletAddress: wallet,
        symbol: t.symbol,
        decimals: t.decimals,
      });
    }
    const destination: DestinationToken = {
      token: USDC[optimism.id],
      chainId: optimism.id,
      walletAddress: wallet,
      symbol: "USDC",
      decimals: 6,
    };

    __resetPoolCache();
    __resetQuoteCache();
    __resetPriceProbeCache();
    __resetSettlerGuard();
    const cold = await measurePlan("cold", sources, destination);

    // A new block: quotes and price probes are stale, pool existence stays cached. Reading the block
    // number uncached makes routing (which shares the client's 4s block-number cache) see it.
    await client(base.id).mine({ blocks: 1 });
    await getPublicClient(base.id).getBlockNumber({ cacheTime: 0 });
    const warm = await measurePlan("warm", sources, destination);

    // Every token was actually routed by our router, so the counts cover a full search each.
    expect(cold.providers).toEqual(TOKENS.map(() => "own"));
    expect(warm.providers).toEqual(TOKENS.map(() => "own"));
    expect(cold.routing).toBeLessThanOrEqual(COLD_BUDGET);
    expect(warm.routing).toBeLessThanOrEqual(WARM_BUDGET);
  });
});
