import { makeToken, WALLET } from "test/test-helpers";
import type { Address, Hex } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { saveConsolidationRecord } from "./consolidation-store";
import {
  acceptSends,
  addSend,
  allSends,
  forgetUnsavedSends,
  type OpenSend,
  openSends,
  paidKey,
  pruneSends,
  updateSends,
} from "./open-sends";
import { getPublicClient } from "./public-client";
import { claimGate, lookAhead, stepGate } from "./send-gate";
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

  test.each(kinds)("%s: asks while the same money is open", async (kind) => {
    addSend(send({ isNonceSeen: true }));
    const asks = gateOf(runOf("new")).askSafe({ ...SAFE, kind, isShared: true });
    await expect(asks).rejects.toMatchObject({ name: "EarlierSendOpenError", sends: [openSends()[0].id] });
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

  describe("an equal payment", () => {
    const USDC_OPTIMISM = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
    const pays = { recipient: FRIEND, token: USDC_OPTIMISM, amount: "5" };
    const usdc = makeToken(OTHER_TOKEN, 5n, 1, { walletAddress: WALLET });
    const step = stepOf({
      type: "transfer",
      inputTokens: [usdc],
      outputToken: { ...usdc, walletAddress: FRIEND },
      exactAmount: 5n,
    });
    const open = { name: "EarlierSendOpenError" };

    test("at the same nonce there: ours takes its place nowhere, so it asks", async () => {
      addSend(
        send({ chainId: OPTIMISM, tokens: [USDC_OPTIMISM], pays, isNonceSeen: true, acceptedBy: ["other:swap"] }),
      );
      const asks = gateOf(runOf("new", NOW, step)).ask({ chainId: 1, from: WALLET, call, nextNonce: async () => 5 });
      await expect(asks).rejects.toMatchObject(open);
    });

    test("the first look already asks, before anything is quoted", async () => {
      addSend(send({ chainId: OPTIMISM, tokens: [USDC_OPTIMISM], pays, isNonceSeen: true }));
      const state = runOf("new", NOW, step);
      await expect(lookAhead(state.plan, WALLET, state, walletClient, undefined)).rejects.toMatchObject(open);
    });

    test("that was done: only the last block of its own network tells whether that is for good", async () => {
      const block = { block: 995, blockHash: hash(95) };
      const done = { doneBy: { hash: hash(1), ...block }, isRunDone: true as const, isNonceSeen: true as const };
      addSend(send({ chainId: OPTIMISM, tokens: [USDC_OPTIMISM], pays, ...done }));
      const { ...client } = getPublicClient(1);
      const receipt = { status: "success", blockNumber: 995n, blockHash: hash(95), from: WALLET, logs: [] };
      const at = (last: bigint) =>
        ({
          ...client,
          getTransactionReceipt: async () => receipt,
          getBlockNumber: async () => last + 10n, // Optimism has no final tag: 10 blocks back
          getBlock: async () => ({ number: last, transactions: [], timestamp: 1n }),
        }) as never;
      vi.mocked(getPublicClient).mockImplementation((chainId) => at(chainId === OPTIMISM ? 990n : 2_000n));
      // What is over for good leaves the list, and is never looked up again.
      const isWatched = async () => {
        const state = runOf("new", NOW, step);
        await lookAhead(state.plan, WALLET, state, walletClient, undefined);
        return allSends().length > 0;
      };
      expect(await isWatched()).toBe(true);
      vi.mocked(getPublicClient).mockImplementation((chainId) => at(chainId === OPTIMISM ? 2_000n : 990n));
      expect(await isWatched()).toBe(false);
    });

    test("posted at the same number of the same Safe address: both can be executed, so it asks", async () => {
      const safe = { address: FRIEND, number: 7, safeTxHash: hash(9), isAnyNumber: false };
      const posted = { holder: FRIEND, nonce: undefined, hashes: [], payment: pays, safe };
      addSend(send({ ...posted, chainId: OPTIMISM, tokens: [USDC_OPTIMISM] }));
      const asks = gateOf(runOf("new", NOW, step)).askSafe({ ...SAFE, kind: "post", isShared: true });
      await expect(asks).rejects.toMatchObject(open);
    });
  });
});

