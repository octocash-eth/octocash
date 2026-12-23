import { makeState, makeToken, WALLET } from "test/test-helpers";
import type { Address, Hex } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearConsolidationRecords,
  forgetUnsavedConsolidations,
  saveConsolidationRecord,
  storeConsolidation,
  storedRecord,
} from "./consolidation-store";
import { importOldSends, removeRuns } from "./earlier-sends";
import {
  acceptIncomplete,
  acceptSends,
  addFinished,
  addSend,
  allSends,
  claimProof,
  closeSends,
  forgetSends,
  forgetUnsavedSends,
  importSends,
  isAllStored,
  isClaimedByOther,
  isDoneWith,
  isInBlockOfStep,
  isIncomplete,
  isUndone,
  mayTryLand,
  noteBlock,
  noteOwnNonces,
  type OpenSend,
  observe,
  openSends,
  type Proof,
  pruneSends,
  retireSends,
  stateOf,
  updateSends,
  usesOwnNonces,
} from "./open-sends";

const TOKEN = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const send = (over: Partial<OpenSend> = {}): Omit<OpenSend, "id"> => ({
  runId: "run-1",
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

const payment = { recipient: WALLET, token: TOKEN, amount: "1" };

beforeEach(() => {
  localStorage.clear();
  forgetUnsavedSends();
  forgetUnsavedConsolidations();
});
afterEach(() => void vi.restoreAllMocks());

test("what can't be stored isn't taken as remembered", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(addSend(send())).toBeNull();
});

/** A look at the transaction that finished these. */
const look = (by: Hex, seen: Parameters<typeof observe>[1]) => {
  for (const send of allSends()) if (send.doneBy?.hash === by) observe(send, seen);
};

describe("a change that can't be stored", () => {
  const fill = () =>
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });

  test("counts here, keeps everything from going out, and is stored once there is room", () => {
    const id = addSend(send({ hashes: [] })) as string;
    const full = fill();
    updateSends([id], (one) => ({ ...one, hashes: [hash(1)] }));
    noteOwnNonces(WALLET);
    expect([openSends()[0].hashes, usesOwnNonces(WALLET), isAllStored()]).toEqual([[hash(1)], true, false]);
    full.mockRestore();
    expect(isAllStored()).toBe(true);
    forgetUnsavedSends(); // another tab, or this one after a reload
    expect([openSends()[0].hashes, usesOwnNonces(WALLET)]).toEqual([[hash(1)], true]);
  });

  test("a claim that isn't stored keeps an equal one from counting here", () => {
    const full = fill();
    claimProof({ chainId: 1, hash: hash(1) }, { runId: "run-2", stepIds: ["swap"] });
    const me = { runId: "run-1", stepIds: ["swap"] };
    expect(isClaimedByOther({ chainId: 1, hash: hash(1) }, me, 1)).toBe("yes");
    expect(isAllStored()).toBe(false);
    full.mockRestore();
  });
});

test("a wallet that an earlier version noted with the name of its app still chooses its own nonces", () => {
  const ownNonces = [`some app|${WALLET.toLowerCase()}`];
  localStorage.setItem(
    "octocash:sends",
    JSON.stringify({ sends: [], ownNonces, replaces: [], imported: [], claims: [] }),
  );
  expect(usesOwnNonces(WALLET)).toBe(true);
});

test("what shows that a request of a Safe is done counts for the other requests of its step, and for no other step", () => {
  const request = (n: number, stepIds: string[]): OpenSend => ({
    ...send({ stepIds, doneBy: { hash: hash(9) } }),
    id: `${n}`,
    safe: { address: WALLET, number: n, safeTxHash: hash(n), isAnyNumber: false },
  });
  const one = request(1, ["swap"]);
  expect(isDoneWith(one, request(2, ["swap"]))).toBe(true);
  expect(isDoneWith(one, request(2, ["pay"]))).toBe(false);
});

describe("a part that is damaged", () => {
  const good = { ...send(), id: "good" };
  test.each<[string, unknown]>([
    ["not JSON", undefined],
    ["a list", []],
    ["sends that aren't a list", { sends: "no" }],
    ["one send", { sends: [good, { id: "bad" }] }],
    ["one claim", { sends: [good], claims: [{ hash: 5 }] }],
    ["the wallets", { sends: [good], ownNonces: [5] }],
  ])("is noticed, until the person goes on: %s", (_, value) => {
    localStorage.setItem("octocash:sends", value === undefined ? "{oops" : JSON.stringify(value));
    expect(isIncomplete()).toBe(true);
    addSend(send()); // writing doesn't hide it
    expect(isIncomplete()).toBe(true);
    acceptIncomplete();
    expect(isIncomplete()).toBe(false);
  });

  test("what comes from before that can't be told apart any more, and what comes later can", () => {
    localStorage.setItem("octocash:sends", "{oops");
    const proof = { chainId: 1, hash: hash(1) };
    const me = { runId: "run-1", stepIds: ["swap"] };
    expect(isClaimedByOther(proof, me, Date.now())).toBe("unsure");
    acceptIncomplete();
    expect(isClaimedByOther(proof, me, Date.now() - 1)).toBe("unsure");
    expect(isClaimedByOther(proof, me, Date.now() + 1)).toBe("no");
  });

  test("nothing stored yet isn't damaged", () => {
    expect(isIncomplete()).toBe(false);
  });
});

test("only what never got a hash or an id can be put aside", () => {
  const ids = [send({ hashes: [] }), send(), send({ hashes: [], bundleId: "b" }), send({ hashes: [], nonce: 6 })].map(
    (one) => addSend(one) as string,
  );
  forgetSends(ids.slice(0, 3));
  expect(openSends().map(({ id }) => id)).toEqual(ids.slice(1));
});

