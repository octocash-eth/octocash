import { type Address, erc20Abi, type Log, type PublicClient, parseEther, parseEventLogs, parseUnits } from "viem";
import { base } from "viem/chains";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { OCTOCASH_FEE_WALLET, OCTOCASH_ROUTE_FEE_PPM, PINNED_SETTLER, PPM } from "../../app/data/settler";
import { USDC } from "../../app/data/token-contracts";
import type { AccountsMap, SmartAccount } from "../../app/lib/accounts";
import type { PlanArtifacts } from "../../app/lib/gas-estimation";
import type { DestinationToken, TokenAmount, TransactionStep } from "../../app/lib/types";
import { balanceOf, deal, forkClient, fund, sendInOneBlock } from "../settler-fork";

// End to end proof of the atomic shape (Safes and atomic smart wallets) on a Base fork: the plan's
// atomic route step is built with `buildRouteCalls` and its transfers into Settler and the
// Settler `execute` run in ONE block, as a Safe MultiSend or a wallet batch would. One leg routes
// through WETH while another leg's input is WETH, so the legs must be ordered for both to fill.
// Verified at pinned block Base FORK_BLOCK_8453 (value in the fix report); also runs at the latest block.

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

// Delora is an external API: no route, so our routes win and the group stays one atomic step.
vi.mock("../../app/lib/delora", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/lib/delora")>();
  const noRoute = async () => {
    throw new Error("ExternalAPIError: NO_AVAILABLE_QUOTES: No adapters available");
  };
  return { ...original, getSwapQuoteWithLegs: vi.fn(noRoute), getSwapQuote: vi.fn(noRoute) };
});
vi.mock("../../app/lib/api/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/lib/api/delora")>()),
  fetchDeloraPrices: vi.fn(async () => new Map()),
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
import { buildRouteCalls } from "../../app/lib/routing";

const BASE_WETH: Address = "0x4200000000000000000000000000000000000006";
// DEGEN's liquidity sits in its WETH pools, so its route is DEGEN -> WETH -> USDC.
const BASE_DEGEN: Address = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";

const routeFee = (out: bigint) => (out * OCTOCASH_ROUTE_FEE_PPM) / PPM;
const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

function received(logs: Log[], token: Address, to: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter((l) => same(l.address, token) && same(l.args.to, to))
    .reduce((s, l) => s + l.args.value, 0n);
}

/** An atomic smart wallet on Base: contract code (so planning treats it as deployed), impersonated. */
async function newSmartWallet(): Promise<{ wallet: Address; accounts: AccountsMap }> {
  const wallet = `0x5a7e${Date.now().toString(16).padStart(36, "0")}` as Address;
  await fund(base.id, wallet);
  await forkClient(base.id).setCode({ address: wallet, bytecode: "0x00" });
  const account: SmartAccount = {
    kind: "smart",
    address: wallet,
    deployments: { [base.id]: { chainId: base.id, atomic: "supported" } },
    fetchedAt: Date.now(),
  };
  return { wallet, accounts: new Map([[wallet.toLowerCase(), account]]) };
}

const token = (address: Address, amount: bigint, wallet: Address, symbol: string, decimals: number): TokenAmount => ({
  token: address,
  amount,
  chainId: base.id,
  walletAddress: wallet,
  symbol,
  decimals,
});

beforeEach(() => {
  planned.artifacts = undefined;
});

describe("atomic Settler route on a Base fork", () => {
  test("WETH plus a token routed through WETH consolidate in one block", async () => {
    const chainId = base.id;
    const settler = PINNED_SETTLER[chainId];
    const usdc = USDC[chainId];
    const { wallet, accounts } = await newSmartWallet();
    const wethIn = parseEther("0.2");
    const degenIn = parseUnits("200000", 18);
    await deal(chainId, BASE_WETH, wallet, wethIn);
    await deal(chainId, BASE_DEGEN, wallet, degenIn);
    // DEGEN first: in this order the legs would hand DEGEN's WETH hop the WETH leg's input.
    const sources = [token(BASE_DEGEN, degenIn, wallet, "DEGEN", 18), token(BASE_WETH, wethIn, wallet, "WETH", 18)];
    const destination: DestinationToken = { token: usdc, chainId, walletAddress: wallet, symbol: "USDC", decimals: 6 };

    const plan = await planConsolidation(sources, destination, [wallet], undefined, accounts);

    const routes = plan.filter((s) => s.type === "route");
    expect(plan.map((s) => s.type)).toEqual(["route"]);
    const [step] = routes as [TransactionStep];
    expect(step.route).toMatchObject({
      mode: "atomic",
      settler,
      outputToken: usdc,
      ending: { kind: "payout", recipient: wallet },
    });
    expect(step.route?.legs.map((l) => l.input.token)).toEqual([BASE_DEGEN, BASE_WETH]);
    // The overlap this test is about: DEGEN's route sells WETH at a later hop.
    const degenHops = step.route?.legs[0].route.hops ?? [];
    expect(degenHops.slice(1).some((h) => same(h.tokenIn, BASE_WETH))).toBe(true);
    expect(planned.artifacts?.routeDecisions.map((d) => [d.token, d.provider])).toEqual([
      [BASE_DEGEN, "own"],
      [BASE_WETH, "own"],
    ]);

    const { calls, minOutput } = await buildRouteCalls(step, wallet);
    expect(calls.map((c) => c.to)).toEqual([BASE_WETH, BASE_DEGEN, settler]);
    const before = await balanceOf(chainId, usdc, wallet);

    const receipts = await sendInOneBlock(chainId, wallet, calls);

    const execute = receipts[receipts.length - 1];
    const out = received(execute.logs, usdc, settler);
    expect(out).toBeGreaterThan(0n);
    const feeBefore = await balanceOf(chainId, usdc, OCTOCASH_FEE_WALLET, execute.blockNumber - 1n);
    const feeAfter = await balanceOf(chainId, usdc, OCTOCASH_FEE_WALLET, execute.blockNumber);
    const fee = feeAfter - feeBefore;
    const expectedFee = routeFee(out);
    expect(fee >= expectedFee - 1n && fee <= expectedFee + 1n, `fee ${fee} vs 0.1% of ${out}`).toBe(true);
    const gained = (await balanceOf(chainId, usdc, wallet)) - before;
    expect(gained).toBeGreaterThanOrEqual(minOutput);
    for (const t of new Set([BASE_WETH, BASE_DEGEN, usdc, ...degenHops.map((h) => h.tokenOut)])) {
      expect(await balanceOf(chainId, t, settler), `Settler leftover of ${t}`).toBeLessThanOrEqual(1n);
    }
    expect(await balanceOf(chainId, BASE_WETH, wallet)).toBe(0n);
    expect(await balanceOf(chainId, BASE_DEGEN, wallet)).toBe(0n);
  });
});
