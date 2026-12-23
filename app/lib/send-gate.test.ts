import { makeToken, WALLET } from "test/test-helpers";
import type { Address, Hex } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addSend, forgetUnsavedSends, type OpenSend, openSends, pruneSends, updateSends } from "./open-sends";
import { getPublicClient } from "./public-client";
import { claimGate, stepGate } from "./send-gate";
import { spendPermission } from "./send-permission";
import type { ConsolidationState, TransactionStep } from "./types";

vi.mock("./public-client", () => ({ getPublicClient: vi.fn(), retryOnRateLimit: (ask: () => unknown) => ask() }));

const TOKEN = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const OTHER_TOKEN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const FRIEND = "0x00000000000000000000000000000000000000bb" as Address;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

const token = makeToken(TOKEN, 5n, 1, { walletAddress: WALLET });
const stepOf = (over: Partial<TransactionStep> = {}): TransactionStep => ({
  id: "swap",
  type: "swap",
  status: "executing",
  chainId: 1,
  inputTokens: [token],
  outputToken: token,
  ...over,
});
const runOf = (id: string, createdAt = NOW, step = stepOf()) =>
  ({
    id,
    plan: [step],
    results: {},
    accounts: {},
    prices: {},
    createdAt,
    updatedAt: createdAt,
  }) as unknown as ConsolidationState;
const walletClient = { account: { address: WALLET } } as never;
const gateOf = (state: ConsolidationState, save: () => unknown = () => true) =>
  stepGate(state.plan[0], state, { walletClient, save });

const send = (over: Partial<OpenSend> = {}): Omit<OpenSend, "id"> => ({
  runId: "earlier",
  stepIds: ["swap"],
  chainId: 1,
  wallet: WALLET,
  holder: WALLET,
  tokens: [TOKEN],
  askedAt: 1,
  nonce: 5,
  hashes: [hash(1)],
  ...over,
});

const call = { to: FRIEND, value: 0n, data: "0x12345678" as Hex };
const nextNonce = async () => 6;
const ask = (state: ConsolidationState, save?: () => unknown) =>
  gateOf(state, save).ask({ chainId: 1, from: WALLET, call, nextNonce });

/** A node that knows no transaction, and says which nonce the wallet is at. */
const node = { used: 5 };
beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  node.used = 5;
  const missing = Object.assign(new Error("none"), { name: "TransactionReceiptNotFoundError" });
  vi.mocked(getPublicClient).mockReturnValue({
    getTransactionReceipt: vi.fn().mockRejectedValue(missing),
    getTransaction: vi.fn().mockRejectedValue(new Error("none")),
    getTransactionCount: vi.fn(async () => node.used),
    getBlockNumber: vi.fn(async () => 1_000n),
    getBlock: vi.fn(async () => ({ number: 990n, transactions: [], timestamp: 1n })),
  } as never);
});

describe("with nothing in its way", () => {
  test("it allows exactly what was asked, at the next nonce, and asks the network nothing", async () => {
    const { permission, nonce, isReplacement } = await ask(runOf("new"));
    expect([nonce, isReplacement]).toEqual([6, false]);
    expect(getPublicClient).not.toHaveBeenCalled();
    expect(() =>
      spendPermission(permission, { kind: "transaction", chainId: 1, wallet: WALLET, nonce: 6, calls: [call] }),
    ).not.toThrow();
  });

  test("the request is saved before the permission is there", async () => {
    await ask(runOf("new"));
    expect(openSends()).toMatchObject([{ runId: "new", nonce: 6, hashes: [] }]);
  });

  test("a step that can't be saved gets no permission", async () => {
    await expect(ask(runOf("new"), () => false)).rejects.toMatchObject({ name: "RunNotSavedError" });
  });
});

describe("with damaged memory", () => {
  const request = { chainId: 1, from: WALLET };
  beforeEach(() => localStorage.setItem("octocash:sends", "{oops"));

  test("no step gets permission, whatever was looked at before", async () => {
    const unreadable = { name: "SendsUnreadableError" };
    await expect(ask(runOf("new"))).rejects.toMatchObject(unreadable);
    await expect(gateOf(runOf("new")).askCalls({ ...request, calls: [call] })).rejects.toMatchObject(unreadable);
  });

  test("a claim from History gets none either, because it takes a nonce", async () => {
    const claim = { to: FRIEND, data: "0x57ecfd28" as Hex };
    await expect(claimGate().ask({ ...request, call: claim, nextNonce })).rejects.toMatchObject({
      name: "SendsUnreadableError",
    });
  });
});

describe("with storage that can't be read", () => {
  beforeEach(() => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
  });
  afterEach(() => void vi.restoreAllMocks());

  test("no step and no claim gets permission", async () => {
    const unsaved = { name: "RunNotSavedError" };
    const claim = { to: FRIEND, data: "0x57ecfd28" as Hex };
    await expect(ask(runOf("new"))).rejects.toMatchObject(unsaved);
    await expect(claimGate().ask({ chainId: 1, from: WALLET, call: claim, nextNonce })).rejects.toMatchObject(unsaved);
  });
});

const SAFE = { chainId: 1, wallet: WALLET, safe: FRIEND, number: 7, safeTxHash: hash(8) } as const;

describe("what a Safe's owner signs or posts", () => {
  const kinds = ["sign", "post"] as const;

  test.each(kinds)("%s: goes out with nothing in its way", async (kind) => {
    const permission = await gateOf(runOf("new")).askSafe({ ...SAFE, kind, isShared: true });
    expect(() => spendPermission(permission, { ...SAFE, kind })).not.toThrow();
  });

  test.each(kinds)("%s: goes out while another run's transaction with the same money is open", async (kind) => {
    addSend(send({ isNonceSeen: true }));
    await expect(gateOf(runOf("new")).askSafe({ ...SAFE, kind, isShared: true })).resolves.toBeDefined();
  });
});