describe("with something open", () => {
  test("of the same token it asks, and after the yes it takes that nonce, and bids more", async () => {
    const id = addSend(send({ isNonceSeen: true, maxFeePerGas: "7", maxPriorityFeePerGas: "2" })) as string;
    const asks = gateOf(runOf("new")).ask({ chainId: 1, from: WALLET, call, nextNonce });
    await expect(asks).rejects.toMatchObject({ name: "EarlierSendOpenError", sends: [id] });
    acceptSends([id], "new", "swap");
    const price = vi.fn();
    const going = await gateOf(runOf("new")).ask({ chainId: 1, from: WALLET, call, nextNonce }, price);
    expect([going.nonce, going.isReplacement]).toEqual([5, true]);
    expect(price).toHaveBeenCalledWith({ nonce: 5, maxFeePerGas: 7n, maxPriorityFeePerGas: 2n });
  });

  test("of another token it leaves that nonce alone", async () => {
    addSend(send({ tokens: [OTHER_TOKEN], isNonceSeen: true }));
    expect((await ask(runOf("new"))).nonce).toBe(6);
  });

  test("of another token, it asks before it takes that nonce", async () => {
    addSend(send({ tokens: [OTHER_TOKEN], isNonceSeen: true }));
    const asks = gateOf(runOf("new")).ask({ chainId: 1, from: WALLET, call, nextNonce: async () => 5 });
    await expect(asks).rejects.toMatchObject({ name: "WouldCancelError", sends: [openSends()[0].id] });
  });

  test("that a bundle can't replace, it asks", async () => {
    addSend(send({ isNonceSeen: true }));
    const asks = gateOf(runOf("new")).askCalls({ chainId: 1, from: WALLET, calls: [call] });
    await expect(asks).rejects.toMatchObject({ name: "EarlierSendOpenError", sends: [openSends()[0].id] });
  });

  test("what somebody agreed to counts for that step and that send only", async () => {
    const id = addSend(send({ isNonceSeen: true, acceptedBy: ["new:swap"] }));
    const calls = (state: ConsolidationState) => gateOf(state).askCalls({ chainId: 1, from: WALLET, calls: [call] });
    await calls(runOf("new"));
    expect(id).not.toBeNull();
    await expect(calls(runOf("other"))).rejects.toMatchObject({ name: "EarlierSendOpenError" });
    await expect(calls(runOf("new", NOW, stepOf({ id: "next" })))).rejects.toMatchObject({
      name: "EarlierSendOpenError",
    });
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
    await expect(asks(claim, 5)).rejects.toMatchObject({ name: "WouldCancelError" });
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

  // Every mix of a send and a run. The node fails, so anything that is still looked at ends in a question.
  const sends = [false, true].flatMap((isLanded) =>
    [undefined, NOW - 40 * DAY, NOW - DAY].flatMap((toldAt) =>
      [undefined, [], ["open"], ["open:swap"]].flatMap((acceptedBy) =>
        [hash(9), hash(8)].map((landedBlock) => ({
          ...(isLanded ? { isLanded: true as const, landedBlock } : {}),
          ...(toldAt ? { toldAt, toldBlock: hash(9) } : {}),
          ...(acceptedBy ? { acceptedBy } : {}),
        })),
      ),
    ),
  );
  const planned = [NOW - 50 * DAY, NOW - 40 * DAY, NOW - 30 * DAY, NOW];
  test.each(planned)("never is something that a run from %d would have been asked about", async (createdAt) => {
    vi.mocked(getPublicClient).mockImplementation(() => {
      throw new Error("down");
    });
    let forgotten = 0;
    let kept = 0;
    for (const over of sends) {
      for (const open of [runOf("open", createdAt), runOf("new")]) {
        localStorage.clear();
        addSend(send(over));
        const raw = localStorage.getItem("octocash:sends") as string;
        const isForgotten = prune({ id: "open", createdAt, isOpen: true }) === 0;
        if (!isForgotten) {
          kept++;
          continue;
        }
        forgotten++;
        localStorage.setItem("octocash:sends", raw);
        await expect(
          lookAhead(open.plan, WALLET, open, walletClient, undefined).then(() => "nothing to ask"),
        ).resolves.toBe("nothing to ask");
      }
    }
    expect(kept).toBeGreaterThan(0);
    if (createdAt > NOW - 40 * DAY) expect(forgotten).toBeGreaterThan(0);
  });
});

describe("an equal payment that another run finished", () => {
  const OPTIMISM = 10;
  const USDC_OPTIMISM = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" as Address;
  const usdc = makeToken(OTHER_TOKEN, 5n, 1, { walletAddress: WALLET });
  const payStep = (id = "pay") =>
    stepOf({
      id,
      type: "transfer",
      inputTokens: [usdc],
      outputToken: { ...usdc, walletAddress: FRIEND },
      exactAmount: 5n,
    });
  const pays = { recipient: FRIEND, token: OTHER_TOKEN, amount: "5" };
  /** Done by hash(1), in a block that is final, so nothing is looked up again. */
  const paid = (doneBy: Partial<NonNullable<OpenSend["doneBy"]>> = {}, over: Partial<OpenSend> = {}) =>
    send({
      tokens: [OTHER_TOKEN],
      pays,
      isRunDone: true,
      askedAt: NOW - 2 * DAY,
      doneBy: { hash: hash(1), isFinal: true, ...doneBy },
      ...over,
    });
  const landed = { name: "EarlierSendLandedError" };
  const look = (state = runOf("new", NOW, payStep()), step = state.plan[0]) =>
    lookAhead([step], WALLET, state, walletClient, undefined).then(() => "nothing to ask");
  const blockAt = (seconds: bigint) =>
    vi.mocked(getPublicClient).mockReturnValue({
      ...getPublicClient(1),
      getBlock: vi.fn(async () => ({ number: 990n, transactions: [], timestamp: seconds })),
    } as never);

  test("after this run was planned: it asks, as when it arrived", async () => {
    addSend(paid({ at: NOW + 1 }));
    await expect(look()).rejects.toMatchObject({ ...landed, paidBefore: [{ hash: hash(1), from: WALLET }] });
    await expect(ask(runOf("new", NOW, payStep()))).rejects.toMatchObject(landed);
  });

  test("before this run was planned, as rent each month: no question", async () => {
    addSend(paid({ at: NOW - 30 * DAY }));
    await expect(look()).resolves.toBe("nothing to ask");
  });

  test("when nothing tells when it was done: it asks", async () => {
    addSend(paid());
    await expect(look()).rejects.toMatchObject(landed);
  });

  test("of an earlier version, without the time: its run tells", async () => {
    const record = (executedAt: number) =>
      saveConsolidationRecord({
        ...runOf("earlier", NOW - 60 * DAY, { ...payStep(), id: "swap", status: "success", executedAt }),
        status: "completed",
        results: { swap: { stepId: "swap", status: "success", chainId: 1, transactionHash: hash(1) } },
      });
    addSend(paid());
    record(NOW - DAY);
    await expect(look()).resolves.toBe("nothing to ask");
    record(NOW + 1);
    await expect(look()).rejects.toMatchObject(landed);
  });

  test("of an earlier version, without the time or its run: its block tells, with a margin for another clock", async () => {
    addSend(paid({ block: 990, blockHash: hash(90) }));
    blockAt(BigInt((NOW - DAY) / 1000));
    await expect(look()).resolves.toBe("nothing to ask");
    blockAt(BigInt((NOW - 30_000) / 1000));
    await expect(look()).rejects.toMatchObject(landed);
  });

  test("on another network: it asks too", async () => {
    addSend(
      paid({ at: NOW + 1 }, { chainId: OPTIMISM, tokens: [USDC_OPTIMISM], pays: { ...pays, token: USDC_OPTIMISM } }),
    );
    await expect(look()).rejects.toMatchObject(landed);
  });

  test.each([
    ["Send a second payment", paidKey("new")],
    ["Continue anyway", "new:pay"],
  ])("after %s: no question", async (_answer, key) => {
    addSend(paid({ at: NOW + 1 }, { acceptedBy: [key] }));
    await expect(look()).resolves.toBe("nothing to ask");
  });

  test("an earlier step of this very run: no question", async () => {
    const first = { ...payStep("first"), status: "success" as const };
    const state = { ...runOf("new", NOW, first), plan: [first, payStep()] } as ConsolidationState;
    addSend(paid({ at: NOW + 1 }, { runId: "new", stepIds: ["first"] }));
    await expect(look(state, state.plan[1])).resolves.toBe("nothing to ask");
  });

  test.each([
    ["answered with Send a second payment", { acceptedBy: [paidKey("new")] }, "swap"],
    ["an earlier step of this very run", { runId: "new", stepIds: ["first"] }, "first"],
  ])("%s: when only its block tells the time, that block isn't read", async (_name, over, stepId) => {
    const first = { ...payStep(stepId), status: "success" as const };
    const state = { ...runOf("new", NOW, first), plan: [first, payStep()] } as ConsolidationState;
    addSend(paid({ block: 990, blockHash: hash(90) }, over));
    blockAt(BigInt((NOW + DAY) / 1000));
    await expect(look(state, state.plan[1])).resolves.toBe("nothing to ask");
    const gate = stepGate(state.plan[1], state, { walletClient, save: () => true });
    await gate.ask({ chainId: 1, from: WALLET, call, nextNonce });
    expect(vi.mocked(getPublicClient(1).getBlock)).not.toHaveBeenCalled();
  });

  test("one transaction that paid it twice: both are named, and one answer counts for both", async () => {
    addSend(paid({ at: NOW + 1 }, { stepIds: ["swap"] }));
    addSend(paid({ at: NOW + 1 }, { stepIds: ["other"], nonce: undefined, hashes: [] }));
    await expect(look()).rejects.toMatchObject({ paidBefore: [{ hash: hash(1) }, { hash: hash(1) }] });
    updateSends(
      allSends().map(({ id }) => id),
      (stored) => ({ ...stored, acceptedBy: [paidKey("new")] }),
    );
    await expect(look()).resolves.toBe("nothing to ask");
  });

  describe("a month later", () => {
    const old = { askedAt: NOW - 40 * DAY };
    const keep = (state: ConsolidationState) => {
      saveConsolidationRecord(state);
      addSend(paid({ at: NOW - 35 * DAY }, old));
      addSend(send({ runId: "other", nonce: 9 })); // stores the list again
      return allSends().filter(({ runId }) => runId === "earlier").length;
    };

    test("it stays while a run that was planned before it was done can go on", async () => {
      expect(keep({ ...runOf("older", NOW - 36 * DAY, payStep()), status: "paused" })).toBe(1);
      await expect(look(runOf("older", NOW - 36 * DAY, payStep()))).rejects.toMatchObject(landed);
    });

    test("it goes when that run is over, or was planned after it", () => {
      expect(keep({ ...runOf("older", NOW - 36 * DAY, payStep()), status: "completed" })).toBe(0);
      localStorage.clear();
      expect(keep({ ...runOf("later", NOW - 34 * DAY, payStep()), status: "paused" })).toBe(0);
    });
  });
});