test("an answer is noted on the sends it was about, for one step", () => {
  const [first] = [send(), send({ nonce: 6 })].map((one) => addSend(one) as string);
  acceptSends([first], "run-2", "pay");
  expect(openSends().map(({ acceptedBy }) => acceptedBy)).toEqual([["run-2:pay"], undefined]);
});

describe("claims are forgotten after a month", () => {
  const DAY = 86_400_000;
  const claims = () => JSON.parse(localStorage.getItem("octocash:sends") as string).claims.length;
  const claimed = (daysAgo: number) => {
    vi.useFakeTimers({ now: Date.now() - daysAgo * DAY, toFake: ["Date"] });
    claimProof({ chainId: 1, hash: hash(1) }, { runId: "run-2", stepIds: ["swap"] });
    vi.useRealTimers();
  };
  const run = (id: string, daysAgo: number, isOpen = true) => ({ id, createdAt: Date.now() - daysAgo * DAY, isOpen });

  test.each<[string, number, number, () => Parameters<typeof pruneSends>[0]]>([
    ["nothing can take it", 0, 40, () => []],
    ["it is recent", 1, 20, () => []],
    ["an older run can still go on", 1, 40, () => [run("run-1", 50)]],
    ["an older run is done", 0, 40, () => [run("run-1", 50, false)]],
    ["the older run is its own", 0, 40, () => [run("run-2", 50)]],
    // The block can have been undone, and the same request made again.
    ["a newer run can still go on", 1, 40, () => [run("run-1", 30)]],
  ])("%s: %d left", (_, left, daysAgo, runs) => {
    claimed(daysAgo);
    pruneSends(runs());
    expect(claims()).toBe(left);
  });

  test.each([50, 10])("not while something of %d days ago is open", (daysAgo) => {
    claimed(40);
    addSend(send({ askedAt: Date.now() - daysAgo * DAY }));
    pruneSends([]);
    expect(claims()).toBe(1);
  });
});

test("a damaged list counts as empty, and can be written again", () => {
  localStorage.setItem("octocash:sends", "{oops");
  expect(openSends()).toEqual([]);
  expect(addSend(send())).not.toBeNull();
  localStorage.setItem("octocash:sends", JSON.stringify({ sends: "no" }));
  expect(openSends()).toEqual([]);
});