describe("with a change that couldn't be stored", () => {
  const full = () => {
    const id = addSend(send({ tokens: [OTHER_TOKEN], chainId: 10 })) as string;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    updateSends([id], (one) => ({ ...one, hashes: [hash(2)] }));
  };
  afterEach(() => void vi.restoreAllMocks());

  test("nothing is signed for a Safe, and no claim goes out", async () => {
    full();
    const claim = { to: FRIEND, data: "0x57ecfd28" as Hex };
    const unsaved = { name: "RunNotSavedError" };
    await expect(gateOf(runOf("new")).askSafe({ ...SAFE, kind: "sign", isShared: true })).rejects.toMatchObject(
      unsaved,
    );
    await expect(claimGate().ask({ chainId: 1, from: WALLET, call: claim, nextNonce })).rejects.toMatchObject(unsaved);
  });
});

/** Addresses, nonces and numbers can be equal on two networks, and then mean something else. */
describe("with something open on another network", () => {
  const OPTIMISM = 10;

  test("the same token address and nonce there don't matter, and that network isn't asked", async () => {
    addSend(send({ chainId: OPTIMISM, isNonceSeen: true }));
    const going = await gateOf(runOf("new")).ask({ chainId: 1, from: WALLET, call, nextNonce: async () => 5 });
    expect([going.nonce, going.isReplacement]).toEqual([5, false]);
    expect(vi.mocked(getPublicClient).mock.calls.filter(([chainId]) => chainId === OPTIMISM)).toEqual([]);
  });
});

describe("with something of another run open", () => {
  test("of the same token: it goes out after that one", async () => {
    addSend(send({ isNonceSeen: true }));
    const going = await ask(runOf("new"));
    expect([going.nonce, going.isReplacement]).toEqual([6, false]);
  });

  test.each([TOKEN, OTHER_TOKEN])(
    "at the next nonce, as when no node shows it: the wallet chooses (%s)",
    async (one) => {
      addSend(send({ tokens: [one] }));
      const going = await gateOf(runOf("new")).ask({ chainId: 1, from: WALLET, call, nextNonce: async () => 5 });
      expect([going.nonce, going.isReplacement]).toEqual([undefined, false]);
    },
  );

  test("a bundle goes out too", async () => {
    addSend(send({ isNonceSeen: true }));
    const asks = gateOf(runOf("new")).askCalls({ chainId: 1, from: WALLET, calls: [call] });
    await expect(asks).resolves.toBeDefined();
  });

  test("of this very step it stops: that one may not go out twice", async () => {
    addSend(send({ runId: "new", isNonceSeen: true }));
    await expect(ask(runOf("new"))).rejects.toMatchObject({ name: "SendUncertainError" });
  });

  test("of this very step, and the person sends it again: it takes the same nonce, so one of the two goes out", async () => {
    const id = addSend(
      send({ runId: "new", isNonceSeen: true, maxFeePerGas: "7", maxPriorityFeePerGas: "2" }),
    ) as string;
    const price = vi.fn();
    const state = runOf("new", NOW, stepOf({ sendAgain: [id] }));
    const going = await gateOf(state).ask({ chainId: 1, from: WALLET, call, nextNonce }, price);
    expect([going.nonce, going.isReplacement]).toEqual([5, true]);
    expect(price).toHaveBeenCalledWith({ nonce: 5, maxFeePerGas: 7n, maxPriorityFeePerGas: 2n });
  });
});

describe("a claim from History", () => {
  // redeem of an ERC-4626 isn't a claim, receiveMessage of CCTP is.
  const claim = { to: FRIEND, data: "0x57ecfd28" as Hex };
  const asks = (what: typeof claim, next = 6) =>
    claimGate().ask({ chainId: 1, from: WALLET, call: what, nextNonce: async () => next });

  test("goes out, and nothing else can", async () => {
    expect((await asks(claim)).nonce).toBe(6);
    await expect(asks(call)).rejects.toThrow("Only a claim");
    await expect(claimGate().askCalls({ chainId: 1, from: WALLET, calls: [claim, call] })).rejects.toThrow(
      "Only a claim",
    );
    await expect(claimGate().askSafe({} as never)).rejects.toThrow("nothing was sent");
  });

  test("doesn't take the nonce of something that waits", async () => {
    addSend(send({ isNonceSeen: true }));
    expect((await asks(claim, 5)).nonce).toBeUndefined();
  });
});

describe("what is forgotten after a month", () => {
  const old = NOW - 40 * DAY;
  const landed = { isLanded: true, toldAt: old, toldBlock: hash(9), landedBlock: hash(9), toldHash: hash(1) } as const;
  const prune = (...runs: { id: string; createdAt: number; isOpen: boolean }[]) => {
    pruneSends(runs);
    return openSends().length;
  };

  test("is only what went through for good, and what the person heard of", () => {
    for (const over of [{}, { ...landed, isLanded: undefined }, { ...landed, toldAt: undefined }]) {
      localStorage.clear();
      addSend(send(over));
      expect(prune()).toBe(1);
    }
    localStorage.clear();
    addSend(send(landed));
    expect(prune()).toBe(0);
  });

  test("isn't what went through again in another block", () => {
    addSend(send({ ...landed, landedBlock: hash(8) }));
    expect(prune()).toBe(1);
  });
});
