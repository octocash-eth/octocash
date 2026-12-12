import {
  type Address,
  erc20Abi,
  isAddressEqual,
  type Log,
  type PublicClient,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  type TransactionReceipt,
  toFunctionSelector,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { gnosis, mainnet } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { HOME_AMB, USDC_ON_XDAI } from "../../app/data/omnibridge-contracts";
import { OCTOCASH_FEE_WALLET, OCTOCASH_ROUTE_FEE_PPM, PPM } from "../../app/data/settler";
import { SWAP_VENUES } from "../../app/data/swap-venues";
import { USDC } from "../../app/data/token-contracts";
import type { AccountsMap, SafeAccount } from "../../app/lib/accounts";
import type { PlanArtifacts } from "../../app/lib/gas-estimation";
import type { DestinationToken, TokenAmount, TransactionStep } from "../../app/lib/types";
import { startForks } from "../integration-global-setup";
import {
  balanceOf,
  deal,
  deployGnosisSettler,
  forkClient,
  fund,
  restoreGnosisSettlerPin,
  sendInOneBlock,
} from "../settler-fork";

// End to end proof that the encoder and our Gnosis Settler fork agree: the Task 2 GnosisSettler is
// deployed on a Gnosis fork and pinned by code hash, plans are built with `planConsolidation`, the
// route steps' calls with `buildRouteCalls`, and they are sent from impersonated wallets. Each
// relaying route must emit exactly one AMB `UserRequestForSignature` whose decoded foreign call
// pays the hub wallet at least the route's `minOutput`, and credit the fee wallet.
// This file starts its own Gnosis fork (FORK_BLOCK_100 pins it); mainnet comes from the global setup.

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

// Delora is an external API: no route, so own routes win and the plan shapes are deterministic.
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

import { decodeHomeAmbMessage, type HomeAmbMessage } from "../../app/lib/omnibridge";
import { planConsolidation } from "../../app/lib/planning";
import { buildRouteCalls } from "../../app/lib/routing";

const WXDAI: Address = "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d";
const SDAI: Address = "0xaf204776c7245bF4147c2612BF6e5972Ee483701";
const GNO_GNOSIS: Address = "0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb";
const GNO_MAINNET: Address = "0x6810e776880C02933D47DB1b9fc05908e5386b96";
const USDC_E = USDC[gnosis.id];

const RELAY_TOKENS = toFunctionSelector("relayTokens(address,address,uint256)");
const TRANSFER_AND_CALL = toFunctionSelector("transferAndCall(address,uint256,bytes)");
const ambAbi = parseAbi(["event UserRequestForSignature(bytes32 indexed messageId, bytes encodedData)"]);
const routeFee = (out: bigint) => (out * OCTOCASH_ROUTE_FEE_PPM) / PPM;

let stopForks: (() => Promise<void>) | undefined;
let settler: Address;
beforeAll(async () => {
  stopForks = await startForks([gnosis.id]);
  settler = await deployGnosisSettler();
}, 600_000);
afterAll(async () => {
  restoreGnosisSettlerPin();
  await stopForks?.();
});

beforeEach(() => {
  planned.artifacts = undefined;
});

/**
 * A fresh EOA (autoImpersonate is on) with xDAI for gas and for wrapping into WXDAI, and ETH on
 * mainnet for the claim (so planning adds no gas top-up).
 */
async function newWallet(): Promise<Address> {
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  await fund(gnosis.id, wallet, parseEther("10000"));
  await fund(mainnet.id, wallet);
  return wallet;
}

const gnosisToken = (address: Address, amount: bigint, wallet: Address, symbol: string, decimals = 18): TokenAmount => ({
  token: address,
  amount,
  chainId: gnosis.id,
  walletAddress: wallet,
  symbol,
  decimals,
});

const mainnetUsdc = (wallet: Address): DestinationToken => ({
  token: USDC[mainnet.id],
  chainId: mainnet.id,
  walletAddress: wallet,
  symbol: "USDC",
  decimals: 6,
});

/** The single AMB message emitted in `receipts`, decoded (throws unless it is a plain Omnibridge exit). */
function onlyAmbMessage(receipts: TransactionReceipt[]): HomeAmbMessage {
  const events = receipts.flatMap((r) =>
    parseEventLogs({ abi: ambAbi, eventName: "UserRequestForSignature", logs: r.logs }).filter((l) =>
      isAddressEqual(l.address, HOME_AMB),
    ),
  );
  expect(events, "UserRequestForSignature events").toHaveLength(1);
  return decodeHomeAmbMessage(events[0].args.encodedData);
}

/** Amount of `token` transferred to `to` within the logs. */
function received(logs: Log[], token: Address, to: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter((l) => isAddressEqual(l.address, token) && isAddressEqual(l.args.to, to))
    .reduce((s, l) => s + l.args.value, 0n);
}

/** Checks the 0.1% fee on the route output (`routeOut` moved into Settler) reached the fee wallet. */
function expectFee(receipts: TransactionReceipt[], routeOut: Address) {
  const logs = receipts.flatMap((r) => r.logs);
  const out = received(logs, routeOut, settler);
  expect(out, "route output into Settler").toBeGreaterThan(0n);
  const fee = received(logs, routeOut, OCTOCASH_FEE_WALLET);
  const expected = routeFee(out);
  expect(fee >= expected - 1n && fee <= expected + 1n, `fee ${fee} vs 0.1% of ${out}`).toBe(true);
}

async function expectSettlerEmpty(tokens: Address[]) {
  for (const t of new Set(tokens)) {
    expect(await balanceOf(gnosis.id, t, settler), `Settler leftover of ${t}`).toBeLessThanOrEqual(1n);
  }
}

const routeTokens = (step: TransactionStep): Address[] =>
  (step.route?.legs ?? []).flatMap((l) => [l.input.token, ...l.route.hops.flatMap((h) => [h.tokenIn, h.tokenOut])]);

/** Builds the route step's calls and sends them from `wallet` in one block. */
async function executeRoute(step: TransactionStep, wallet: Address) {
  const { calls, minOutput } = await buildRouteCalls(step, wallet);
  const receipts = await sendInOneBlock(gnosis.id, wallet, calls);
  return { calls, minOutput, receipts };
}

describe("Gnosis Settler fork", () => {
  test("EOA swaps WXDAI to USDC.e and relays: one UserRequestForSignature to the hub wallet, value ≥ minOutput, fee wallet credited", async () => {
    const wallet = await newWallet();
    const amount = parseUnits("300", 18);
    await deal(gnosis.id, WXDAI, wallet, amount);

    const plan = await planConsolidation(
      [gnosisToken(WXDAI, amount, wallet, "WXDAI")],
      mainnetUsdc(wallet),
      [wallet],
    );

    expect(plan.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim"]);
    const [step] = plan;
    expect(step.chainId).toBe(gnosis.id);
    expect(step.route).toMatchObject({
      mode: "allowance-holder",
      settler,
      outputToken: USDC_E,
      ending: { kind: "omnibridge", receiver: wallet, bridgedToken: USDC_ON_XDAI },
    });
    expect(planned.artifacts?.routeDecisions.map((d) => [d.token, d.provider])).toEqual([[WXDAI, "own"]]);

    const { calls, minOutput, receipts } = await executeRoute(step, wallet);

    expect(calls.at(-1)?.data?.includes(TRANSFER_AND_CALL.slice(2))).toBe(true);
    const message = onlyAmbMessage(receipts);
    expect(message.call).toBe("handleNativeTokens");
    expect(isAddressEqual(message.token, USDC[mainnet.id])).toBe(true);
    expect(isAddressEqual(message.recipient, wallet)).toBe(true);
    expect(minOutput).toBeGreaterThan(0n);
    expect(message.value).toBeGreaterThanOrEqual(minOutput);
    expectFee(receipts, USDC_E);
    expect(await balanceOf(gnosis.id, WXDAI, wallet)).toBe(0n);
    await expectSettlerEmpty([...routeTokens(step), USDC_ON_XDAI]);
  });

  test("Safe-like atomic batch: two tokens in, one message out", async () => {
    // A 1-of-1 Safe whose owner is connected; the Safe address is impersonated and its route
    // step's transfers and `execute` run in ONE block, as its MultiSend would.
    const owner = await newWallet();
    const safe = await newWallet();
    // Contract code on both chains, so planning's deployed-Safe checks pass.
    for (const chainId of [gnosis.id, mainnet.id]) await forkClient(chainId).setCode({ address: safe, bytecode: "0x00" });
    const deployment = (chainId: number) => ({
      chainId,
      owners: [owner],
      threshold: 1,
      nonce: 0,
      version: "1.4.1",
      controlled: true,
    });
    const account: SafeAccount = {
      kind: "safe",
      address: safe,
      ownerAddress: owner,
      deployments: { [gnosis.id]: deployment(gnosis.id), [mainnet.id]: deployment(mainnet.id) },
      fetchedAt: Date.now(),
    };
    const accounts: AccountsMap = new Map([[safe.toLowerCase(), account]]);
    const wxdaiIn = parseUnits("200", 18);
    const sdaiIn = parseUnits("150", 18);
    await deal(gnosis.id, WXDAI, safe, wxdaiIn);
    await deal(gnosis.id, SDAI, safe, sdaiIn);

    const plan = await planConsolidation(
      [gnosisToken(WXDAI, wxdaiIn, safe, "WXDAI"), gnosisToken(SDAI, sdaiIn, safe, "sDAI")],
      mainnetUsdc(safe),
      [owner, safe],
      undefined,
      accounts,
    );

    const routes = plan.filter((s) => s.type === "route");
    expect(routes).toHaveLength(1);
    expect(plan.filter((s) => s.type === "gnosis-bridge")).toHaveLength(0);
    expect(plan.filter((s) => s.type === "gnosis-wait")).toHaveLength(1);
    const [step] = routes;
    expect(step.route).toMatchObject({
      mode: "atomic",
      settler,
      outputToken: USDC_E,
      ending: { kind: "omnibridge", receiver: safe, bridgedToken: USDC_ON_XDAI },
    });
    expect(step.route?.legs.map((l) => l.input.token).sort()).toEqual([WXDAI, SDAI].sort());
    expect(step.execution).toMatchObject({ via: "safe", safeAddress: safe });

    const { calls, minOutput, receipts } = await executeRoute(step, safe);

    expect(calls.map((c) => c.to.toLowerCase()).slice(-1)).toEqual([settler.toLowerCase()]);
    const message = onlyAmbMessage(receipts);
    expect(message.call).toBe("handleNativeTokens");
    expect(isAddressEqual(message.token, USDC[mainnet.id])).toBe(true);
    expect(isAddressEqual(message.recipient, safe)).toBe(true);
    expect(minOutput).toBeGreaterThan(0n);
    expect(message.value).toBeGreaterThanOrEqual(minOutput);
    expectFee(receipts, USDC_E);
    expect(await balanceOf(gnosis.id, WXDAI, safe)).toBe(0n);
    expect(await balanceOf(gnosis.id, SDAI, safe)).toBe(0n);
    await expectSettlerEmpty([...routeTokens(step), USDC_ON_XDAI]);
  });

  test("Curve + USDC transmuter hop executes on the fork: EOA payout routes, then one gnosis-bridge", async () => {
    // Only the Curve pools and the transmuter are enabled. Two tokens on an EOA plan as payout
    // routes plus one gnosis-bridge; the WXDAI route is Curve x3 into legacy USDC, then the
    // transmuter's `deposit` into USDC.e, paid out to the wallet.
    const saved = SWAP_VENUES[gnosis.id];
    SWAP_VENUES[gnosis.id] = {
      wrappedNative: saved.wrappedNative,
      baseTokens: saved.baseTokens,
      curvePools: saved.curvePools,
      transmuter: saved.transmuter,
    };
    try {
      const wallet = await newWallet();
      const wxdaiIn = parseUnits("120", 18);
      const sdaiIn = parseUnits("80", 18);
      await deal(gnosis.id, WXDAI, wallet, wxdaiIn);
      await deal(gnosis.id, SDAI, wallet, sdaiIn);

      const plan = await planConsolidation(
        [gnosisToken(WXDAI, wxdaiIn, wallet, "WXDAI"), gnosisToken(SDAI, sdaiIn, wallet, "sDAI")],
        mainnetUsdc(wallet),
        [wallet],
      );

      const routes = plan.filter((s) => s.type === "route");
      expect(routes).toHaveLength(2);
      expect(plan.filter((s) => s.type === "gnosis-bridge")).toHaveLength(1);
      for (const r of routes) expect(r.route?.ending).toEqual({ kind: "payout", recipient: wallet });
      const step = routes.find((r) => isAddressEqual(r.route?.legs[0].input.token ?? "0x", WXDAI));
      if (!step) throw new Error("no WXDAI route");
      const hops = step.route?.legs[0].route.hops ?? [];
      expect(hops.map((h) => [h.venue, h.tokenIn, h.tokenOut])).toEqual([
        ["curve", WXDAI, USDC_ON_XDAI],
        ["transmuter", USDC_ON_XDAI, USDC_E],
      ]);
      expect(hops[1].amountOut).toBe(hops[1].amountIn);

      const before = await balanceOf(gnosis.id, USDC_E, wallet);
      const { minOutput, receipts } = await executeRoute(step, wallet);

      const paid = (await balanceOf(gnosis.id, USDC_E, wallet)) - before;
      expect(minOutput).toBeGreaterThan(0n);
      expect(paid).toBeGreaterThanOrEqual(minOutput);
      expectFee(receipts, USDC_E);
      expect(receipts.flatMap((r) => r.logs).some((l) => isAddressEqual(l.address, HOME_AMB))).toBe(false);
      expect(await balanceOf(gnosis.id, WXDAI, wallet)).toBe(0n);
      await expectSettlerEmpty(routeTokens(step));
    } finally {
      SWAP_VENUES[gnosis.id] = saved;
    }
  });

  test("transmuter as the last hop before the omnibridge ending: WXDAI -> USDC (Curve x3) -> USDC.e (transmuter deposit) -> relay", async () => {
    // Only Curve x3 and the transmuter are enabled, so WXDAI reaches USDC.e through legacy USDC;
    // the omnibridge ending then withdraws it back through the transmuter and relays it.
    const saved = SWAP_VENUES[gnosis.id];
    const x3 = saved.curvePools.find((p) => p.label === "Curve x3 (WXDAI/USDC/USDT)");
    SWAP_VENUES[gnosis.id] = {
      wrappedNative: saved.wrappedNative,
      baseTokens: saved.baseTokens,
      curvePools: x3 ? [x3] : [],
      transmuter: saved.transmuter,
    };
    try {
      const wallet = await newWallet();
      const amount = parseUnits("100", 18);
      await deal(gnosis.id, WXDAI, wallet, amount);

      const plan = await planConsolidation([gnosisToken(WXDAI, amount, wallet, "WXDAI")], mainnetUsdc(wallet), [wallet]);

      expect(plan.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim"]);
      const [step] = plan;
      const hops = step.route?.legs[0].route.hops ?? [];
      expect(hops.map((h) => [h.venue, h.tokenIn, h.tokenOut])).toEqual([
        ["curve", WXDAI, USDC_ON_XDAI],
        ["transmuter", USDC_ON_XDAI, USDC_E],
      ]);
      expect(hops[1].amountOut).toBe(hops[1].amountIn);
      expect(step.route?.ending).toEqual({ kind: "omnibridge", receiver: wallet, bridgedToken: USDC_ON_XDAI });

      const { minOutput, receipts } = await executeRoute(step, wallet);

      const message = onlyAmbMessage(receipts);
      expect(isAddressEqual(message.recipient, wallet)).toBe(true);
      expect(message.value).toBeGreaterThanOrEqual(minOutput);
      expectFee(receipts, USDC_E);
      expect(await balanceOf(gnosis.id, WXDAI, wallet)).toBe(0n);
      await expectSettlerEmpty([...routeTokens(step), USDC_ON_XDAI]);
    } finally {
      SWAP_VENUES[gnosis.id] = saved;
    }
  });

  test("direct-route twin relays with relayTokens", async () => {
    // The destination is mainnet GNO: the route ends in GNO's Gnosis twin and relays it as is.
    const wallet = await newWallet();
    const amount = parseUnits("300", 18);
    await deal(gnosis.id, WXDAI, wallet, amount);
    const destination: DestinationToken = {
      token: GNO_MAINNET,
      chainId: mainnet.id,
      walletAddress: wallet,
      symbol: "GNO",
      decimals: 18,
    };

    const plan = await planConsolidation([gnosisToken(WXDAI, amount, wallet, "WXDAI")], destination, [wallet]);

    expect(plan.map((s) => s.type)).toEqual(["route", "gnosis-wait", "gnosis-claim"]);
    const [step] = plan;
    expect(step.route).toMatchObject({
      mode: "allowance-holder",
      outputToken: GNO_GNOSIS,
      ending: { kind: "omnibridge", receiver: wallet, bridgedToken: GNO_GNOSIS },
    });
    expect(step.outputToken).toMatchObject({ token: GNO_MAINNET, chainId: mainnet.id });

    const { calls, minOutput, receipts } = await executeRoute(step, wallet);

    const message = onlyAmbMessage(receipts);
    expect(message.call).toBe("handleNativeTokens");
    expect(isAddressEqual(message.token, GNO_MAINNET)).toBe(true);
    expect(isAddressEqual(message.recipient, wallet)).toBe(true);
    expect(minOutput).toBeGreaterThan(0n);
    expect(message.value).toBeGreaterThanOrEqual(minOutput);
    expectFee(receipts, GNO_GNOSIS);
    // approve + exec; the exec relays with relayTokens, not the USDC transferAndCall.
    expect(calls).toHaveLength(2);
    expect(calls[1].data?.includes(RELAY_TOKENS.slice(2))).toBe(true);
    expect(calls[1].data?.includes(TRANSFER_AND_CALL.slice(2))).toBe(false);
    expect(await balanceOf(gnosis.id, WXDAI, wallet)).toBe(0n);
    await expectSettlerEmpty(routeTokens(step));
  });
});