describe("a step that is done", () => {
  test("keeps one that only may have that nonce: its wallet can have chosen another", () => {
    addSend(send());
    addSend(send({ hashes: [hash(2)], isNonceSeen: true }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends().map(({ hashes }) => hashes)).toEqual([[hash(1)]]);
  });

  test("closes what shares the nonce of the one that did it, and keeps one at another nonce", () => {
    addSend(send({ isNonceSeen: true }));
    addSend(send({ hashes: [hash(2)], isNonceSeen: true }));
    addSend(send({ nonce: 6, hashes: [hash(3)], isNonceSeen: true }));
    addSend(send({ runId: "run-2", isNonceSeen: true }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends().map(({ runId, nonce }) => [runId, nonce])).toEqual([
      ["run-1", 6],
      ["run-2", 5],
    ]);
  });
});

test("a run stays while what it sent isn't stored as it is now, and another run goes", () => {
  addSend(send({ hashes: [] }));
  for (const id of ["run-1", "run-2"])
    storeConsolidation(
      makeState({ id, status: "completed", plan: [], sourceTokens: [], destinationToken: makeToken(TOKEN, 0n, 1) }),
    );
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === "octocash:sends") throw new DOMException("full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  // Its hash is only known in this tab.
  updateSends([openSends()[0].id], (one) => ({ ...one, hashes: [hash(1)] }));
  const remove = (ids: string[]) => clearConsolidationRecords(ids, []);
  expect(removeRuns(["run-1", "run-2"], remove)).toEqual(["run-1"]);
  expect([storedRecord("run-1")?.id, storedRecord("run-2")?.id]).toEqual(["run-1", undefined]);
});

test("an earlier try can still go through until everything it sent is over, also when the list doesn't name it", () => {
  const id = addSend(send({ askedAt: Date.now() })) as string;
  const tryOf = (sends?: string[]) => [{ at: 1, hashes: [], sameNonce: false, ...(sends ? { sends } : {}) }];
  expect([mayTryLand(undefined), mayTryLand([])]).toEqual([false, false]);
  expect([mayTryLand(tryOf()), mayTryLand(tryOf(["gone"])), mayTryLand(tryOf([id]))]).toEqual([true, true, true]);
  retireSends((one) => one.id === id, hash(2));
  expect([mayTryLand(tryOf([id])), mayTryLand([...tryOf([id]), ...tryOf()])]).toEqual([false, true]);
});

test("going on after damage, with full storage, is no answer about what is damaged after that", () => {
  localStorage.setItem("octocash:sends", "{oops");
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  acceptIncomplete();
  full.mockRestore();
  expect(isIncomplete()).toBe(false);
  localStorage.setItem("octocash:sends", "[]");
  expect(isIncomplete()).toBe(true);
  expect(isAllStored()).toBe(true);
  expect(isIncomplete()).toBe(true);
});

describe("what finished a step", () => {
  const DAY = 86_400_000;
  const finishedSends = () => allSends().filter((one) => stateOf(one) === "done");
  const isFinalNow = (n: number) => look(hash(n), { hash: hash(n), blockHash: hash(1000 + n), isFinal: true });
  const finish = (n: number, over: Partial<OpenSend> = {}) => {
    addSend(send({ hashes: [hash(n)], content: hash(99), runId: `run-${n}`, ...over }));
    noteBlock(hash(n), { blockNumber: BigInt(n), blockHash: hash(1000 + n) });
    closeSends(`run-${n}`, "swap", hash(n));
  };

  test("is kept with its hash, nonce and block until its block is final, or for a month once its run is over", () => {
    finish(1, { askedAt: Date.now() - 400 * DAY });
    expect(openSends()).toEqual([]);
    const kept = { hashes: [hash(1)], nonce: 5, doneBy: { hash: hash(1), block: 1, blockHash: hash(1001) } };
    pruneSends([{ id: "run-1", createdAt: 1, isOpen: true }]);
    forgetUnsavedSends();
    expect(finishedSends()).toMatchObject([kept]);
    isFinalNow(1);
    expect(finishedSends()).toEqual([]);
    finish(2, { askedAt: Date.now() - 40 * DAY });
    pruneSends([{ id: "run-2", createdAt: 1, isOpen: true }]);
    expect(finishedSends()).toHaveLength(1);
    pruneSends([{ id: "run-2", createdAt: 1, isOpen: false }]);
    expect(finishedSends()).toEqual([]);
  });

  test("a block that was only seen later isn't the one that did it, for what is read from an old record", () => {
    const at = Date.now() - 5 * 60_000;
    noteBlock(hash(1), { blockNumber: 9n, blockHash: hash(1009) });
    addFinished({ ...send(), id: "run-1:swap:done", doneBy: { hash: hash(1), at } });
    expect(allSends()[0].doneBy).toEqual({ hash: hash(1), at });
  });

  test("the block that it was in by then is kept, also when it was seen in another one since", () => {
    noteBlock(hash(1), { blockNumber: 1n, blockHash: hash(1001) });
    const at = Date.now();
    vi.useFakeTimers({ now: at + 1000 });
    noteBlock(hash(1), { blockNumber: 9n, blockHash: hash(1009) });
    addFinished({ ...send(), id: "run-1:swap:done", doneBy: { hash: hash(1), at } });
    vi.useRealTimers();
    expect(allSends()[0].doneBy).toEqual({ hash: hash(1), block: 1, blockHash: hash(1001) });
  });

  test("a look that found it in another block doesn't make it final", () => {
    finish(1);
    look(hash(1), { hash: hash(1), blockHash: hash(2000), isFinal: true });
    expect(allSends()[0].doneBy).toEqual({ hash: hash(1), block: 1, blockHash: hash(1001) });
  });

  test("still counts for its own run", () => {
    finish(1);
    const proof = { chainId: 1, hash: hash(1) };
    expect(isClaimedByOther(proof, { runId: "run-2", stepIds: ["swap"] }, 1)).toBe("yes");
    expect(isClaimedByOther(proof, { runId: "run-1", stepIds: ["swap"] }, 1)).toBe("no");
  });

  test("leaves a claim when it is forgotten and an equal one isn't over, also when that one is finished too", () => {
    finish(1);
    finish(2);
    isFinalNow(2);
    expect(isClaimedByOther({ chainId: 1, hash: hash(2) }, { runId: "run-1", stepIds: ["swap"] }, 1)).toBe("yes");
  });

  test("keeps the claims from after it", () => {
    claimProof({ chainId: 1, hash: hash(7) }, { runId: "gone", stepIds: ["swap"] });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * DAY });
    finish(1);
    pruneSends([{ id: "run-1", createdAt: 1, isOpen: true }]);
    expect(isClaimedByOther({ chainId: 1, hash: hash(7) }, { runId: "run-1", stepIds: ["swap"] }, 1)).toBe("yes");
    vi.useRealTimers();
  });

  test("a damaged one is asked about", () => {
    finish(1);
    const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
    localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends: [...stored.sends, null] }));
    expect(isIncomplete()).toBe(true);
  });
});

describe("what commits before this one stored", () => {
  const by = { hash: hash(1), block: 1, blockHash: hash(1001) };
  const other = { runId: "run-9", stepIds: ["swap"] };
  /** `list`: sends or finished. Stored as it was then, and read as it is now. */
  const readOld = (list: "sends" | "finished", over: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
    addSend(
      send({ hashes: [hash(1)], safe: { safeTxHash: hash(50), address: WALLET, number: 1, isAnyNumber: false } }),
    );
    const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
    const entry = { ...stored.sends[0], ...over };
    const old = { ...stored, sends: [], finished: [], ...rest, [list]: [entry] };
    localStorage.setItem("octocash:sends", JSON.stringify(old));
    forgetUnsavedSends();
    return allSends()[0];
  };

  test("a finished one is done, counts for others, and goes when its block is final", () => {
    const entry = readOld("finished", { doneBy: by, askedAt: 1 });
    expect([stateOf(entry), isIncomplete()]).toEqual(["done", false]);
    expect(isClaimedByOther({ chainId: 1, hash: hash(1) }, other, 1)).toBe("yes");
    look(hash(1), { ...by, isFinal: true });
    expect(allSends()).toEqual([]);
  });

  test("a damaged finished one is asked about", () => {
    readOld("finished", { hashes: undefined });
    expect(isIncomplete()).toBe(true);
  });

  test.each([{ isReopened: true }, { isReopened: true, isConfirmed: true }])(
    "one that was undone is open: %o",
    (flags) => {
      const entry = readOld("sends", { doneBy: by, ...flags });
      expect([stateOf(entry), entry.confirmed]).toEqual(["open", undefined]);
      // Another transaction can execute its request now, for somebody else.
      expect(isClaimedByOther({ chainId: 1, hash: hash(4), safeTxHash: hash(50) }, other, 1)).not.toBe("yes");
    },
  );

  test("one that was seen missing isn't in an unknown block any more", () => {
    const entry = readOld("finished", { doneBy: { hash: hash(1) }, wasMissing: true });
    expect([stateOf(entry), isInBlockOfStep(entry, hash(1001))]).toEqual(["open", false]);
  });

  test("one whose step was done by another stays open beside it", () => {
    const entry = readOld("sends", { doneAs: hash(2) });
    expect([stateOf(entry), entry.isBeside, entry.doneBy?.hash]).toEqual(["open", true, hash(2)]);
    expect(isClaimedByOther({ chainId: 1, hash: hash(2) }, other, 1)).toBe("no"); // that was never this one
  });

  test("a confirmed one, with and without its receipt", () => {
    expect(readOld("sends", { isConfirmed: true }).confirmed).toEqual({});
    localStorage.clear();
    expect(readOld("sends", { isConfirmed: true, confirmedAs: by }).confirmed).toEqual(by);
  });

  test("a claim that was undone doesn't show that its request was executed", () => {
    const claim = { chainId: 1, hash: hash(3), safeTxHash: hash(51), owner: "run-1:swap" };
    readOld("sends", {}, { claims: [{ ...claim, isUndone: true }] });
    expect(isClaimedByOther({ chainId: 1, hash: hash(4), safeTxHash: hash(51) }, other, 1)).toBe("no");
    readOld("sends", {}, { claims: [claim] });
    expect(isClaimedByOther({ chainId: 1, hash: hash(4), safeTxHash: hash(51) }, other, 1)).toBe("yes");
  });
});

describe("when an entry may go", () => {
  const by = { hash: hash(1), block: 1, blockHash: hash(1001) };
  const finish = (isStored: boolean, askedAt = 1) => {
    addSend(send({ hashes: [hash(1)], askedAt }));
    closeSends("run-1", "swap", hash(1), undefined, false, isStored);
  };

  test("not before its run is stored as done, although its block is final", () => {
    finish(false);
    look(hash(1), { ...by, isFinal: true });
    expect(allSends()).toHaveLength(1);
    closeSends("run-1", "swap", hash(1), undefined, false, true, true);
    expect(allSends()).toEqual([]);
  });

  test("not while an equal request can still be made that takes it for its own", () => {
    finish(true, Date.now());
    look(hash(1), { ...by, isFinal: true });
    addSend(send({ runId: "run-2" })); // at the same nonce, that was used already
    expect(isClaimedByOther({ chainId: 1, hash: hash(1) }, { runId: "run-2", stepIds: ["swap"] }, Date.now())).toBe(
      "yes",
    );
  });

  test("not because it was told in a block that nobody knows, and went through in another one", () => {
    addSend(send({ hashes: [hash(1)], askedAt: 1, toldAt: 1, toldHash: hash(1), isLanded: true, acceptedBy: [] }));
    pruneSends([]);
    expect(allSends()).toHaveLength(1);
  });

  test("a late record doesn't hide that it was undone since", () => {
    finish(false);
    look(hash(1), "missing");
    closeSends("run-1", "swap", hash(1), undefined, false, true, true);
    expect(openSends()).toHaveLength(1);
  });

  test("one that was undone and never comes back still says that it did nothing", () => {
    finish(true);
    look(hash(1), "missing");
    retireSends(() => true);
    expect([openSends(), isUndone(1, hash(1))]).toEqual([[], true]);
    expect(isClaimedByOther({ chainId: 1, hash: hash(1) }, { runId: "run-9", stepIds: ["swap"] }, 1)).not.toBe("no");
  });
});

test("a step that is done, but can only be stored as that later, keeps nothing on the list then", () => {
  addSend(send({ hashes: [hash(1)] }));
  addSend(send({ nonce: 6, hashes: [hash(2)], confirmed: {} }));
  closeSends("run-1", "swap", hash(1), undefined, false, false);
  expect(openSends()).toHaveLength(2); // a reload wouldn't know that the step is done
  closeSends("run-1", "swap", hash(1));
  expect(openSends()).toEqual([]);
  forgetUnsavedSends();
  expect(openSends()).toEqual([]);
});

test("the record of a run says that a step is done, and what it sent couldn't be noted then", () => {
  addSend(send({ hashes: [hash(1)] }));
  const result = { stepId: "swap", status: "success" as const, chainId: 1, transactionHash: hash(1) };
  const state = makeState({ plan: [], sourceTokens: [], destinationToken: makeToken(TOKEN, 0n, 1) });
  storeConsolidation({ ...state, id: "run-1", results: { swap: result } });
  expect(openSends()).toHaveLength(1);
  importOldSends();
  expect(openSends()).toEqual([]);
  expect(allSends()).toMatchObject([{ doneBy: { hash: hash(1) }, isRunDone: true }]);
});

describe("whether the person knows that a step is done", () => {
  const record = (status: "success" | "failed") => ({
    ...makeState({ id: "run-1", plan: [], sourceTokens: [], destinationToken: makeToken(TOKEN, 0n, 1) }),
    results: { swap: { stepId: "swap", status, chainId: 1, transactionHash: hash(1) } },
  });
  const states = () => allSends().map(stateOf);

  test("not when another tab stored since that it isn't", () => {
    addSend(send({ hashes: [hash(1)] }));
    storeConsolidation(record("success"));
    closeSends("run-1", "swap", hash(1));
    expect(states()).toEqual(["done"]);
    storeConsolidation(record("failed"));
    expect(states()).toEqual(["open"]);
  });

  /** The step of this one is done, and the storage has no room to say that of its run. */
  const finishUnsaved = (over: Partial<OpenSend> = {}) => {
    addSend(send({ hashes: [hash(1)], ...over }));
    const setItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "octocash:consolidations") throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    saveConsolidationRecord(record("success"));
    closeSends("run-1", "swap", hash(1), undefined, false, false);
    spy.mockRestore();
  };

  test("when only this tab knew, and its run was deleted there", () => {
    finishUnsaved();
    expect(allSends()[0].isRunDone).toBeUndefined();
    expect(removeRuns(["run-1"], (ids) => clearConsolidationRecords(ids, []))).toEqual([]);
    forgetUnsavedSends(); // a reload
    expect(states()).toEqual(["done"]);
  });

  test("while only this tab knows it, the entry stays, however old it is", () => {
    finishUnsaved({ askedAt: 1 });
    look(hash(1), { hash: hash(1), isFinal: true });
    expect(allSends()).toHaveLength(1);
  });
});

test("what showed that one is over isn't what an equal one did", () => {
  addSend(send()); // neither got an answer
  addSend(send({ runId: "run-2" }));
  const [first] = openSends();
  retireSends(({ id }) => id === first.id, hash(7));
  expect(openSends()).toMatchObject([{ runId: "run-2" }]);
  const owner = { runId: "run-2", stepIds: ["swap"] };
  expect(isClaimedByOther({ chainId: 1, hash: hash(7) }, owner, 1)).toBe("yes");
});

describe("a step that is done, where the nonce we asked for doesn't say which one was used", () => {
  test("of a wallet that chooses its own, it only closes the one that did it", () => {
    noteOwnNonces(WALLET);
    addSend(send());
    addSend(send({ hashes: [hash(2)] }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends()).toMatchObject([{ hashes: [hash(1)] }]);
  });

  test("but it closes those whose nonce the chain showed", () => {
    noteOwnNonces(WALLET);
    addSend(send({ isNonceSeen: true }));
    addSend(send({ isNonceSeen: true, hashes: [hash(2)] }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends()).toEqual([]);
  });

  test("for a Safe, what was posted is over, and what our wallet sent with its own mark isn't", () => {
    const safe = { address: WALLET, number: 1, safeTxHash: hash(31), isAnyNumber: true };
    addSend(send({ hashes: [], nonce: undefined, safe: { ...safe, isAnyNumber: false }, isPosted: true }));
    addSend(send({ hashes: [], nonce: undefined, safe: { ...safe, isAnyNumber: false }, payment }));
    addSend(send({ safe }));
    closeSends("run-1", "swap", hash(2), hash(31), true);
    expect(openSends()).toMatchObject([{ safe }]);
    // Also when another owner signed and executed it since: ours is still good at the next number.
    closeSends("run-1", "swap", hash(2), hash(31));
    expect(openSends()).toMatchObject([{ safe }]);
  });

  test("what stays remembers what the step was done by", () => {
    addSend(send({ hashes: [hash(2)] }));
    addSend(send({ nonce: 6, hashes: [hash(3)] }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends()).toMatchObject([{ hashes: [hash(3)], doneBy: { hash: hash(2) } }]);
  });

  test("one that was refused without its nonce stays", () => {
    addSend(send({ hashes: [], isNonceUnsure: true }));
    addSend(send({ hashes: [hash(2)] }));
    closeSends("run-1", "swap", hash(2));
    expect(openSends()).toMatchObject([{ hashes: [], isNonceUnsure: true }]);
  });
});

describe("what shows that something went through counts for one send", () => {
  const countsForOther = (proof: Proof, owner: typeof me) => isClaimedByOther(proof, owner, 1);
  const me = { runId: "run-1", stepIds: ["swap"] };
  const other = { runId: "run-2", stepIds: ["swap"] };
  const safe = (n: number) => ({ address: WALLET, number: 1, safeTxHash: hash(n), isAnyNumber: false });

  test("a plain transaction by its hash, on its own network", () => {
    claimProof({ chainId: 1, hash: hash(1) }, other);
    expect(countsForOther({ chainId: 1, hash: hash(1) }, me)).toBe("yes");
    expect(countsForOther({ chainId: 1, hash: hash(1) }, other)).toBe("no");
    expect(countsForOther({ chainId: 10, hash: hash(1) }, me)).toBe("no");
    expect(countsForOther({ chainId: 1, hash: hash(2) }, me)).toBe("no");
  });

  test("what another send went out with", () => {
    addSend(send({ ...other, hashes: [hash(1)] }));
    expect(countsForOther({ chainId: 1, hash: hash(1) }, me)).toBe("yes");
    expect(countsForOther({ chainId: 10, hash: hash(1) }, me)).toBe("no");
  });

  test("an execution for a Safe by its request", () => {
    claimProof({ chainId: 1, hash: hash(1), safeTxHash: hash(31) }, other);
    const proof = (safeTxHash: Hex, executed?: Hex[], by = hash(1)) => ({ chainId: 1, hash: by, safeTxHash, executed });
    expect(countsForOther(proof(hash(32), [hash(31), hash(32)]), me)).toBe("no");
    expect(countsForOther(proof(hash(31), [hash(31), hash(32)]), me)).toBe("yes");
    // Executed again after its block was undone.
    expect(countsForOther(proof(hash(31), [hash(31)], hash(2)), me)).toBe("yes");
    expect(countsForOther(proof(hash(32)), me)).toBe("unsure");
  });

  test("one that executed a single request, at another number than it was made for", () => {
    // With the sender's own mark it is valid at every number, so it can look like an equal request of another run.
    addSend(send({ ...other, hashes: [hash(1)], safe: { ...safe(31), isAnyNumber: true } }));
    const proof = { chainId: 1, hash: hash(1), safeTxHash: hash(32) };
    expect(countsForOther({ ...proof, executed: [hash(32)] }, me)).toBe("yes");
    expect(countsForOther({ ...proof, executed: [hash(32), hash(33)] }, me)).toBe("unsure");
  });
});

test("what an earlier version sent is taken over once", () => {
  importSends([{ key: "run-1:swap:0", send: send() }]);
  closeSends("run-1", "swap", hash(1));
  importSends([{ key: "run-1:swap:0", send: send() }]);
  expect(openSends()).toEqual([]);
});

test("a wallet that chose its own nonce is remembered, however its address is written", () => {
  noteOwnNonces(WALLET);
  expect(usesOwnNonces(WALLET.toLowerCase() as Address)).toBe(true);
});

describe("a request that was posted for a Safe", () => {
  const OTHER = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
  const step = (id: string, token: Address, over: object = {}) => {
    const input = { token, amount: 1n, chainId: 1, walletAddress: WALLET, symbol: "T", decimals: 18 };
    const execution = { via: "safe", safeAddress: WALLET, ownerAddress: WALLET, threshold: 2, batchId: "b" };
    const base = {
      id,
      type: "swap",
      status: "failed",
      chainId: 1,
      inputTokens: [input],
      outputToken: input,
      execution,
    };
    return { ...base, ...over };
  };
  const record = (plan: object[], n = 31) => {
    const b = {
      safeAddress: WALLET,
      executor: WALLET,
      safeNonce: n,
      safeTxHash: hash(n),
      posted: true,
      confirmations: [],
    };
    return {
      id: "run-1",
      plan,
      results: {},
      updatedAt: 1,
      prices: {},
      metadata: { safe: { proposals: { b } } },
    } as never;
  };
  const plan = (over: object = {}, second: object = {}) => [step("one", TOKEN, over), step("two", OTHER, second)];
  const both = { stepIds: ["one", "two"], tokens: [TOKEN, OTHER], isPosted: true };

  test("is one entry for all its steps, with an id of its own", () => {
    importOldSends([record(plan())]);
    importOldSends([record(plan())]);
    expect(openSends()).toMatchObject([both]);
    expect(openSends()).toHaveLength(1);
  });

  test.each([{ status: "success" }, { status: "skipped" }])("also when one of them is %o", (over) => {
    importOldSends([record(plan(over))]);
    expect(openSends()).toMatchObject([both]);
  });

  test("isn't taken over while one of them sends, and is once none does", () => {
    importOldSends([record(plan())], undefined, ["run-1:two"]);
    expect(openSends()).toEqual([]);
    importOldSends([record(plan())]);
    expect(openSends()).toMatchObject([both]);
  });

  test("is over when the last of them is done", () => {
    importOldSends([record(plan())]);
    closeSends("run-1", "one", hash(1), hash(31));
    expect(openSends()).toMatchObject([{ ...both, doneSteps: ["one"] }]);
    closeSends("run-1", "two", hash(1), hash(31));
    expect(openSends()).toEqual([]);
  });

  test("one for another number of the Safe is another one", () => {
    importOldSends([record([step("one", TOKEN)])]);
    importOldSends([record([step("one", TOKEN)], 32)]);
    expect(openSends().map(({ safe }) => safe?.number)).toEqual([31, 32]);
  });

  test("noted for its first step only, it is made whole", () => {
    const part = { ...send({ stepIds: ["one"], nonce: undefined, hashes: [] }), isPosted: true, wasUsed: true };
    const safe = { address: WALLET, number: 31, safeTxHash: hash(31), isAnyNumber: false };
    const id = `run-1:${hash(31)}`;
    localStorage.setItem("octocash:sends", JSON.stringify({ sends: [{ ...part, id, safe }], imported: [id] }));
    importOldSends([record(plan())]);
    expect(openSends()).toMatchObject([{ ...both, wasUsed: true }]);
    expect(openSends()).toHaveLength(1);
  });

  test("noted per step, it is one entry also when its run is gone from History", () => {
    const safe = { address: WALLET, number: 31, safeTxHash: hash(31), isAnyNumber: false };
    const part = (id: string, token: Address, over: object) => ({
      ...send({ stepIds: [id], tokens: [token], nonce: undefined, hashes: [] }),
      ...{ id: `run-1:${id}`, isPosted: true, safe, ...over },
    });
    const sends = [part("one", TOKEN, { acceptedBy: ["run-2:a"] }), part("two", OTHER, { acceptedBy: ["run-3:b"] })];
    localStorage.setItem("octocash:sends", JSON.stringify({ sends }));
    expect(openSends()).toMatchObject([{ ...both, acceptedBy: ["run-2:a", "run-3:b"] }]);
    expect(openSends()).toHaveLength(1);
  });

  test("what our own wallet sent for it is one entry too, as an earlier version left it", () => {
    const attempt = { nonce: 5, startedAt: 1, sent: [{ hash: hash(1), isFinalCall: true }] };
    const state = record(plan({ attempt }, { attempt })) as { metadata: { safe: { proposals: { b: object } } } };
    Object.assign(state.metadata.safe.proposals.b, { posted: false });
    importOldSends([state as never]);
    expect(openSends()).toMatchObject([
      { stepIds: ["one", "two"], tokens: [TOKEN, OTHER], hashes: [hash(1)], nonce: 5 },
    ]);
    expect(openSends()).toHaveLength(1);
  });

  test("two tries of one step stay two", () => {
    const safe = { address: WALLET, number: 31, safeTxHash: hash(31), isAnyNumber: true };
    addSend(send({ hashes: [], safe }));
    addSend(send({ hashes: [], safe }));
    expect(openSends()).toHaveLength(2);
  });
});

test("a step that is done keeps every payment of it from counting for an equal one that is open", () => {
  const content = hash(90);
  addSend(send({ stepIds: ["gas"], content, part: "1", hashes: [hash(1)] }));
  addSend(send({ stepIds: ["gas"], content: hash(91), part: "0", nonce: 6, hashes: [hash(2)] }));
  for (const { id } of openSends()) updateSends([id], (one) => ({ ...one, confirmed: {} }));
  addSend(send({ runId: "other", content, hashes: [] }));
  closeSends("run-1", "gas", hash(2));
  expect(openSends()).toMatchObject([{ runId: "other" }]);
  expect(isClaimedByOther({ chainId: 1, hash: hash(1) }, { runId: "other", stepIds: ["swap"] }, 0)).toBe("yes");
});

describe("what a run of an earlier version sent is never left out unseen", () => {
  type Try = { hash: Hex; nonce?: number; item?: number };
  const sent = (...tries: Try[]) => tries.map((one) => ({ ...one, isFinalCall: true }));
  const record = (attempt: object, over: object = {}) => {
    const input = { token: TOKEN, amount: 1n, chainId: 1, walletAddress: WALLET, symbol: "T", decimals: 18 };
    const base = { id: "swap", type: "swap", status: "failed", chainId: 1, inputTokens: [input], outputToken: input };
    const step = { ...base, attempt: { startedAt: 1, sent: [], ...attempt }, ...over };
    return { id: "run-1", plan: [step], results: {}, updatedAt: 1, prices: {} } as never;
  };
  const hashes = () => openSends().map((one) => one.hashes);
  /** What is stored, with these sends and keys. */
  const put = (sends: object[], imported: string[], over: object = {}) =>
    localStorage.setItem("octocash:sends", JSON.stringify({ sends, imported, ...over }));
  const listed = (over: Partial<OpenSend> = {}) => ({ ...send(over), id: "listed" });

  test("one try is known, its place was used before, and another try is open", () => {
    put([listed()], ["run-1:swap:0"]);
    importOldSends([record({ nonce: 6, sent: sent({ hash: hash(2) }), earlier: sent({ hash: hash(1), nonce: 5 }) })]);
    expect(hashes()).toEqual([[hash(1)], [hash(2)]]);
  });

  test("the first try was taken over, and a Retry moved it to the earlier ones", () => {
    importOldSends([record({ nonce: 5, sent: sent({ hash: hash(1) }) })]);
    importOldSends([record({ nonce: 6, sent: sent({ hash: hash(2) }), earlier: sent({ hash: hash(1), nonce: 5 }) })]);
    expect(hashes()).toEqual([[hash(1)], [hash(2)]]);
  });

  test("the first try was taken over, and failed", () => {
    importOldSends([record({ nonce: 5, sent: sent({ hash: hash(1) }) })]);
    localStorage.setItem("octocash:sends", JSON.stringify({ sends: [], imported: ["run-1:swap:0"] }));
    importOldSends([record({ nonce: 6, sent: sent({ hash: hash(2) }), reverted: [hash(1)] })]);
    expect(hashes()).toEqual([[hash(2)]]);
  });

  test("two tries without a nonce are two", () => {
    put([listed({ nonce: undefined })], []);
    importOldSends([record({ sent: sent({ hash: hash(2) }) })]);
    expect(hashes()).toEqual([[hash(1)], [hash(2)]]);
  });

  test("one that nobody knows a hash or nonce of isn't the one whose hash is known", () => {
    put([listed({ nonce: undefined })], []);
    importOldSends([record({})]);
    expect(hashes()).toEqual([[hash(1)], []]);
  });

  test("of two hashes at one nonce only one was known", () => {
    put([listed()], []);
    importOldSends([record({ nonce: 5, sent: sent({ hash: hash(1) }, { hash: hash(2) }) })]);
    expect(hashes().flat()).toEqual([hash(1), hash(2)]);
  });

  test("a hash that turns up later belongs to the same one", () => {
    importOldSends([record({ nonce: 5 })]);
    expect(hashes()).toEqual([[]]);
    const [{ id }] = openSends();
    const better = record({ nonce: 5, sent: sent({ hash: hash(1) }) });
    importOldSends([better]);
    importOldSends([better]);
    expect(openSends()).toMatchObject([{ id, nonce: 5, hashes: [hash(1)] }]);
    expect(openSends()).toHaveLength(1);
  });

  test("of two that get their hash later, one belongs to the entry without, and the other is its own", () => {
    importOldSends([record({ nonce: 5 })]);
    importOldSends([record({ nonce: 5, sent: sent({ hash: hash(2) }), earlier: sent({ hash: hash(1), nonce: 5 }) })]);
    expect(hashes()).toEqual([[hash(2)], [hash(1)]]);
  });

  test("what was settled, or what the person took off the list, doesn't come back", () => {
    const unnamed = record({ nonce: 5 });
    importOldSends([unnamed]);
    forgetSends([openSends()[0].id]);
    importOldSends([unnamed]);
    expect(openSends()).toEqual([]);
    const named = record({ nonce: 5, sent: sent({ hash: hash(1) }) });
    importOldSends([named]);
    closeSends("run-1", "swap", hash(1));
    importOldSends([named]);
    expect(openSends()).toEqual([]);
  });

  test("a new try without an answer isn't the one that was taken off the list", () => {
    importOldSends([record({ nonce: 5 })]);
    forgetSends([openSends()[0].id]);
    importOldSends([record({ nonce: 5, startedAt: 2 })]);
    expect(openSends()).toHaveLength(1);
  });

  test("damaged memory gets it back, although it was noted as taken over, and a second time changes nothing", () => {
    const old = record({ nonce: 6, sent: sent({ hash: hash(2) }), earlier: sent({ hash: hash(1), nonce: 5 }) });
    importOldSends([old]);
    const { imported } = JSON.parse(localStorage.getItem("octocash:sends") as string);
    put([listed({ hashes: [hash(1)] }), { broken: true }], [...imported, "run-1:swap:0", "run-1:swap:1"]);
    expect(isIncomplete()).toBe(true);
    importOldSends([old]);
    expect(hashes()).toEqual([[hash(1)], [hash(2)]]);
    const before = openSends();
    importOldSends([old]);
    expect(openSends()).toEqual(before);
    acceptIncomplete();
    importOldSends([old]);
    expect(openSends()).toEqual(before);
  });

  test("also with a try that this version had listed", () => {
    put([], [], { isIncomplete: true });
    const attempt = { isListed: true, nonce: 6, sent: sent({ hash: hash(2) }), earlier: sent({ hash: hash(1) }) };
    importOldSends([record(attempt)]);
    importOldSends([record(attempt)]);
    expect(hashes()).toEqual([[hash(2)], [hash(1)]]);
  });

  describe("a payment that was sent again", () => {
    const again = (tries: object[], step: object, results: object = {}) =>
      ({
        ...(record({}, { attempt: undefined, exactAmount: 1n, ...step }) as object),
        results,
        payment: { recipient: WALLET, amount: 1n, earlierTries: tries },
      }) as never;
    const tryOf = (n: number, over: object = {}) => ({ at: n, hashes: [hash(n)], sameNonce: false, ...over });

    test("keeps the tries from before, also when it is done", () => {
      const old = again([tryOf(1), tryOf(2)], { status: "success", transactionHash: hash(2) });
      importOldSends([old]);
      importOldSends([old]);
      expect(openSends()).toMatchObject([{ hashes: [hash(1)] }]);
      expect(openSends()).toHaveLength(1);
    });

    test("keeps a try that nobody knows a hash of", () => {
      importOldSends([again([tryOf(1, { hashes: [] }), tryOf(2, { hashes: [] })], { status: "pending" })]);
      expect(openSends()).toMatchObject([{ askedAt: 0 }, { askedAt: 1 }]);
    });

    test("at the same nonce it isn't a request of its own, and what is listed isn't taken over", () => {
      const hints = { retryHints: { nonce: 5, maxFeePerGas: 1n } };
      importOldSends([again([tryOf(1, { sameNonce: true, isListed: true })], hints)]);
      expect(openSends()).toEqual([]);
    });
  });

  describe("a step that was sent again, whatever became of the first try", () => {
    const set = (over: object) =>
      record(
        {},
        { attempt: undefined, earlierTries: [{ at: 1, hashes: [hash(1)], sameNonce: false, nonce: 5, ...over }] },
      );

    test("keeps that try, at its nonce", () => {
      importOldSends([set({})]);
      expect(openSends()).toMatchObject([{ hashes: [hash(1)], nonce: 5 }]);
    });

    test("says which deposit it was, as does one that stayed in the step", () => {
      importOldSends([set({ item: 1 })]);
      importOldSends([record({ nonce: 6, earlier: sent({ hash: hash(2), nonce: 6, item: 0 }) })]);
      const parts = openSends().flatMap(({ hashes, part }) => hashes.map((one) => [one, part]));
      expect(parts).toEqual([
        [hash(1), "1"],
        [hash(2), "0"],
      ]);
    });

    test("after damage, what did the step comes back, also when the first try names it", () => {
      const first = listed({ askedAt: Date.now(), isBeside: true, doneBy: { hash: hash(2) } });
      put([first], [], { isIncomplete: true });
      const done = { status: "success", transactionHash: hash(2), executedAt: Date.now() };
      importOldSends([record({}, { attempt: undefined, ...done })]);
      expect(allSends().map((one) => one.hashes)).toContainEqual([hash(2)]);
    });

    test("what is listed isn't taken over, and when the list is gone that is noticed", () => {
      const listed = set({ isListed: true, sends: ["one"] });
      importOldSends([listed]);
      expect(openSends()).toEqual([]);
      localStorage.clear();
      storeConsolidation({ ...(listed as object), id: "run-1", updatedAt: 1 } as never);
      expect(isIncomplete()).toBe(true);
    });
  });

  test("two different ones with one key are both kept, each with its own id", () => {
    importSends([
      { key: "run-1:key", send: send() },
      { key: "run-1:key", send: send({ nonce: 6, hashes: [hash(2)] }) },
    ]);
    expect(hashes()).toEqual([[hash(1)], [hash(2)]]);
    expect(new Set(openSends().map(({ id }) => id)).size).toBe(2);
  });
});

test("a damaged record in History holds nothing up, and the others are still read", () => {
  const token = { token: TOKEN, amount: 1n, chainId: 1, walletAddress: WALLET, symbol: "DAI", decimals: 18 };
  const step = { id: "swap", type: "swap", status: "failed", chainId: 1, inputTokens: [token], outputToken: token };
  const good = { ...step, attempt: { nonce: 5, startedAt: 1, sent: [{ hash: hash(1), isFinalCall: true }] } };
  const record = (id: string, plan: unknown) => ({ id, plan, results: {}, status: "paused", updatedAt: 1 }) as never;
  storeConsolidation(record("broken", [null, { id: "swap" }, { ...step, inputTokens: undefined }]));
  storeConsolidation(record("good", [good]));
  expect(() => importOldSends()).not.toThrow();
  expect(openSends()).toMatchObject([{ runId: "good", nonce: 5, hashes: [hash(1)] }]);
});
